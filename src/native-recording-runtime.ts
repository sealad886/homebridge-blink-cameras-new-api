import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { BlinkOperationNotStartedError, isBlinkTransportFailure, type BlinkApi, type BlinkRemoteOperationOwnership } from './blink-api/client';
import { isCloudRecordingDevice, type CloudRecordingClip, type CloudRecordingDevice } from './blink-api/cloud-recordings';
import { BlinkHttpError } from './blink-api/http';
import { FcmEventSource, type FcmEventSourceOptions } from './blink-api/fcm/source';
import type { FcmNotification, FcmReceiverState, FcmScope, FirebaseConfig } from './blink-api/fcm/types';
import { decodeBlinkMotionMessage, isBlinkMotionDevice, isNativeMotionDevice, type BlinkMotionDevice, type NativeMotionDevice } from './blink-api/motion-events';
import { findNativeClips, indexNativeCatalog, type NativeClipCandidate, type NativeClipEligibility, type NativeClipFindResult } from './blink-api/native-clip-matcher';
import { NativeStorageOwner, type NativeStorageScope, type NativeStorageState,
  type NativeStorageTerminal, type NativeStoredMedia } from './blink-api/native-storage';
import { readOwnerOnlyJsonFile, writeOwnerOnlyJsonFile } from './blink-api/secure-json-file';
import { NativeRecordingCoordinator, type NativeRecordingAcquisition, type NativeRecordingAcquisitionResult,
  type NativeRecordingObservation, type NativeRecordingState } from './native-recording-coordinator';
import type { NativeRecordingConfig, NativeRecordingDevicePolicy } from './native-recording-config';
import type { NativeRecordingDelegate, NativeRecordingPolicy, NativeRecordingDeliveryEvent, NativeRecordingDeliveryReason } from './accessories/native-recording-delegate';
import { NATIVE_RECORDING_MEDIA_LIMITS, type NativeRecordingPreparationDiagnostic,
  type NativeRecordingRecovery } from './accessories/native-recording-preparation';
import { budgetedDelay, isRemoteOperationLeaseActive, REMOTE_OPERATION_LEASE_MS, withinRequestBudget, type RequestOptions } from './operation-budget';

export interface NativeRuntimeDevice {
  binding: BlinkMotionDevice & { mediaDeviceType?: string };
  nativeStorage?: { moduleId: string; syncModuleId: number };
  settings: NativeRecordingDevicePolicy;
  motion(): void;
  ring?(): void;
  recording(): NativeRecordingDelegate | undefined;
}
type RuntimeClient = Pick<BlinkApi, 'getCachedIdentity' | 'registerMotionNotificationKey' | 'createNativeStorageTransport'
  | 'withNativeStorageAdmission' | 'setNativeStorageOwner' | 'configureRemoteOperationOwnership' | 'reconcileKnownStateCommand'
  | 'listCloudRecordings' | 'downloadCloudRecording'
  | 'reconcileKnownLiveViews' | 'getRemoteOperationState' | 'retryRemoteOperationPersistence'>;
export interface NativeRecordingLogContext {
  camera?: string; flow?: string; attempt?: number;
  finalSent?: boolean; reason?: NativeRecordingDeliveryReason;
  clipEligibility?: NativeClipEligibility;
  preparation?: NativeRecordingPreparationDiagnostic; recovery?: NativeRecordingRecovery;
}
interface DownloadedAsset {
  logFlow?: string;
  admittedAt?: number;
  reference: string; bytes: number; sha256: string; identity: string; capturedAt: string;
  moduleId: string; cameraId: string; jobId: string; policyEpoch: number; cameraGeneration: number;
}
type ClipDeliveryStatus = 'acknowledged' | 'not-sent' | 'uncertain';
interface ClipDeliveryReceipt {
  identitySha256: string;
  status: ClipDeliveryStatus;
  recordedAt: number;
}
interface ClipOffer {
  attempts: number;
  active: boolean;
  retryAt: number;
  disposition?: ClipDeliveryStatus;
}
export interface NativeRecordingRuntimeState {
  version: 1;
  scope: FcmScope;
  core?: NativeRecordingState;
  push?: FcmReceiverState;
  nativeByModule: Record<string, { scope: NativeStorageScope; state: NativeStorageState }>;
  remoteOperations?: BlinkRemoteOperationOwnership;
  consumed: string[];
  cloudCapturedAt?: Record<string, number>;
  catalogStartedAt: Record<string, number>;
  /** Local cooldown after provider refusal or completed busy command. */
  refusedUntil: Record<string, number>;
  downloads: DownloadedAsset[];
  deliveryReceipts?: ClipDeliveryReceipt[];
}
export interface NativeRecordingRuntimeOptions {
  client: RuntimeClient;
  scope: FcmScope;
  devices: readonly NativeRuntimeDevice[];
  /** Complete discovered native identity inventory, including excluded and recording-disabled cameras. */
  matchingDevices: readonly NativeMotionDevice[];
  storagePath: string;
  config: NativeRecordingConfig;
  firebase: FirebaseConfig;
  appVersion: string;
  report(event: string, context?: NativeRecordingLogContext): void;
  /** Explicit offline transport qualification; production uses the isolated receiver. */
  eventSourceFactory?: (options: FcmEventSourceOptions) => Pick<FcmEventSource, 'setDemand' | 'reconnect' | 'stop'>;
}

const CLOUD = 'cloud';
const transientCloudFailure = (error: unknown) => isBlinkTransportFailure(error)
  || (error instanceof BlinkHttpError && error.status >= 500 && error.status < 600);
const PUBLIC_EVENT_MAX_AGE_MS = 60_000;
interface CloudCandidate {
  identity: string;
  captureTimeMs: number;
  cloud: CloudRecordingClip;
}
type Selection = Exclude<NativeClipFindResult, { status: 'found' }>
  | { status: 'found'; clips: (NativeClipCandidate | CloudCandidate)[] };
interface CatalogSnapshot {
  sequence: number;
  startedAt: number;
  catalog?: ReturnType<typeof indexNativeCatalog>;
  selections: Map<string, Selection>;
}
interface CameraScan {
  epoch: number;
  minSequence: number;
  dueAt: number;
  snapshot?: CatalogSnapshot;
  backlog?: { sequence: number; selection: Selection };
  followUp?: boolean;
  latestDownloadedAt?: number;
}
const MIN_MODULE_REFUSAL_BACKOFF_MS = 60_000;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_PERSISTED_DOWNLOADS = 1_024;
const MAX_CONSUMED_CLIPS = 2_048;
const MAX_DELIVERY_RECEIPTS = 2_048;
/** Serialize actual file replacement across runtime generations, including late writes. */
const stateFileWrites = new Map<string, Promise<void>>();
// Exact names promoted/temporarily written by BlinkApi.downloadRecordingMedia().
const CACHE_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const CACHE_ARTIFACT = new RegExp(`^(?:native-${CACHE_UUID}\\.mp4|\\.native-${CACHE_UUID}\\.partial)$`);
const clone = <T>(value: T): T => globalThis.structuredClone(value);
const bindingKey = (binding: BlinkMotionDevice): string => JSON.stringify([binding.providerId, binding.target, binding.networkId]);
const observationKey = (event: NativeRecordingObservation): string => JSON.stringify([event.moduleId, event.cameraId, event.eventId]);

/** Account composition: one writer, one FIFO, per-module protocol owners, no idle catalogs. */
export class NativeRecordingRuntime {
  private readonly logSalt = randomUUID();
  private state!: NativeRecordingRuntimeState;
  private core!: NativeRecordingCoordinator;
  private source!: Pick<FcmEventSource, 'setDemand' | 'reconnect' | 'stop'>;
  private readonly demand = { motionAccessory: false, hsv: false };
  private readonly owners = new Map<string, NativeStorageOwner>();
  private readonly devices = new Map<string, NativeRuntimeDevice>();
  private readonly cameras = new Map<string, NativeRuntimeDevice>();
  private readonly matchingDevices: readonly NativeMotionDevice[];
  private sequence = 0;
  private readonly catalogs = new Map<string, CatalogSnapshot>();
  private readonly wakes = new Map<string, CameraScan>();
  private readonly enabledSince = new Map<string, number>();
  private readonly policyEpochs = new Map<string, number>();
  private readonly policyChanges = new Set<Promise<void>>();
  private writes: Promise<void> = Promise.resolve();
  private stopped = false;
  private active = false;
  private failed = false;
  private deliveryTimer?: ReturnType<typeof globalThis.setTimeout>;
  private delivering = false;
  private deliveryWakePending = false;
  private delivery?: Promise<void>;
  private stopping?: Promise<void>;
  private recovery?: Promise<void>;
  private persistenceRecovery?: Promise<void>;
  private cacheBytes = 0;
  private readonly unclaimedClips = new Map<string, NativeStoredMedia>();
  private readonly pendingClipIndexes = new Map<string, DownloadedAsset>();
  private readonly clipOffers = new Map<string, ClipOffer>();
  private releaseOwnership?: (options?: RequestOptions) => Promise<void>;
  private writerReleased = false;
  readonly directory: string;
  private cachePath: string;
  get cacheDirectory(): string { return this.cachePath; }
  private readonly statePath: string;

  private constructor(private readonly options: NativeRecordingRuntimeOptions) {
    if (!Number.isSafeInteger(options.scope.accountId) || options.scope.accountId <= 0 || !Number.isSafeInteger(options.scope.clientId)
      || options.scope.clientId <= 0 || !/^[a-z0-9]{4}$/i.test(options.scope.tier)) throw new Error('Native recording requires a cached account/client scope');
    this.directory = path.join(options.storagePath, '.blink-native-recording', `${options.scope.accountId}-${options.scope.clientId}-${options.scope.tier}`);
    this.cachePath = path.join(this.directory, 'downloads');
    this.statePath = path.join(this.directory, 'state.json');
    if (!Array.isArray(options.matchingDevices) || options.matchingDevices.length > 1000
      || options.matchingDevices.some(device => !isNativeMotionDevice(device) || device.accountId !== options.scope.accountId
        || device.moduleId !== `${device.networkId}:${device.syncModuleId}`)) throw new Error('Invalid native matching inventory');
    this.matchingDevices = options.matchingDevices.map(device => ({ ...device }));
    for (const device of options.devices) {
      const key = bindingKey(device.binding);
      if (!isBlinkMotionDevice(device.binding) || this.devices.has(key) || this.cameras.has(device.binding.cameraId)
        || device.binding.accountId !== options.scope.accountId) throw new Error('Ambiguous native device binding');
      if (device.nativeStorage && (!Number.isSafeInteger(device.nativeStorage.syncModuleId) || device.nativeStorage.syncModuleId <= 0
        || device.nativeStorage.moduleId !== `${device.binding.networkId}:${device.nativeStorage.syncModuleId}`)) throw new Error('Invalid native module binding');
      this.demand.motionAccessory ||= device.settings.exposeMotionDetected || !!device.ring;
      this.demand.hsv ||= device.settings.homeKitSecureVideo;
      this.devices.set(key, device);
      this.cameras.set(device.binding.cameraId, device);
    }
  }

  static async create(options: NativeRecordingRuntimeOptions): Promise<NativeRecordingRuntime> {
    await fs.mkdir(options.storagePath, { recursive: true, mode: 0o700 });
    const runtime = new NativeRecordingRuntime({ ...options, storagePath: await fs.realpath(options.storagePath) });
    try { await runtime.initialize(); return runtime; }
    catch (error) { await runtime.stop().catch(() => undefined); throw error; }
  }

  private async initialize(): Promise<void> {
    await withinRequestBudget(stateFileWrites.get(this.statePath) ?? Promise.resolve(), { deadline: Date.now() + REMOTE_OPERATION_LEASE_MS });
    await this.privateDirectory(path.join(this.options.storagePath, '.blink-native-recording'));
    await this.privateDirectory(this.directory);
    await this.privateDirectory(this.cacheDirectory);
    this.cachePath = await fs.realpath(this.cacheDirectory);
    await this.assertPriorScopesSettled();
    try {
      this.state = await this.readState();
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      this.state = { version: 1, scope: { ...this.options.scope }, nativeByModule: {}, consumed: [], catalogStartedAt: {}, refusedUntil: {}, downloads: [] };
    }
    if (!this.state || this.state.version !== 1 || !this.state.scope || this.state.scope.accountId !== this.options.scope.accountId
      || this.state.scope.clientId !== this.options.scope.clientId || this.state.scope.tier !== this.options.scope.tier
      || !this.state.nativeByModule || typeof this.state.nativeByModule !== 'object' || Array.isArray(this.state.nativeByModule)
      || !Array.isArray(this.state.consumed) || this.state.consumed.length > MAX_CONSUMED_CLIPS
      || this.state.consumed.some(id => typeof id !== 'string' || id.length > 1024)
      || (this.state.cloudCapturedAt !== undefined && (!this.state.cloudCapturedAt || typeof this.state.cloudCapturedAt !== 'object'
        || Array.isArray(this.state.cloudCapturedAt) || Object.values(this.state.cloudCapturedAt).some(at => !Number.isSafeInteger(at) || at < 0)))
      || !this.state.catalogStartedAt || typeof this.state.catalogStartedAt !== 'object' || Array.isArray(this.state.catalogStartedAt)
      || Object.values(this.state.catalogStartedAt).some(at => !Number.isSafeInteger(at) || at < 0)
      || !this.state.refusedUntil || typeof this.state.refusedUntil !== 'object' || Array.isArray(this.state.refusedUntil)
      || Object.values(this.state.refusedUntil).some(at => !Number.isSafeInteger(at) || at < 0)
      || (this.state.deliveryReceipts !== undefined && (!Array.isArray(this.state.deliveryReceipts)
        || this.state.deliveryReceipts.length > MAX_DELIVERY_RECEIPTS
        || this.state.deliveryReceipts.some(receipt => !receipt || typeof receipt.identitySha256 !== 'string'
          || !/^[0-9a-f]{64}$/.test(receipt.identitySha256)
          || !['acknowledged', 'not-sent', 'uncertain'].includes(receipt.status)
          || !Number.isSafeInteger(receipt.recordedAt) || receipt.recordedAt < 0)))
      || !Array.isArray(this.state.downloads)) throw new Error('Invalid scoped native recording state');
    this.releaseOwnership = this.options.client.configureRemoteOperationOwnership({ scope: this.options.scope,
      restoredState: this.state.remoteOperations, restoredNativeStorage: Object.values(this.state.nativeByModule),
      saveState: remoteOperations => this.commit(next => { next.remoteOperations = clone(remoteOperations); }) });
    for (const [moduleId, entry] of Object.entries(this.state.nativeByModule)) {
      if (!entry || !entry.scope || moduleId !== `${entry.scope.networkId}:${entry.scope.syncModuleId}`) throw new Error('Invalid persisted native module identity');
      this.options.client.setNativeStorageOwner(entry.scope, entry.state);
    }
    const moduleScopes = new Map<string, NativeStorageScope>();
    for (const [moduleId, entry] of Object.entries(this.state.nativeByModule)) moduleScopes.set(moduleId, entry.scope);
    for (const { binding, nativeStorage } of this.devices.values()) {
      if (nativeStorage) moduleScopes.set(nativeStorage.moduleId, { accountId: binding.accountId, networkId: binding.networkId, syncModuleId: nativeStorage.syncModuleId });
    }
    for (const [moduleId, scope] of moduleScopes) {
      if (scope.accountId !== this.options.scope.accountId) throw new Error('Foreign persisted native module');
      const owner = new NativeStorageOwner({
        transport: this.options.client.createNativeStorageTransport({ scope, directory: this.cacheDirectory }),
        admit: (work, request, operationId, operationScope) => this.options.client.withNativeStorageAdmission(operationId, work, request, operationScope),
        restoredState: this.state.nativeByModule[moduleId]?.state,
        saveState: state => this.commit(next => { next.nativeByModule[moduleId] = { scope, state: clone(state) }; }),
        retireUnclaimedClip: media => this.retireUnclaimedClip(media),
      });
      this.owners.set(moduleId, owner);
    }
    this.core = new NativeRecordingCoordinator({
      moduleIds: [...new Set([CLOUD, ...moduleScopes.keys(), ...(this.state.core?.queue ?? []).map(job => job.observation.moduleId)])],
      restoredState: this.state.core, initialDelayMs: this.options.config.initialDelayMs,
      retryIntervalMs: this.options.config.retryIntervalMs, maxRetries: this.options.config.maxRetries,
      maxQueuedJobs: this.options.config.maxQueuedJobs, maxJobAgeMs: this.options.config.maxJobAgeMs,
      earliestAcquisitionAt: event => this.earliest(event),
      canCoalesce: (first, other) => this.wakes.get(observationKey(first))?.snapshot === this.wakes.get(observationKey(other))?.snapshot,
      acquire: async (request, signal) => {
        const context = this.observationContext(request.observation, request.attempt);
        this.report('acquisition-attempt', context);
        const result = await this.acquire(request, signal);
        this.report(`acquisition-${result.status}`, context);
        return result;
      },
      saveState: core => this.commit(next => { next.core = clone(core); }),
      onError: () => this.report('acquisition-faulted'),
      onOperationAbandoned: async () => {
        for (const owner of this.owners.values()) await owner.abandonExpired();
        this.report('operation-locally-abandoned');
      },
      onJobFinished: result => {
        const key = observationKey(result.observation);
        this.wakes.delete(key);
        this.report(`job-${result.outcome}`, this.observationContext(result.observation, result.attempts));
      },
    });
    // Old permission-period work is never republished. Its cancelled head retains
    // remote uncertainty only within the original finite local lease.
    for (const job of this.core.snapshot().queue) await this.core.cancelCamera(job.observation.moduleId, job.observation.cameraId);
    for (const asset of [...this.state.downloads]) await this.removeOwnedAsset(asset, 'uncertain');
    await this.reconcileCache();
    await this.countCache();
    this.source = (this.options.eventSourceFactory ?? (config => new FcmEventSource(config)))({
      scope: this.options.scope, firebase: this.options.firebase, restoredState: this.state.push,
      saveState: push => this.commit(next => { next.push = clone(push); }),
      bindOwnedClientToken: async (token, signal) => {
        if (!this.currentScope() || signal.aborted) throw new Error('Push receiver account/client scope changed');
        await this.options.client.registerMotionNotificationKey(token,
          { appVersion: this.options.appVersion, osVersion: `Node ${process.versions.node}`, clientName: 'Homebridge Blink' }, { signal });
        if (!this.currentScope()) throw new Error('Push receiver account/client scope changed');
      },
      onNotification: (notification, signal) => this.receive(notification, signal),
      onAudit: event => this.report(`push-${event.event}${event.reason ? `:${event.reason}` : ''}`
        + `${event.disposition ? `:${event.disposition}` : ''}${event.retryInMs !== undefined ? `:retry-ms=${event.retryInMs}` : ''}`),
    });
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error('Native runtime stopped');
    if (this.active) return;
    await this.reconcileKnownOperations();
    if (this.stopped || this.active) return;
    this.active = true;
    for (const device of this.devices.values()) {
      const policy = device.recording()?.policy;
      if (policy) this.policyEpochs.set(device.binding.cameraId, policy.epoch);
      if (policy?.allowed) this.enabledSince.set(device.binding.cameraId, Date.now());
    }
    await this.source.setDemand(this.demand);
  }

  private reconcileKnownOperations(): Promise<void> {
    this.recovery ??= this.performKnownRecovery().finally(() => { this.recovery = undefined; });
    return this.recovery;
  }

  private async performKnownRecovery(): Promise<void> {
    // Startup/operator retry may resolve known ownership, but never resends its POST.
    const liveViews = await this.options.client.reconcileKnownLiveViews();
    if (liveViews.some(owner => !owner.confirmed)) this.report('live-view-recovery-required');
    const ordinary = await this.options.client.reconcileKnownStateCommand();
    if (ordinary.commandId !== undefined && !ordinary.confirmed) this.report('ordinary-recovery-required');
    const operation = this.core.snapshot().operation;
    if (operation?.status === 'active') return;
    // Only existing command IDs may be examined during recovery; no new prepare.
    for (const owner of this.owners.values()) await owner.reconcilePending();
    if (operation?.status === 'unresolved') {
      const current = this.core.snapshot(), job = current.queue[0];
      if (current.operation?.operationId !== operation.operationId || current.operation.jobKey !== operation.jobKey
        || !job || observationKey(job.observation) !== operation.jobKey) return;
      const state = this.owners.get(job.observation.moduleId)?.snapshot().operation;
      if (!state || state.phase === 'finished' || state.phase === 'abandoned') {
        await this.core.resolveOperation({ moduleId: job.observation.moduleId, operationId: operation.operationId,
          status: state?.phase === 'abandoned' ? 'locally-abandoned' : 'verified-terminal', result: { status: 'skipped' } });
      } else this.report('recovery-required');
    }
  }

  /** Explicit operator retry; ordinary status recovery keeps its current subscription. */
  async retryConnection(): Promise<void> {
    if (this.stopped) throw new Error('Native runtime stopped');
    await withinRequestBudget(Promise.allSettled([...this.policyChanges]), { deadline: Date.now() + REMOTE_OPERATION_LEASE_MS });
    if (this.failed) {
      this.persistenceRecovery ??= this.recoverPersistence().finally(() => { this.persistenceRecovery = undefined; });
      await this.persistenceRecovery;
    }
    await this.reconcileKnownOperations();
    if (this.stopped) return;
    if (this.active && (this.demand.motionAccessory || this.demand.hsv)) {
      await this.source.reconnect();
    }
  }

  private async recoverPersistence(): Promise<void> {
    try {
      let indexedClips = new Set<DownloadedAsset>();
      await this.commit(async next => {
        indexedClips = await this.checkPendingClipIndexes();
        next.core = this.core.snapshot();
        for (const [moduleId, owner] of this.owners) {
          if (next.nativeByModule[moduleId]) next.nativeByModule[moduleId].state = owner.snapshot();
        }
        for (const asset of indexedClips) {
          if (!next.downloads.some(entry => entry.reference === asset.reference)) this.indexClip(next, asset);
        }
      });
      for (const asset of this.pendingClipIndexes.values()) {
        if (indexedClips.has(asset)) this.cacheBytes += asset.bytes;
        else await this.retireUnclaimedClip(asset);
        this.pendingClipIndexes.delete(asset.reference);
      }
      await this.options.client.retryRemoteOperationPersistence();
      for (const owner of this.owners.values()) await owner.retryPersistence();
      for (const media of this.unclaimedClips.values()) await this.retireUnclaimedClip(media);
      await this.core.retryPersistence();
      this.failed = false;
      this.report('persistence-recovered');
      this.pumpDelivery();
    } catch (error) { this.failed = true; throw error; }
  }

  private async checkPendingClipIndexes(): Promise<Set<DownloadedAsset>> {
    const indexed = new Set<DownloadedAsset>();
    if (!this.pendingClipIndexes.size) return indexed;
    // A caller timeout or directory sync failure can follow the atomic rename.
    // Wait for the actual write and read back the private journal before cleanup.
    const durable = await withinRequestBudget((async () => {
      await stateFileWrites.get(this.statePath)?.catch(() => undefined);
      return this.readState();
    })(), { deadline: Date.now() + REMOTE_OPERATION_LEASE_MS });
    if (durable.version !== 1 || durable.scope?.accountId !== this.options.scope.accountId
      || durable.scope.clientId !== this.options.scope.clientId || durable.scope.tier !== this.options.scope.tier
      || !Array.isArray(durable.downloads)) throw new Error('Invalid clip index recovery state');
    for (const asset of this.pendingClipIndexes.values()) {
      const receipt = durable.downloads.find(entry => entry?.reference === asset.reference);
      if (receipt) {
        if (receipt.bytes !== asset.bytes || receipt.sha256 !== asset.sha256 || receipt.identity !== asset.identity
          || receipt.jobId !== asset.jobId || !Array.isArray(durable.consumed) || !durable.consumed.includes(asset.identity)) {
          throw new Error('Conflicting clip index recovery receipt');
        }
        indexed.add(asset);
      } else if (this.state.downloads.some(entry => entry.reference === asset.reference)) {
        throw new Error('Missing clip index recovery receipt');
      }
    }
    return indexed;
  }

  policyChanged(cameraId: string, policy: NativeRecordingPolicy): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const change = this.applyPolicyChange(cameraId, policy);
    this.policyChanges.add(change);
    void change.then(() => this.policyChanges.delete(change), () => this.policyChanges.delete(change));
    return change;
  }

  private async applyPolicyChange(cameraId: string, policy: NativeRecordingPolicy): Promise<void> {
    const device = this.cameras.get(cameraId);
    if (!device) return;
    this.report(policy.allowed ? 'home-policy-allowed' : 'home-policy-inactive', { camera: device.binding.nativeName });
    const previousEpoch = this.policyEpochs.get(cameraId);
    this.policyEpochs.set(cameraId, policy.epoch);
    const cancel = !policy.allowed || (previousEpoch !== undefined && previousEpoch !== policy.epoch);
    const oldAssets = cancel ? this.state.downloads.filter(item => item.cameraId === cameraId) : [];
    if (cancel) this.enabledSince.delete(cameraId);
    // The permission period starts at the policy transition, before local I/O.
    if (policy.allowed && !this.enabledSince.has(cameraId)) this.enabledSince.set(cameraId, Date.now());
    if (cancel) {
      const routes = [device.nativeStorage?.moduleId, isCloudRecordingDevice(device.binding) ? CLOUD : undefined];
      await Promise.all(routes.map(route => {
        if (!route) return;
        this.catalogs.get(route)?.selections.delete(cameraId);
        return this.core.cancelCamera(route, cameraId);
      }));
      for (const asset of oldAssets) await this.removeOwnedAsset(asset);
    }
    this.pumpDelivery();
  }

  deliveryOutcome(outcome: string, cameraId?: string, event?: NativeRecordingDeliveryEvent): void {
    const device = cameraId ? this.cameras.get(cameraId) : undefined;
    this.report(`home-${outcome}`, { camera: device?.binding.nativeName, flow: event?.metadata?.logFlow, finalSent: event?.finalSent, reason: event?.reason });
    if (outcome === 'requested' || outcome === 'transfer-finished' || outcome === 'request-rejected') return;
    const metadata = event?.metadata;
    const offer = metadata && this.clipOffers.get(metadata.jobId);
    if (offer?.active && this.state.downloads.some(asset => asset.cameraId === cameraId
      && asset.jobId === metadata?.jobId && asset.identity === metadata?.clipIdentity)) {
      if (outcome === 'transport-acknowledged') offer.disposition = 'acknowledged';
      else if (outcome === 'not-requested') offer.disposition = 'not-sent';
      else if (['closed', 'cancelled', 'uncertain'].includes(outcome)) offer.disposition = 'uncertain';
    }
    this.pumpDelivery();
  }

  private observationContext(event: NativeRecordingObservation, attempt?: number): NativeRecordingLogContext {
    const device = this.cameras.get(event.cameraId);
    return { camera: device?.binding.nativeName,
      flow: `flow-${createHash('sha256').update(this.logSalt).update(observationKey(event)).digest('hex').slice(0, 10)}`, attempt };
  }

  private report(event: string, context?: NativeRecordingLogContext): void {
    try { this.options.report(event, context); }
    catch { /* Logging cannot change acquisition, delivery, or persistence ownership. */ }
  }

  /** New runtimes still pass the shared physical-write and SDK ownership guards. */
  get localWriterReleased(): boolean { return this.writerReleased; }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true; this.active = false;
    if (this.deliveryTimer) globalThis.clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    this.stopping = (async () => {
      const deadline = Date.now() + REMOTE_OPERATION_LEASE_MS;
      try {
        await withinRequestBudget((async () => {
          const results = await Promise.allSettled([this.source?.stop(), this.recovery, this.persistenceRecovery,
            ...[...this.devices.values()].map(device => device.recording()?.invalidateDelivery()), ...this.policyChanges]);
          results.push(...await Promise.allSettled([this.core?.stop()]));
          await this.delivery;
          if (!this.failed) {
            for (const asset of this.state?.downloads ?? []) {
              const offer = this.clipOffers.get(asset.jobId);
              if (offer && (offer.disposition || !offer.active)) await this.removeOwnedAsset(asset);
            }
          }
          await this.writes;
          const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
          if (failed) throw failed.reason;
        })(), { deadline });
      } finally {
        try {
          await withinRequestBudget(this.releaseOwnership?.({ deadline }) ?? Promise.resolve(), { deadline });
        } finally {
          try { await withinRequestBudget(this.writes, { deadline }); }
          finally { this.writerReleased = true; }
        }
      }
    })();
    return this.stopping;
  }

  private async receive(notification: FcmNotification, signal: globalThis.AbortSignal): Promise<void> {
    this.report('push-received');
    if (!this.active || this.stopped || signal.aborted || !this.currentScope()
      || notification.scope.accountId !== this.options.scope.accountId || notification.scope.clientId !== this.options.scope.clientId
      || notification.scope.tier !== this.options.scope.tier) { this.report('motion-suppressed-runtime-unavailable'); return; }
    const decoded = decodeBlinkMotionMessage(notification, { accountId: this.options.scope.accountId, tier: this.options.scope.tier,
      resolveDevice: identity => {
        const candidates = [...this.devices.values()].filter(item => item.binding.providerId === identity.providerId
          && item.binding.target === identity.target && (identity.networkId === undefined || item.binding.networkId === identity.networkId));
        return candidates.length === 1 ? candidates[0].binding : undefined;
      } });
    if (decoded.status === 'ignored') { this.report(`motion-${decoded.reason}`); return; }
    const device = this.devices.get(bindingKey(decoded.device))!;
    const occurredAt = decoded.status === 'press' ? decoded.occurredAt : decoded.observation.occurredAt;
    const now = Date.now();
    if (occurredAt > now || occurredAt > notification.receivedAt || occurredAt < notification.activatedAt) {
      this.report('motion-suppressed-invalid-time');
      return;
    }
    const recent = now - occurredAt <= PUBLIC_EVENT_MAX_AGE_MS;
    if (decoded.status === 'press') {
      if (recent && device.ring) {
        try { device.ring(); } catch { this.report('public-ring-failed'); }
      }
      return;
    }
    if (recent && device.settings.exposeMotionDetected) {
      try { device.motion(); } catch { this.report('public-motion-failed'); }
    }
    if (this.failed) { this.report('motion-suppressed-runtime-unavailable'); return; }
    const moduleId = decoded.eventType === 'cloud-media' ? CLOUD : device.nativeStorage?.moduleId;
    const context = this.observationContext({ ...decoded.observation, moduleId: moduleId ?? '' });
    this.report('motion-decoded', context);
    const recording = device.recording();
    const suppression = !device.settings.homeKitSecureVideo ? 'hsv-disabled' : !recording?.policy.allowed ? 'home-policy-inactive'
      : moduleId === CLOUD && !isCloudRecordingDevice(device.binding) ? 'missing-cloud-binding' : !moduleId ? 'missing-module'
        : decoded.observation.occurredAt < (this.enabledSince.get(decoded.device.cameraId) ?? Infinity) ? 'stale-permission-period' : undefined;
    if (suppression) { this.report(`motion-suppressed-${suppression}`, context); return; }
    if (!recording || !moduleId) return;
    const observation = { ...decoded.observation, moduleId };
    const key = observationKey(observation);
    const alreadyQueued = this.wakes.has(key);
    if (!alreadyQueued) this.wakes.set(key, { epoch: recording.policy.epoch, minSequence: this.sequence + 1,
      dueAt: observation.occurredAt + this.options.config.initialDelayMs });
    const result = await this.core.observe(observation, this.core.cameraGeneration(observation.moduleId, observation.cameraId));
    if (result !== 'accepted' && !alreadyQueued) this.wakes.delete(key);
    this.report(result === 'accepted' ? 'acquisition-queued' : `motion-job-${result}`, context);
  }

  private shareCatalog(moduleId: string, listing: CatalogSnapshot): void {
    this.catalogs.set(moduleId, listing);
    // Pin every due camera's window before another request can replace the route cache.
    for (const job of this.core.snapshot().queue) {
      if (job.cancelled || job.observation.moduleId !== moduleId || job.eligibleAt > listing.startedAt) continue;
      const wake = this.wakes.get(observationKey(job.observation));
      if (!wake || wake.snapshot || wake.minSequence > listing.sequence || wake.dueAt > listing.startedAt) continue;
      if (moduleId === CLOUD && !listing.selections.has(job.observation.cameraId)) continue;
      wake.snapshot = listing;
      wake.backlog = undefined;
      // Freeze the USB selection before another camera can evict consumed identities.
      const device = this.cameras.get(job.observation.cameraId);
      if (listing.catalog && device && !listing.selections.has(job.observation.cameraId)) {
        this.catalogSelection(job.observation, device, wake);
      }
    }
  }

  private catalogSelection(event: NativeRecordingObservation, device: NativeRuntimeDevice, wake: CameraScan) {
    const cached = wake.snapshot ?? this.catalogs.get(event.moduleId);
    const enabledAt = this.enabledSince.get(event.cameraId);
    if (!cached || enabledAt === undefined || cached.startedAt < enabledAt) return;
    const fresh = wake.snapshot === cached;
    // A prior manifest can supply backlog during cooldown, but never closes a later scan.
    if (!fresh && (event.moduleId === CLOUD || wake.followUp || Date.now() >= cached.startedAt + this.options.config.catalogRefreshMs)) return;
    // Never prune or drain another alert's frozen selection while waiting for a newer listing.
    if (!fresh && cached.selections.has(event.cameraId) && wake.backlog?.sequence !== cached.sequence) return;
    let selection = !fresh && wake.backlog?.sequence === cached.sequence ? wake.backlog.selection : cached.selections.get(event.cameraId);
    if (!selection) {
      if (!cached.catalog || !device.nativeStorage) return;
      const camera: NativeMotionDevice = { ...device.binding, ...device.nativeStorage };
      selection = findNativeClips({ catalog: cached.catalog, camera, scope: camera, devices: this.matchingDevices,
        notBefore: Math.max(enabledAt, cached.startedAt - this.options.config.clipLookbackMs), notAfter: cached.startedAt,
        consumedClipIdentities: new Set([...this.state.consumed, ...this.state.downloads.map(asset => asset.identity)]) });
      cached.selections.set(event.cameraId, selection);
      if (!fresh) wake.backlog = { sequence: cached.sequence, selection };
    }
    if (selection.status === 'found') {
      const cutoff = (fresh ? cached.startedAt : Date.now()) - this.options.config.clipLookbackMs;
      while (selection.clips.length && (selection.clips[0].captureTimeMs < cutoff
        || this.state.consumed.includes(selection.clips[0].identity))) selection.clips.shift();
    }
    if (!fresh && (selection.status !== 'found' || !selection.clips.length)) return;
    return { selection, cached, fresh };
  }

  private earliest(event: NativeRecordingObservation): number {
    if (!this.active || this.failed) return Date.now() + 1000;
    const remote = this.options.client.getRemoteOperationState();
    if ((remote.liveView && isRemoteOperationLeaseActive(remote.liveView.expiresAt))
      || (remote.stateCommand && isRemoteOperationLeaseActive(remote.stateCommand.expiresAt))
      || remote.storage.some(owner => isRemoteOperationLeaseActive(owner.expiresAt)) || !this.currentScope()) return Date.now() + 1000;
    if ((this.state.refusedUntil[event.moduleId] ?? 0) > Date.now()) return this.state.refusedUntil[event.moduleId];
    const device = this.cameras.get(event.cameraId);
    if (!device?.recording()?.policy.allowed || !this.hasDownloadCapacity()) return Date.now() + 1000;
    const wake = this.wakes.get(observationKey(event));
    if (wake && this.catalogSelection(event, device, wake)) return Date.now();
    return Math.max(Date.now(), (this.state.catalogStartedAt[event.moduleId] ?? 0) + this.options.config.catalogRefreshMs);
  }

  private async cloudCatalog(startedAt: number, sequence: number, options: RequestOptions): Promise<CatalogSnapshot> {
    const devices = new Map<string, CloudRecordingDevice>();
    for (const job of this.core.snapshot().queue) {
      const { moduleId, cameraId } = job.observation;
      if (moduleId !== CLOUD || job.cancelled || job.eligibleAt > startedAt) continue;
      const device = this.cameras.get(cameraId);
      const wake = this.wakes.get(observationKey(job.observation));
      if (device && wake && !wake.snapshot && wake.minSequence <= sequence && this.enabledSince.has(cameraId)
        && isCloudRecordingDevice(device.binding)
        && device.recording()?.policy.allowed && device.recording()?.policy.epoch === wake.epoch) devices.set(cameraId, device.binding);
    }
    if (!devices.size) throw new Error('Cloud recording permission expired');
    const from = Math.max(startedAt - this.options.config.clipLookbackMs, Math.min(...[...devices.keys()].map(id => this.enabledSince.get(id)!)));
    const page = await this.options.client.listCloudRecordings([...devices.values()], from, startedAt, options);
    if (page.incomplete) this.report('catalog-incomplete');
    const selections = new Map<string, Selection>();
    for (const id of devices.keys()) selections.set(id, { status: 'found', clips: [] });
    const consumed = new Set(this.state.consumed);
    for (const clip of page.clips) {
      const device = devices.get(clip.cameraId), selection = selections.get(clip.cameraId);
      if (!device || selection?.status !== 'found' || clip.recordedAt < Math.max(from, this.enabledSince.get(clip.cameraId) ?? Infinity)
        || clip.recordedAt > startedAt) continue;
      const identity = JSON.stringify([CLOUD, device.accountId, device.networkId, device.target, device.providerId, clip.mediaId]);
      if (consumed.has(identity)) continue;
      consumed.add(identity);
      selection.clips.push({ identity, captureTimeMs: clip.recordedAt, cloud: clip });
    }
    return { startedAt, sequence, selections };
  }

  private async acquire(request: NativeRecordingAcquisition, signal: globalThis.AbortSignal): Promise<NativeRecordingAcquisitionResult> {
    const event = request.observation;
    const device = this.cameras.get(event.cameraId);
    const owner = this.owners.get(event.moduleId), wake = this.wakes.get(observationKey(event));
    if (!device || !wake || (event.moduleId !== CLOUD && event.moduleId !== device.nativeStorage?.moduleId)) return { status: 'skipped' };
    const policyEpoch = wake.epoch;
    // A storage fault aborts execution without revoking the camera's permission period.
    const permitted = () => this.active && !this.stopped && this.currentScope()
      && !!device?.recording()?.policy.allowed && device.recording()!.policy.epoch === policyEpoch
      && this.core.cameraGeneration(event.moduleId, event.cameraId) === request.cameraGeneration;
    const allowed = () => permitted() && !this.failed && !signal.aborted
      && this.core.isCameraGenerationCurrent(event.moduleId, event.cameraId, request.cameraGeneration);
    const unresolved = (notDispatched?: true): NativeRecordingAcquisitionResult => {
      if (!notDispatched) return { status: 'unresolved' };
      return { status: permitted() ? 'deferred' : 'skipped' };
    };
    if (!permitted()) return { status: 'skipped' };
    if (this.failed) return { status: 'deferred' };
    if (!allowed()) return { status: 'skipped' };
    const options = { signal, deadline: request.expiresAt };
    const context = owner && device.nativeStorage && { accountId: device.binding.accountId, networkId: device.binding.networkId,
      syncModuleId: device.nativeStorage.syncModuleId };
    let scan = this.catalogSelection(event, device, wake);
    if (!scan) {
      const sequence = ++this.sequence;
      const priorCatalogStart = this.state.catalogStartedAt[event.moduleId];
      const startedAt = Date.now();
      try { await this.commit(next => { next.catalogStartedAt[event.moduleId] = startedAt; }); }
      catch (error) {
        if (this.failed && permitted()) return { status: 'deferred' };
        throw error;
      }
      if (!permitted()) return { status: 'skipped' };
      if (this.failed) return { status: 'deferred' };
      if (!allowed()) return { status: 'skipped' };
      this.report('catalog-requested', this.observationContext(event, request.attempt));
      if (event.moduleId === CLOUD) {
        try {
          const snapshot = await this.cloudCatalog(startedAt, sequence, options);
          if (!allowed()) return { status: 'skipped' };
          this.shareCatalog(CLOUD, snapshot);
        } catch (error) {
          this.report('catalog-cloud-unavailable', this.observationContext(event, request.attempt));
          if (allowed() && error instanceof BlinkHttpError && error.status === 429) {
            return this.handleAcquisitionFailure(CLOUD, request.attempt, { status: 'failed', reason: 'refused', httpStatus: 429 });
          }
          return { status: allowed() && transientCloudFailure(error) ? 'missing' : 'skipped' };
        }
      } else {
        if (!owner || !context) return { status: 'skipped' };
        const result = await owner.readCatalog({ ...context, operationId: `${request.operationId}:catalog` }, options);
        if (result.status === 'abandoned') return { status: 'abandoned' };
        if (result.status === 'unresolved') return unresolved(result.notDispatched);
        if (result.status !== 'ready') {
          this.report(`catalog-${result.busy ? 'command-busy' : result.reason}`, this.observationContext(event, request.attempt));
          if (result.reason === 'not-started') {
            // Definite local admission refusal allocated no provider operation.
            // Requeue within the age bound without charging a provider attempt.
            await this.commit(next => {
              if (priorCatalogStart === undefined) delete next.catalogStartedAt[event.moduleId];
              else next.catalogStartedAt[event.moduleId] = priorCatalogStart;
            });
            return { status: 'deferred' };
          }
          return this.handleAcquisitionFailure(event.moduleId, request.attempt, result);
        }
        if (result.value.incomplete) {
          this.report('catalog-incomplete', this.observationContext(event, request.attempt));
        }
        this.shareCatalog(event.moduleId, { catalog: indexNativeCatalog(result.value, context.networkId),
          sequence, startedAt, selections: new Map() });
      }
      this.report('catalog-ready', this.observationContext(event, request.attempt));
      scan = this.catalogSelection(event, device, wake);
    }
    if (!allowed() || !scan) return { status: 'skipped' };
    const { selection, cached, fresh } = scan;
    const logContext = this.observationContext(event, request.attempt);
    if (selection.status === 'missing') {
      this.report('catalog-no-eligible-clip', { flow: logContext.flow, attempt: request.attempt, clipEligibility: selection.eligibility });
    } else if (selection.status !== 'found') {
      this.report(`clip-${selection.status}`, logContext);
      return { status: 'skipped' };
    }
    const clips = selection.status === 'found' ? selection.clips : [];
    const match = clips[0];
    const advance = (rejected = false): NativeRecordingAcquisitionResult => {
      if (match) clips.shift();
      if (clips.length || !fresh) return { status: 'continue', eligibleAt: Date.now(), scanStartedAt: cached.startedAt };
      // Only an empty scan or a backlog entirely before the alert merits a second look.
      if ((wake.latestDownloadedAt ?? -Infinity) < request.latestAlertAt && !wake.followUp && request.attempt <= this.options.config.maxRetries) {
        wake.followUp = true;
        wake.snapshot = undefined;
        wake.minSequence = this.sequence + 1;
        wake.dueAt = Date.now() + this.options.config.retryIntervalMs;
        return { status: 'missing' };
      }
      return { status: wake.latestDownloadedAt !== undefined ? 'retrieved' : rejected ? 'skipped' : 'empty' };
    };
    if (!match) return advance();
    if (!this.hasDownloadCapacity()) return { status: 'deferred' };
    let media: NativeStoredMedia;
    if ('cloud' in match) {
      if (event.moduleId !== CLOUD || !isCloudRecordingDevice(device.binding)) return { status: 'skipped' };
      this.report('download-started', logContext);
      try {
        media = await this.options.client.downloadCloudRecording(device.binding, match.cloud, this.cacheDirectory, options);
      } catch (error) {
        this.report('download-cloud-unavailable', logContext);
        if (!allowed()) return { status: 'skipped' };
        if (error instanceof BlinkHttpError && error.status === 429) {
          return this.handleAcquisitionFailure(CLOUD, request.attempt, { status: 'failed', reason: 'refused', httpStatus: 429 });
        }
        if (transientCloudFailure(error) && request.attempt <= this.options.config.maxRetries) return { status: 'missing' };
        if (error instanceof BlinkHttpError && [401, 403].includes(error.status)) {
          cached.selections.delete(event.cameraId);
          return { status: 'skipped' };
        }
        return advance(true);
      }
      if (!allowed()) {
        await this.retireUnclaimedClip(media);
        return { status: 'skipped' };
      }
    } else {
      if (!owner || !context) return { status: 'skipped' };
      const clipContext = { ...context, operationId: `${request.operationId}:clip` };
      const clipRequest = { manifestId: match.manifestId, clip: match.clip };
      let download: ReturnType<NativeStorageOwner['downloadClip']>;
      try {
        download = owner.downloadClip(clipContext, clipRequest, options);
      } catch (error) {
        // URL validation precedes admission. Only this known pre-dispatch refusal
        // can finish the local job without a new module operation or receipt.
        if (!(error instanceof BlinkOperationNotStartedError) || error.reason !== 'invalid-native-route') throw error;
        this.report('download-invalid-media', logContext);
        return advance(true);
      }
      this.report('download-started', logContext);
      let result = await download;
      if (result.status === 'media-deferred') {
        this.report('download-paused-for-live-view', logContext);
      }
      // Keep the same prepared vendor operation and retry only its media GET.
      let interruptions = 0;
      while (result.status === 'media-deferred' && allowed()) {
        if (result.interrupted) interruptions++;
        const retryInterval = this.options.config.retryIntervalMs;
        // Repeated restarts discard bytes. Back off while retaining the original receipt and lease.
        const backoff = result.interrupted ? retryInterval * 2 ** Math.min(interruptions - 1, 2) : retryInterval;
        const delay = Date.now() + backoff < request.expiresAt ? backoff : retryInterval;
        try { await budgetedDelay(delay, options); }
        catch { break; }
        if (!allowed()) break;
        result = await owner.downloadClip(clipContext, clipRequest, options);
      }
      if (result.status === 'media-deferred') return unresolved();
      if (result.status === 'abandoned') return { status: 'abandoned' };
      if (result.status === 'unresolved') return unresolved(result.notDispatched);
      if (result.status !== 'ready') {
        this.report(`download-${result.busy ? 'command-busy' : result.reason}`, this.observationContext(event, request.attempt));
        const outcome = await this.handleAcquisitionFailure(event.moduleId, request.attempt, result);
        return outcome.status === 'skipped' ? advance(true) : outcome;
      }
      media = result.value;
    }
    const asset: DownloadedAsset = { admittedAt: Date.now(), logFlow: logContext.flow, ...media, identity: match.identity,
      capturedAt: 'cloud' in match ? new Date(match.captureTimeMs).toISOString() : match.clip.capturedAt!, moduleId: event.moduleId,
      cameraId: event.cameraId, jobId: request.operationId, policyEpoch, cameraGeneration: request.cameraGeneration };
    this.pendingClipIndexes.set(asset.reference, asset);
    await this.commit(next => this.indexClip(next, asset));
    this.pendingClipIndexes.delete(asset.reference);
    wake.latestDownloadedAt = Math.max(wake.latestDownloadedAt ?? -Infinity, match.captureTimeMs);
    this.cacheBytes += asset.bytes;
    this.report('downloaded', this.observationContext(event, request.attempt));
    if (!allowed()) await this.removeOwnedAsset(asset);
    else this.pumpDelivery();
    return advance();
  }

  private indexClip(state: NativeRecordingRuntimeState, asset: DownloadedAsset): void {
    const retained = this.retainedConsumedClips(state.consumed);
    if (!retained.includes(asset.identity)) {
      if (retained.length >= MAX_CONSUMED_CLIPS) throw new Error('Native clip identity budget exceeded');
      if (state.cloudCapturedAt && retained.length < state.consumed.length) {
        const keep = new Set(retained);
        for (const id of Object.keys(state.cloudCapturedAt)) if (!keep.has(id)) delete state.cloudCapturedAt[id];
      }
      state.consumed = [...retained, asset.identity];
      if (asset.moduleId === CLOUD) (state.cloudCapturedAt ??= {})[asset.identity] = Date.parse(asset.capturedAt);
    }
    state.downloads.push(asset);
  }

  private retainedConsumedClips(identities: string[]): string[] {
    if (identities.length < MAX_CONSUMED_CLIPS) return identities;
    const { clipLookbackMs, maxJobAgeMs } = this.options.config;
    const cutoff = Date.now() - Math.max(clipLookbackMs, maxJobAgeMs);
    const active = new Set([...this.state.downloads, ...this.pendingClipIndexes.values()].map(asset => asset.identity));
    for (const wake of this.wakes.values()) {
      for (const selection of wake.snapshot?.selections.values() ?? []) {
        if (selection.status === 'found') for (const clip of selection.clips) active.add(clip.identity);
      }
    }
    return identities.filter(identity => {
      if (active.has(identity)) return true;
      const cloudTime = this.state.cloudCapturedAt?.[identity];
      if (cloudTime !== undefined) return cloudTime >= cutoff;
      try {
        const values: unknown = JSON.parse(identity);
        return !(Array.isArray(values) && values.length === 6 && Number.isSafeInteger(values[5]) && values[5] < cutoff);
      } catch {
        return true;
      }
    });
  }

  private hasDownloadCapacity(): boolean {
    // The state file budget bounds legacy records during recovery. Apply the
    // count limit only to new downloads so existing owned files can be retired.
    return this.state.downloads.length < MAX_PERSISTED_DOWNLOADS
      && this.retainedConsumedClips(this.state.consumed).length < MAX_CONSUMED_CLIPS
      && this.cacheBytes + NATIVE_RECORDING_MEDIA_LIMITS.sourceBytes <= this.options.config.maxCachedBytes
      && ![...this.owners.values()].some(owner => owner.settlingResult);
  }

  private async retireUnclaimedClip(media: NativeStoredMedia): Promise<void> {
    try {
      await this.removeCacheFile(media);
      this.unclaimedClips.delete(media.reference);
    } catch (error) {
      this.unclaimedClips.set(media.reference, media);
      this.failed = true;
      this.report('unclaimed-clip-cleanup-faulted');
      throw error;
    }
  }

  private async handleAcquisitionFailure(moduleId: string, attempt: number,
    result: Extract<NativeStorageTerminal<never>, { status: 'failed' }>): Promise<NativeRecordingAcquisitionResult> {
    if (result.reason === 'not-started') return { status: 'deferred' };
    if (result.reason !== 'refused' && !result.busy) return { status: 'skipped' };
    // Only a definite provider conflict grows the cooldown. The scheduler
    // still charges the attempt and ends the job at its original age limit.
    const conflict = result.busy || result.httpStatus === 409;
    const multiplier = conflict ? 2 ** Math.min(attempt - 1, 2) : 1;
    const delay = Math.max(this.options.config.catalogRefreshMs, MIN_MODULE_REFUSAL_BACKOFF_MS) * multiplier;
    await this.commit(next => { next.refusedUntil[moduleId] = Date.now() + delay; });
    return { status: 'missing' };
  }

  private pumpDelivery(): void {
    if (this.stopped || this.failed) return;
    if (this.delivering) { this.deliveryWakePending = true; return; }
    this.deliveryWakePending = false;
    if (this.deliveryTimer) globalThis.clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    this.delivering = true;
    let nextWake = Infinity;
    const delivery = (async () => {
      const served = new Set<string>();
      const assets = [...this.state.downloads].sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
      for (const asset of assets) {
        const device = this.cameras.get(asset.cameraId);
        const recording = device?.recording();
        const current = () => this.active && !this.stopped && this.currentScope() && !!recording?.policy.allowed
          && recording.policy.epoch === asset.policyEpoch
          && this.core.cameraGeneration(asset.moduleId, asset.cameraId) === asset.cameraGeneration;
        const offer = this.clipOffers.get(asset.jobId) ?? { attempts: 0, active: false, retryAt: 0 };
        const deadline = (asset.admittedAt ?? Date.parse(asset.capturedAt)) + this.options.config.maxJobAgeMs;
        const fresh = () => Date.now() < deadline;
        const context = { camera: device?.binding.nativeName, flow: asset.logFlow };
        const canRetry = () => current() && fresh() && offer.attempts <= Math.min(1, this.options.config.maxRetries);
        const queueRetry = () => {
          offer.disposition = undefined;
          offer.active = false;
          offer.retryAt = Date.now() + this.options.config.retryIntervalMs;
          nextWake = Math.min(nextWake, deadline, offer.retryAt);
          this.report('delivery-retry-queued', context);
        };
        if (offer.disposition) {
          await this.removeOwnedAsset(asset, offer.disposition);
          continue;
        }
        if (!recording || !current()) { await this.removeOwnedAsset(asset, offer.active ? 'uncertain' : 'not-sent'); continue; }
        if (!fresh() && !offer.active) { this.report('delivery-expired', context); await this.removeOwnedAsset(asset, 'not-sent'); continue; }
        if (served.has(asset.cameraId)) {
          if (!offer.active) nextWake = Math.min(nextWake, deadline);
          continue;
        }
        served.add(asset.cameraId);
        if (offer.active) continue;
        if (offer.retryAt > Date.now() || !recording.available) {
          nextWake = Math.min(nextWake, deadline, offer.retryAt > Date.now() ? offer.retryAt : Infinity);
          continue;
        }
        this.clipOffers.set(asset.jobId, offer);
        offer.attempts++;
        offer.active = true;
        this.report('preparation-started', context);
        const result = await recording.offerDownloaded({ filePath: asset.reference, expectedBytes: asset.bytes, expectedSha256: asset.sha256 },
          { logFlow: asset.logFlow, jobId: asset.jobId, clipIdentity: asset.identity, capturedAt: asset.capturedAt, policyEpoch: asset.policyEpoch },
          current, fresh);
        if (result.status === 'ready' || result.status === 'uncertain') this.report('prepared',
          { ...context, ...(result.recovery ? { recovery: result.recovery } : {}) });
        this.report(result.status === 'ready' ? 'offered' : `delivery-${result.status}-${result.reason}`,
          result.status === 'not-offered' && result.diagnostic ? { ...context, preparation: result.diagnostic } : context);
        if (result.status === 'ready') continue;
        if (result.status === 'not-offered' && result.reason === 'busy' && current()) {
          offer.active = false;
          offer.attempts--;
          nextWake = Math.min(nextWake, deadline, Date.now() + this.options.config.retryIntervalMs);
          continue;
        }
        if (result.status === 'not-offered' && result.reason === 'preparation-failed'
          && result.diagnostic?.deadlineExceeded && canRetry()) {
          queueRetry();
          continue;
        }
        offer.disposition ??= result.status === 'uncertain' || result.reason === 'duplicate' ? 'uncertain' : 'not-sent';
        await this.removeOwnedAsset(asset);
        served.delete(asset.cameraId);
      }
    })().catch(() => { this.failed = true; this.report('local-delivery-faulted'); }).finally(() => {
      this.delivering = false;
      if (this.delivery === delivery) this.delivery = undefined;
      if (this.deliveryWakePending) { this.pumpDelivery(); return; }
      if (Number.isFinite(nextWake) && this.state.downloads.length && !this.stopped && !this.failed) this.deliveryTimer = globalThis.setTimeout(() => {
        this.deliveryTimer = undefined; this.pumpDelivery();
      }, Math.max(0, nextWake - Date.now()));
    });
    this.delivery = delivery;
  }

  private async removeOwnedAsset(asset: DownloadedAsset, fallbackStatus?: ClipDeliveryStatus): Promise<void> {
    await this.removeCacheFile(asset);
    let removed = false;
    await this.commit(next => {
      removed = next.downloads.some(entry => entry.reference === asset.reference);
      next.downloads = next.downloads.filter(entry => entry.reference !== asset.reference);
      if (removed) {
        // A policy cleanup and the delivery pump can retire the same file.
        // Use the verified outcome even when policy cleanup wins the write.
        const offer = this.clipOffers.get(asset.jobId);
        const disposition = offer?.disposition;
        const status = disposition ?? fallbackStatus ?? (offer?.active ? 'uncertain' : 'not-sent');
        const receipt = { identitySha256: createHash('sha256').update(asset.identity).digest('hex'), status, recordedAt: Date.now() };
        next.deliveryReceipts = [...(next.deliveryReceipts ?? []), receipt].slice(-MAX_DELIVERY_RECEIPTS);
      }
    });
    this.clipOffers.delete(asset.jobId);
    if (removed) this.cacheBytes = Math.max(0, this.cacheBytes - asset.bytes);
  }

  private async removeCacheFile(file: { reference: string; bytes: number; sha256?: string }): Promise<void> {
    const orphan = file.sha256 === undefined;
    if (typeof file.reference !== 'string' || path.dirname(file.reference) !== this.cacheDirectory || !Number.isSafeInteger(file.bytes)
      || path.basename(file.reference) === '.DS_Store' || file.bytes < (orphan ? 0 : 1) || file.bytes > 32 * 1024 * 1024
      || (orphan ? !CACHE_ARTIFACT.test(path.basename(file.reference)) : !/^[a-f0-9]{64}$/.test(file.sha256!))) {
      throw new Error('Invalid owned recording cache entry');
    }
    try {
      const stat = await fs.lstat(file.reference);
      if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && (stat.uid !== process.getuid() || (orphan && (stat.mode & 0o077) !== 0)))
        || stat.size !== file.bytes) throw new Error('Recording cache identity changed');
      const handle = await fs.open(file.reference, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat();
        if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) throw new Error('Recording cache identity changed');
        if (!orphan) {
          const hash = createHash('sha256'), block = Buffer.alloc(64 * 1024);
          for (let offset = 0; offset < file.bytes;) {
            const { bytesRead } = await handle.read(block, 0, Math.min(block.length, file.bytes - offset), offset);
            if (!bytesRead) throw new Error('Recording cache file changed');
            hash.update(block.subarray(0, bytesRead)); offset += bytesRead;
          }
          if (hash.digest('hex') !== file.sha256) throw new Error('Recording cache content changed');
        }
        const current = await fs.lstat(file.reference);
        if (current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size || current.isSymbolicLink()) throw new Error('Recording cache identity changed');
      } finally { await handle.close(); }
      await fs.unlink(file.reference);
    } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
  }

  private async reconcileCache(): Promise<void> {
    // The native owner's durable result can precede the runtime's downloads index.
    for (const { state } of Object.values(this.state.nativeByModule)) {
      const operation = state.operation;
      if (operation?.kind === 'clip' && operation.phase === 'finished' && operation.result?.status === 'ready') {
        await this.removeCacheFile(operation.result.value as NativeStoredMedia);
      }
    }
    // A crash can also precede that result receipt, including atomic-link promotion.
    // Retire only generated regular/private artifacts; leave unexpected names and all remote receipts intact.
    for (const name of await fs.readdir(this.cacheDirectory)) {
      if (!CACHE_ARTIFACT.test(name)) continue;
      const reference = path.join(this.cacheDirectory, name);
      const stat = await fs.lstat(reference).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!stat) continue;
      await this.removeCacheFile({ reference, bytes: stat.size });
      this.report('orphan-cache-retired');
    }
  }

  private async countCache(): Promise<void> {
    this.cacheBytes = 0;
    for (const name of await fs.readdir(this.cacheDirectory)) {
      if (name === '.DS_Store') continue;
      const stat = await fs.lstat(path.join(this.cacheDirectory, name));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsupported entry in owned recording cache');
      this.cacheBytes += stat.size;
    }
    if (this.cacheBytes > this.options.config.maxCachedBytes) this.report('cache-capacity-exceeded');
  }

  private async privateDirectory(directory: string): Promise<void> {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && ((stat.mode & 0o777) !== 0o700 || stat.uid !== uid))) {
      throw new Error('Native recording directory must be private and owned by this process');
    }
  }

  /** Client/tier rotation cannot hide another durable obligation for the same Blink account. */
  private async assertPriorScopesSettled(): Promise<void> {
    const parent = path.dirname(this.directory), names = await fs.readdir(parent);
    if (names.length > 1024) throw new Error('Native recording scope inventory exceeded');
    for (const name of names) {
      if (name === '.DS_Store' || name === path.basename(this.directory) || !name.startsWith(`${this.options.scope.accountId}-`)) continue;
      const priorDirectory = path.join(parent, name), match = /^([1-9][0-9]*)-([1-9][0-9]*)-([a-z0-9]{4})$/i.exec(name);
      if (!match) throw new Error('Invalid prior native recording scope');
      const stat = await fs.lstat(priorDirectory), uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o777) !== 0o700))) {
        throw new Error('Unsafe prior native recording scope');
      }
      let prior: NativeRecordingRuntimeState;
      try {
        const filename = path.join(priorDirectory, 'state.json'), file = await fs.lstat(filename);
        if (!file.isFile() || file.isSymbolicLink() || file.size > MAX_STATE_BYTES
          || (uid !== undefined && (file.uid !== uid || (file.mode & 0o777) !== 0o600))) throw new Error('Unsafe prior native recording state');
        prior = await readOwnerOnlyJsonFile<NativeRecordingRuntimeState>(filename);
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') continue;
        throw error;
      }
      if (!prior || prior.version !== 1 || !prior.scope || prior.scope.accountId !== Number(match[1])
        || prior.scope.clientId !== Number(match[2]) || prior.scope.tier !== match[3]
        || !Number.isSafeInteger(prior.scope.clientId) || prior.scope.clientId <= 0
        || !prior.nativeByModule || typeof prior.nativeByModule !== 'object' || Array.isArray(prior.nativeByModule)
        || (prior.remoteOperations !== undefined && (!prior.remoteOperations || typeof prior.remoteOperations !== 'object'
          || Array.isArray(prior.remoteOperations)))
        || (prior.core !== undefined && (!prior.core || prior.core.version !== 1 || !Array.isArray(prior.core.queue)))) {
        throw new Error('Invalid prior native recording state');
      }
      const terminal = (state?: NativeStorageState) => state?.version === 1 && (!state.operation
        || state.operation.phase === 'abandoned' || !isRemoteOperationLeaseActive(state.operation.expiresAt)
        || (state.operation.phase === 'finished' && ['ready', 'failed'].includes(state.operation.result?.status ?? '')));
      const pendingNative = Object.entries(prior.nativeByModule).some(([moduleId, entry]) => !entry || !entry.scope || !entry.state
        || entry.scope.accountId !== this.options.scope.accountId || entry.state.version !== 1
        || !Number.isSafeInteger(entry.scope.networkId) || entry.scope.networkId <= 0
        || !Number.isSafeInteger(entry.scope.syncModuleId) || entry.scope.syncModuleId <= 0
        || moduleId !== `${entry.scope.networkId}:${entry.scope.syncModuleId}`
        || (entry.state.operation !== undefined && (!terminal(entry.state)
          || entry.state.operation.accountId !== entry.scope.accountId || entry.state.operation.networkId !== entry.scope.networkId
          || entry.state.operation.syncModuleId !== entry.scope.syncModuleId)));
      const queued = prior.core?.queue?.[0], queuedModule = queued?.observation?.moduleId;
      const coreLease = prior.core?.operation && queued ? Math.min(prior.core.operation.startedAt + REMOTE_OPERATION_LEASE_MS,
        queued.deadline ?? Infinity, queued.observation.occurredAt + this.options.config.maxJobAgeMs) : undefined;
      if (isRemoteOperationLeaseActive(prior.remoteOperations?.liveView?.expiresAt)
        || isRemoteOperationLeaseActive(prior.remoteOperations?.stateCommand?.expiresAt) || pendingNative
        || (isRemoteOperationLeaseActive(coreLease) && queuedModule && queuedModule !== CLOUD && !terminal(prior.nativeByModule[queuedModule]?.state))) {
        throw new Error('Prior client/tier scope has unresolved Blink operation ownership');
      }
      if (prior.remoteOperations?.liveView || prior.remoteOperations?.stateCommand || prior.core?.operation) this.report('prior-scope-operation-advisory');
    }
  }

  private currentScope(): boolean {
    const scope = this.options.client.getCachedIdentity();
    return scope.accountId === this.options.scope.accountId && scope.clientId === this.options.scope.clientId && scope.tier === this.options.scope.tier;
  }

  private async readState(): Promise<NativeRecordingRuntimeState> {
    const stat = await fs.lstat(this.statePath);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_BYTES
      || (uid !== undefined && ((stat.mode & 0o777) !== 0o600 || stat.uid !== uid))) throw new Error('Unsafe native recording state');
    return readOwnerOnlyJsonFile<NativeRecordingRuntimeState>(this.statePath);
  }

  private commit(update: (state: NativeRecordingRuntimeState) => void | Promise<void>): Promise<void> {
    const write = this.writes.then(async () => {
      if ((this.failed && !this.persistenceRecovery) || this.writerReleased) throw new Error('Native recording persistence unavailable');
      const next = clone(this.state);
      const updating = update(next);
      if (updating) await updating;
      if (Buffer.byteLength(JSON.stringify(next)) > MAX_STATE_BYTES) throw new Error('Native recording state budget exceeded');
      await withinRequestBudget(this.writeStateFile(next), { deadline: Date.now() + REMOTE_OPERATION_LEASE_MS });
      if (this.writerReleased) throw new Error('Native recording writer was released');
      this.state = next;
      // Every module survives every shared write; no finished owner erases another fence.
      for (const entry of Object.values(next.nativeByModule)) this.options.client.setNativeStorageOwner(entry.scope, entry.state);
    });
    this.writes = write.catch(() => { this.failed = true; this.report('persistence-faulted'); });
    return write;
  }

  private writeStateFile(next: NativeRecordingRuntimeState): Promise<void> {
    const filename = this.statePath;
    const previous = stateFileWrites.get(filename) ?? Promise.resolve();
    const write = previous.catch(() => undefined).then(async () => {
      if (this.writerReleased) throw new Error('Native recording writer was released');
      await writeOwnerOnlyJsonFile(filename, next);
    });
    stateFileWrites.set(filename, write);
    void write.finally(() => { if (stateFileWrites.get(filename) === write) stateFileWrites.delete(filename); }).catch(() => undefined);
    return write;
  }
}
