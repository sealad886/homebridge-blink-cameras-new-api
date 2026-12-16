/** HAP0.14 finite-file recording delivery, independent of Blink acquisition. */
import { Buffer } from 'node:buffer';
import { HDSProtocolSpecificErrorReason, type CameraRecordingConfiguration, type CameraRecordingDelegate,
  type HAP, type RecordingPacket } from 'homebridge';
import { recordingFragmentBudgetMs } from './external-recording';
import { prepareNativeRecording, snapshotNativeRecordingConfiguration, NativeRecordingPreparationError,
  type NativeRecordingPreparationDiagnostic, type NativeRecordingPreparationOptions, type NativeRecordingRecovery,
  type NativeRecordingSource, type PreparedNativeRecording } from './native-recording-preparation';

export interface NativeRecordingDeliveryMetadata {
  logFlow?: string;
  jobId: string;
  clipIdentity: string;
  capturedAt: string;
  /** Capture before acquisition, not after a delayed download finishes. */
  policyEpoch: number;
}
export interface NativeRecordingPolicy {
  epoch: number;
  configurationRevision: number;
  recordingActive: boolean;
  cameraActive: boolean;
  audioActive: boolean;
  configured: boolean;
  allowed: boolean;
}
export type NativeRecordingOfferResult = { status: 'ready'; recovery?: NativeRecordingRecovery } | { status: 'uncertain'; reason: 'motion-publication-failed' | 'policy-changed-after-offer'; recovery?: NativeRecordingRecovery } |
  { status: 'not-offered'; reason: 'disabled' | 'busy' | 'duplicate' | 'policy-changed' | 'preparation-failed'; diagnostic?: NativeRecordingPreparationDiagnostic };
export type NativeRecordingDeliveryOutcome = 'request-rejected' | 'requested' | 'transfer-finished' | 'transport-acknowledged' | 'closed' | 'cancelled' | 'not-requested' | 'uncertain';
const hapCloseReasons = {
  [HDSProtocolSpecificErrorReason.NORMAL]: 'hap-close-normal',
  [HDSProtocolSpecificErrorReason.NOT_ALLOWED]: 'hap-close-not-allowed',
  [HDSProtocolSpecificErrorReason.BUSY]: 'hap-close-busy',
  [HDSProtocolSpecificErrorReason.CANCELLED]: 'hap-close-cancelled',
  [HDSProtocolSpecificErrorReason.UNSUPPORTED]: 'hap-close-unsupported',
  [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE]: 'hap-close-unexpected-failure',
  [HDSProtocolSpecificErrorReason.TIMEOUT]: 'hap-close-timeout',
  [HDSProtocolSpecificErrorReason.BAD_DATA]: 'hap-close-bad-data',
  [HDSProtocolSpecificErrorReason.PROTOCOL_ERROR]: 'hap-close-protocol-error',
  [HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION]: 'hap-close-invalid-configuration',
} as const;
const deliveryReasons = [
  ...Object.values(hapCloseReasons), 'hap-close-unspecified', 'hap-close-unknown', 'hap-abort', 'ack-wait-expired',
  'generator-error', 'generator-ended-early', 'delivery-invalidated', 'motion-publication-failed',
  'policy-disabled', 'offer-revoked', 'stream-busy', 'no-ready-offer', 'offer-expired', 'offer-invalid',
] as const;
export type NativeRecordingDeliveryReason = typeof deliveryReasons[number];
export function isNativeRecordingDeliveryReason(reason: unknown): reason is NativeRecordingDeliveryReason {
  return (deliveryReasons as readonly unknown[]).includes(reason);
}
export interface NativeRecordingDeliveryEvent {
  metadata?: NativeRecordingDeliveryMetadata;
  outcome: NativeRecordingDeliveryOutcome;
  /** The final fragment reached the HAP iterator yield boundary. */
  finalSent?: boolean;
  reason?: NativeRecordingDeliveryReason;
}
export interface NativeRecordingDelegateOptions {
  preparation: NativeRecordingPreparationOptions;
  HDSProtocolError: HAP['HDSProtocolError'];
  /** Internal HSV trigger only. Do not feed this signal back into provider acquisition. */
  readyMotion(active: boolean): void;
  policyChanged?(policy: NativeRecordingPolicy): void | Promise<void>;
  deliveryOutcome?(event: NativeRecordingDeliveryEvent): void | Promise<void>;
  offerTimeoutMs?: number;
  acknowledgementTimeoutMs?: number;
  /** Explicit local-media test/qualification injection. Normal use runs the finite converter. */
  prepare?: typeof prepareNativeRecording;
}
interface Offer {
  metadata: NativeRecordingDeliveryMetadata;
  prepared: PreparedNativeRecording;
  epoch: number;
  revision: number;
  expiresAt: number;
  current?: () => boolean;
}
interface RecordingStream extends Omit<Offer, 'prepared'> {
  prepared?: PreparedNativeRecording;
  streamId: number;
  owner: globalThis.AbortController;
  closed: boolean;
  finalSent: boolean;
  generatorFinished: boolean;
}

function wait(milliseconds: number, signal: globalThis.AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Recording wait cancelled'));
  return new Promise((resolve, reject) => {
    const cancel = () => { globalThis.clearTimeout(timer); reject(new Error('Recording wait cancelled')); };
    const timer = globalThis.setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, milliseconds);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** One prepared/active clip per camera. The caller owns any downloaded-file backlog. */
export class NativeRecordingDelegate implements CameraRecordingDelegate {
  private recordingActive = false;
  private cameraActive = true;
  private audioActive = false;
  private configuration?: CameraRecordingConfiguration;
  private configurationRevision = 0;
  private epoch = 0;
  private stopped = false;
  private motion = false;
  private preparing?: { owner: globalThis.AbortController; done: Promise<NativeRecordingOfferResult> };
  private ready?: Offer;
  private stream?: RecordingStream;
  private offerTimer?: ReturnType<typeof globalThis.setTimeout>;
  private acknowledgementTimer?: ReturnType<typeof globalThis.setTimeout>;
  private readonly offered = new Set<string>();
  private readonly offerTimeout: number;
  private readonly acknowledgementTimeout: number;

  constructor(private readonly options: NativeRecordingDelegateOptions) {
    this.offerTimeout = options.offerTimeoutMs ?? 30000;
    this.acknowledgementTimeout = options.acknowledgementTimeoutMs ?? 15000;
    if (typeof options.readyMotion !== 'function' || ![this.offerTimeout, this.acknowledgementTimeout]
      .every(value => Number.isInteger(value) && value >= 1000 && value <= 120000)) throw new Error('Invalid finite recording delivery options');
  }

  get policy(): NativeRecordingPolicy {
    return { epoch: this.epoch, configurationRevision: this.configurationRevision, recordingActive: this.recordingActive,
      cameraActive: this.cameraActive, audioActive: this.audioActive, configured: !!this.configuration,
      allowed: !this.stopped && this.recordingActive && this.cameraActive && !!this.configuration };
  }
  get available(): boolean { return this.policy.allowed && !this.preparing && !this.ready && !this.stream; }
  snapshot(): { policy: NativeRecordingPolicy; state: 'stopped' | 'disabled' | 'idle' | 'preparing' | 'ready' | 'streaming' | 'awaiting-ack'; bytes: number } {
    return { policy: this.policy,
      state: this.stopped ? 'stopped' : !this.policy.allowed ? 'disabled' : this.preparing ? 'preparing' : this.ready ? 'ready' :
        this.stream ? this.stream.generatorFinished ? 'awaiting-ack' : 'streaming' : 'idle',
      bytes: this.ready?.prepared.bytes ?? this.stream?.prepared?.bytes ?? 0 };
  }

  updateRecordingActive(active: boolean): void {
    if (this.recordingActive === active || this.stopped) return;
    this.recordingActive = active; this.epoch++;
    this.cancelPending();
    if (!active) this.cancelStream();
    this.notifyPolicy();
  }
  updateCameraActive(active: boolean): void {
    if (this.cameraActive === active || this.stopped) return;
    this.cameraActive = active; this.epoch++;
    this.cancelPending();
    if (!active) this.cancelStream();
    this.notifyPolicy();
  }
  updateRecordingAudioActive(active: boolean): void {
    if (this.audioActive === active || this.stopped) return;
    this.audioActive = active; this.epoch++;
    this.cancelPending();
    if (!active && this.stream?.prepared?.audioActive) this.cancelStream();
    this.notifyPolicy();
  }
  updateRecordingConfiguration(configuration: CameraRecordingConfiguration | undefined): void {
    if (this.stopped) return;
    let selected: CameraRecordingConfiguration | undefined;
    try { selected = configuration ? snapshotNativeRecordingConfiguration(configuration) : undefined; }
    catch { selected = undefined; }
    if (JSON.stringify(selected) === JSON.stringify(this.configuration)) return;
    this.configuration = selected; this.configurationRevision++;
    this.cancelPending();
    if (!selected) { this.epoch++; this.cancelStream(); }
    // Ordinary changes apply to the next stream; the current stream owns its snapshot.
    this.notifyPolicy();
  }

  async offerDownloaded(source: NativeRecordingSource, metadata: NativeRecordingDeliveryMetadata,
    current?: () => boolean, canOffer?: () => boolean): Promise<NativeRecordingOfferResult> {
    if (!this.policy.allowed) return { status: 'not-offered', reason: 'disabled' };
    if (!this.isCurrent(current) || !this.isCurrent(canOffer)) return { status: 'not-offered', reason: 'policy-changed' };
    if (!metadata || !metadata.jobId || metadata.jobId.length > 256 || !metadata.clipIdentity || metadata.clipIdentity.length > 1024 ||
        !Number.isFinite(Date.parse(metadata.capturedAt)) || metadata.policyEpoch !== this.epoch) return { status: 'not-offered', reason: 'policy-changed' };
    if (this.offered.has(metadata.clipIdentity)) return { status: 'not-offered', reason: 'duplicate' };
    if (!this.available) return { status: 'not-offered', reason: 'busy' };
    const owner = new globalThis.AbortController(), epoch = this.epoch, revision = this.configurationRevision;
    const selected = this.configuration!, audioActive = this.audioActive;
    const detached = Object.freeze({ ...metadata });
    const run = (async (): Promise<NativeRecordingOfferResult> => {
      let prepared: PreparedNativeRecording | undefined;
      try {
        prepared = await (this.options.prepare ?? prepareNativeRecording)(source, selected, audioActive, owner.signal, this.options.preparation);
        if (owner.signal.aborted || !this.policy.allowed || epoch !== this.epoch || revision !== this.configurationRevision
          || prepared.disposed || !this.isCurrent(current) || !this.isCurrent(canOffer)) {
          prepared.dispose(); return { status: 'not-offered', reason: 'policy-changed' };
        }
        const offered: Offer = { metadata: detached, prepared, epoch, revision, current, expiresAt: globalThis.performance.now() + this.offerTimeout };
        this.ready = offered;
        this.offered.add(detached.clipIdentity);
        while (this.offered.size > 128) this.offered.delete(this.offered.values().next().value!);
        try { this.setMotion(true); }
        catch {
          const offer = this.ready; this.ready = undefined;
          if (offer) { offer.prepared.dispose(); this.report(offer, 'uncertain', undefined, 'motion-publication-failed'); }
          this.setMotionSafely(false);
          return { status: 'uncertain', reason: 'motion-publication-failed', ...(prepared.recovery ? { recovery: prepared.recovery } : {}) };
        }
        if (!this.isCurrent(current)) {
          this.cancelPending(); this.cancelStream();
          return { status: 'uncertain', reason: 'policy-changed-after-offer', ...(prepared.recovery ? { recovery: prepared.recovery } : {}) };
        }
        if (this.ready !== offered && this.stream?.prepared !== prepared) return { status: 'uncertain', reason: 'policy-changed-after-offer', ...(prepared.recovery ? { recovery: prepared.recovery } : {}) };
        if (this.ready === offered) {
          this.offerTimer = globalThis.setTimeout(() => this.expireOffer(offered), this.offerTimeout);
        }
        return { status: 'ready', ...(prepared.recovery ? { recovery: prepared.recovery } : {}) };
      } catch (error) {
        prepared?.dispose();
        return { status: 'not-offered', reason: owner.signal.aborted ? 'policy-changed' : 'preparation-failed',
          ...(!owner.signal.aborted && error instanceof NativeRecordingPreparationError ? { diagnostic: error.diagnostic } : {}) };
      }
    })();
    this.preparing = { owner, done: run };
    try { return await run; }
    finally { if (this.preparing?.owner === owner) this.preparing = undefined; }
  }

  async *handleRecordingStreamRequest(streamId: number, signal?: globalThis.AbortSignal): AsyncGenerator<RecordingPacket> {
    if (signal?.aborted) return;
    const expired = this.ready && globalThis.performance.now() >= this.ready.expiresAt ? this.ready : undefined;
    if (expired) this.expireOffer(expired);
    const offer = this.ready;
    const current = offer && this.isCurrent(offer.current);
    const policyAllowed = this.policy.allowed;
    const busy = !!this.stream;
    if (!policyAllowed || !offer || !current || busy || offer.epoch !== this.epoch
      || offer.revision !== this.configurationRevision || offer.prepared.disposed) {
      if (offer && !current) this.cancelPending();
      const { HDSProtocolError } = this.options;
      let reason = HDSProtocolSpecificErrorReason.CANCELLED;
      if (!policyAllowed || (offer && !current)) reason = HDSProtocolSpecificErrorReason.NOT_ALLOWED;
      else if (busy) reason = HDSProtocolSpecificErrorReason.BUSY;
      const rejection = !policyAllowed ? 'policy-disabled' : offer && !current ? 'offer-revoked' :
        busy ? 'stream-busy' : offer ? 'offer-invalid' : expired ? 'offer-expired' : 'no-ready-offer';
      this.report(offer ?? this.stream ?? expired, 'request-rejected', undefined, rejection);
      const error = new HDSProtocolError(reason);
      // HAP 0.14's transpiled Error loses its prototype, but its close handler checks instanceof.
      Object.setPrototypeOf(error, HDSProtocolError.prototype);
      throw error;
    }
    this.ready = undefined;
    if (this.offerTimer) globalThis.clearTimeout(this.offerTimer);
    this.offerTimer = undefined;
    const stream: RecordingStream = { ...offer, streamId, owner: new globalThis.AbortController(), closed: false, finalSent: false, generatorFinished: false };
    this.stream = stream;
    const abort = () => {
      stream.closed = true;
      stream.owner.abort();
      // HAP issues the reason-bearing close callback synchronously after abort.
      globalThis.queueMicrotask(() => this.finishStream(stream, 'cancelled', 'hap-abort'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    this.report(stream, 'requested');
    const startedAt = globalThis.performance.now();
    const allowed = () => !stream.owner.signal.aborted && !offer.prepared.disposed && this.isCurrent(stream.current);
    let generatorError = false;
    try {
      if (stream.closed) return;
      if (!allowed()) throw new Error('Native recording permission was revoked');
      yield { data: Buffer.from(offer.prepared.initialization), isLast: false };
      const { fragments, configuration } = offer.prepared;
      const budgetMs = recordingFragmentBudgetMs(configuration);
      for (let index = 0; index < fragments.length; index++) {
        const fragment = fragments[index];
        // Short fragments share the video lead a full fragment could use.
        const sendAt = budgetMs > 1000 && fragment.durationMs > 0 && fragment.durationMs < budgetMs
          ? Math.max(0, fragment.startMs + fragment.durationMs - budgetMs) : fragment.startMs;
        const delay = startedAt + sendAt - globalThis.performance.now();
        if (delay > 0 && !stream.owner.signal.aborted) {
          try { await wait(delay, stream.owner.signal); } catch { /* Closing and policy checks below decide the outcome. */ }
        }
        if (stream.closed) return;
        if (!allowed()) throw new Error('Native recording permission was revoked');
        const isLast = index === fragments.length - 1;
        const packet = { data: Buffer.from(fragment.data), isLast };
        if (isLast) { stream.finalSent = true; this.report(stream, 'transfer-finished'); }
        yield packet;
      }
    } catch (error) {
      generatorError = true;
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      stream.generatorFinished = true;
      if (this.stream === stream) {
        this.setMotionSafely(false);
        if (!stream.finalSent) {
          if (signal?.aborted) this.finishStream(stream, 'cancelled', 'hap-abort');
          else this.finishStream(stream, 'uncertain', generatorError ? 'generator-error' : 'generator-ended-early');
        }
        else {
          // HAP owns copies of yielded packets. Keep only the stream identity for teardown.
          stream.prepared?.dispose();
          stream.prepared = undefined;
          this.acknowledgementTimer = globalThis.setTimeout(
            () => this.finishStream(stream, 'uncertain', 'ack-wait-expired'), this.acknowledgementTimeout);
        }
      }
    }
  }

  acknowledgeStream(streamId: number): void {
    const stream = this.stream;
    if (stream?.streamId === streamId && stream.finalSent) this.finishStream(stream, 'transport-acknowledged');
  }
  closeRecordingStream(streamId: number, reason: HDSProtocolSpecificErrorReason | undefined): void {
    const stream = this.stream;
    if (!stream || stream.streamId !== streamId) return;
    const closeReason = reason === undefined ? 'hap-close-unspecified' :
      Number.isInteger(reason) ? hapCloseReasons[reason] ?? 'hap-close-unknown' : 'hap-close-unknown';
    stream.closed = true;
    this.finishStream(stream, reason === HDSProtocolSpecificErrorReason.NORMAL ? 'closed' : 'uncertain', closeReason);
  }

  /** Retire one runtime's media without changing HomeKit's explicit configuration or privacy choices. */
  async invalidateDelivery(): Promise<void> {
    this.epoch++;
    const pending = this.preparing?.done;
    this.cancelPending(); this.cancelStream();
    await pending;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true; this.recordingActive = false;
    await this.invalidateDelivery();
    this.notifyPolicy();
  }

  private expireOffer(offer: Offer): void {
    if (this.ready !== offer) return;
    if (this.offerTimer) globalThis.clearTimeout(this.offerTimer);
    this.offerTimer = undefined;
    this.ready = undefined;
    offer.prepared.dispose();
    this.setMotionSafely(false);
    this.report(offer, 'not-requested', undefined, 'offer-expired');
  }

  private cancelPending(): void {
    this.preparing?.owner.abort();
    if (this.offerTimer) globalThis.clearTimeout(this.offerTimer);
    this.offerTimer = undefined;
    const offer = this.ready; this.ready = undefined;
    if (offer) { offer.prepared.dispose(); this.setMotionSafely(false); this.report(offer, 'cancelled', undefined, 'delivery-invalidated'); }
  }
  private isCurrent(current?: () => boolean): boolean {
    try { return current?.() ?? true; }
    catch { return false; }
  }
  private cancelStream(): void {
    const stream = this.stream;
    if (stream) this.finishStream(stream, 'cancelled', 'delivery-invalidated');
  }
  private finishStream(stream: RecordingStream, outcome: NativeRecordingDeliveryOutcome, reason?: NativeRecordingDeliveryReason): void {
    if (this.stream !== stream) return;
    this.stream = undefined; stream.owner.abort();
    if (this.acknowledgementTimer) globalThis.clearTimeout(this.acknowledgementTimer);
    this.acknowledgementTimer = undefined;
    stream.prepared?.dispose(); this.setMotionSafely(false); this.report(stream, outcome, stream.finalSent, reason);
  }
  private setMotion(active: boolean): void {
    if (this.motion === active) return;
    this.motion = active; this.options.readyMotion(active);
  }
  private setMotionSafely(active: boolean): void { try { this.setMotion(active); } catch { /* Media still retires if a HAP observer fails. */ } }
  private notifyPolicy(): void {
    try { void Promise.resolve(this.options.policyChanged?.(this.policy)).catch(() => undefined); }
    catch { /* Local privacy fences are already applied. */ }
  }
  private report(offer: Pick<Offer, 'metadata'> | undefined, outcome: NativeRecordingDeliveryOutcome, finalSent?: boolean,
    reason?: NativeRecordingDeliveryReason): void {
    try { void Promise.resolve(this.options.deliveryOutcome?.({ metadata: offer?.metadata, outcome,
      ...(finalSent !== undefined ? { finalSent } : {}), ...(reason ? { reason } : {}) })).catch(() => undefined); }
    catch { /* Observers cannot retain media resources. */ }
  }
}
