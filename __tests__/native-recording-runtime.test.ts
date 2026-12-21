import { Buffer } from 'node:buffer';
import { createECDH, createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { setImmediate as realImmediate } from 'node:timers/promises';
import { HDSProtocolError, HDSProtocolSpecificErrorReason } from 'hap-nodejs';
import type { CameraRecordingConfiguration } from 'homebridge';
import { BlinkApi, BlinkOperationNotStartedError, type BlinkRemoteOperationOwnership } from '../src/blink-api/client';
import type { BlinkAuth } from '../src/blink-api/auth';
import { BLINK_FIREBASE_CLIENT } from '../src/blink-api/fcm-config';
import { BlinkHttpError } from '../src/blink-api/http';
import { FcmEventSource, type FcmEventSourceOptions } from '../src/blink-api/fcm/source';
import { FCM_BUNDLE_ID, type Credentials, type FcmNotification, type FcmReceiverState, type FcmWorkerHandle, type WorkerCommand } from '../src/blink-api/fcm/types';
import { NativeStorageMediaDeferred, type NativeStorageTransport, type NativeStoredMedia } from '../src/blink-api/native-storage';
import type { NativeMotionDevice } from '../src/blink-api/motion-events';
import { writeOwnerOnlyJsonFile } from '../src/blink-api/secure-json-file';
import * as secureJson from '../src/blink-api/secure-json-file';
import { NativeRecordingDelegate } from '../src/accessories/native-recording-delegate';
import { NativeRecordingPreparationError, type PreparedNativeRecording, type prepareNativeRecording } from '../src/accessories/native-recording-preparation';
import { resolveNativeRecordingConfig, type NativeRecordingConfigInput } from '../src/native-recording-config';
import { NativeRecordingRuntime, type NativeRecordingRuntimeOptions, type NativeRecordingRuntimeState } from '../src/native-recording-runtime';
import { OperationTimeoutError } from '../src/operation-budget';

const scope = { accountId: 10, clientId: 11, tier: 'u000' };
const configuration = (): CameraRecordingConfiguration => ({
  prebufferLength: 4000, eventTriggerTypes: [1], mediaContainerConfiguration: { type: 0, fragmentLength: 1000 },
  videoCodec: { type: 0, resolution: [320, 180, 15], parameters: { profile: 0, level: 0, bitRate: 300, iFrameInterval: 1000 } },
  audioCodec: { type: 0, samplerate: 1, audioChannels: 1, bitrateMode: 0, bitrate: 32 },
});
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { resolve, promise }; };

/** Real local I/O settles independently of simulated provider/HAP deadlines. */
async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = jest.getRealSystemTime() + 3000;
  while (!await predicate()) {
    if (jest.getRealSystemTime() > deadline) throw new Error('Local runtime did not settle');
    await realImmediate(); await jest.advanceTimersByTimeAsync(0);
  }
}

function prepared(selected: CameraRecordingConfiguration, audioActive: boolean): PreparedNativeRecording {
  let disposed = false;
  return { initialization: Buffer.from('initialization'), fragments: [{ data: Buffer.from('complete-native-video'), startMs: 0, durationMs: 1000 }],
    configuration: selected, audioActive, bytes: 35, durationMs: 1000, sourceSha256: 'a'.repeat(64), preparedSha256: 'b'.repeat(64),
    get disposed() { return disposed; }, dispose: () => { disposed = true; } };
}

async function acknowledgeClip(delegate: NativeRecordingDelegate, streamId = 1): Promise<void> {
  const stream = delegate.handleRecordingStreamRequest(streamId);
  expect((await stream.next()).done).toBe(false);
  expect((await stream.next()).value?.isLast).toBe(true);
  expect((await stream.next()).done).toBe(true);
  delegate.acknowledgeStream(streamId);
}

describe('native recording runtime composition', () => {
  const itIfPosix = process.platform === 'win32' || typeof process.getuid !== 'function' ? it.skip : it;
  let root: string;
  let runtimes: NativeRecordingRuntime[];
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'blink-runtime-')); runtimes = [];
    jest.useFakeTimers(); jest.setSystemTime(new Date('2026-11-09T06:00:00Z'));
  });
  afterEach(async () => {
    await Promise.all(runtimes.map(runtime => runtime.stop()));
    jest.useRealTimers(); await fs.rm(root, { recursive: true, force: true });
  });

  async function setup(overrides: { config?: NativeRecordingConfigInput; exposure?: boolean; hsv?: boolean; automaticDelay?: boolean;
    prepare?: typeof prepareNativeRecording; storagePath?: string; nativeStorage?: boolean; secondCamera?: boolean;
    nativeName?: string; cornerNativeName?: string; mediaDeviceType?: string;
    start?: boolean; report?: NativeRecordingRuntimeOptions['report'];
    matchingDevices?: readonly NativeMotionDevice[]; eventSourceFactory?: NativeRecordingRuntimeOptions['eventSourceFactory'] } = {}) {
    let runtime: NativeRecordingRuntime | undefined, source!: FcmEventSourceOptions;
    let remoteSave!: (state: BlinkRemoteOperationOwnership) => Promise<void>;
    let directory = '', nextCommand = 100, insideProvider = false;
    const reports: { event: string; context?: Parameters<NativeRecordingRuntimeOptions['report']>[1] }[] = [];
    const events: string[] = [], publicMotion = jest.fn(), readyMotion = jest.fn();
    const media = [{ id: 101, network_id: 20, device_name: 'Entry native name', created_at: new Date(Date.now()).toISOString(),
      media: '/api/v1/accounts/10/networks/20/sync_modules/30/local_storage/manifest/91/clip/request/101/' }];
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockImplementation(async (input, selected, audioActive) => {
      expect(insideProvider).toBe(false);
      expect((await fs.readFile(input.filePath)).length).toBe(input.expectedBytes);
      return prepared(selected, audioActive);
    });
    const delegate = new NativeRecordingDelegate({ preparation: { admit: work => work() }, HDSProtocolError,
      prepare: overrides.prepare ?? prepare, readyMotion,
      policyChanged: policy => runtime?.policyChanged('camera:40', policy),
      deliveryOutcome: event => runtime?.deliveryOutcome(event.outcome, 'camera:40', event) });
    delegate.updateRecordingConfiguration(configuration()); delegate.updateRecordingActive(true);
    const cornerReady = jest.fn();
    const cornerDelegate = overrides.secondCamera ? new NativeRecordingDelegate({
      preparation: { admit: work => work() }, HDSProtocolError, prepare, readyMotion: cornerReady,
      policyChanged: policy => runtime?.policyChanged('camera:41', policy), deliveryOutcome: event => runtime?.deliveryOutcome(event.outcome, 'camera:41', event),
    }) : undefined;
    cornerDelegate?.updateRecordingConfiguration(configuration()); cornerDelegate?.updateRecordingActive(true);
    const state = async () => JSON.parse(await fs.readFile(path.join(runtime!.directory, 'state.json'), 'utf8')) as NativeRecordingRuntimeState;
    const transport: jest.Mocked<NativeStorageTransport> = {
      postEmpty: jest.fn<ReturnType<NativeStorageTransport['postEmpty']>, Parameters<NativeStorageTransport['postEmpty']>>().mockImplementation(async () => {
        // Both the scheduler intent and the exact module command intent must be durable before POST.
        const saved = await state();
        expect(saved.core?.operation?.status).toBe('active');
        expect(saved.nativeByModule['20:30'].state.operation?.phase).toBe('intent');
        return { id: nextCommand++ };
      }),
      getJson: jest.fn<ReturnType<NativeStorageTransport['getJson']>, Parameters<NativeStorageTransport['getJson']>>().mockImplementation(async route => route.base === 'root' ? { complete: true, status: 0, commands: [{ id: 200 }] } :
        { manifest_id: 91, media, page_size: 1000, pagination_key: null }),
      validateMediaUrl: jest.fn(value => value),
      downloadMedia: jest.fn<ReturnType<NativeStorageTransport['downloadMedia']>, Parameters<NativeStorageTransport['downloadMedia']>>().mockImplementation(async location => {
        const bytes = Buffer.from(`downloaded ${location}`), reference = path.join(directory, `clip-${nextCommand}.mp4`);
        await fs.writeFile(reference, bytes, { mode: 0o600, flag: 'wx' });
        return { reference: await fs.realpath(reference), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }),
    };
    const setDemand = jest.fn().mockResolvedValue(undefined), reconnectSource = jest.fn().mockResolvedValue(undefined), stopSource = jest.fn().mockResolvedValue(undefined);
    const releaseOwnership = jest.fn().mockResolvedValue(undefined);
    const client = {
      getCachedIdentity: jest.fn(() => ({ ...scope, sharedTier: 'u001' })),
      getRemoteOperationState: jest.fn<ReturnType<BlinkApi['getRemoteOperationState']>, []>()
        .mockReturnValue({ storage: [], persistenceFailed: false }),
      registerMotionNotificationKey: jest.fn().mockResolvedValue(undefined),
      createNativeStorageTransport: jest.fn((options: { directory: string }) => { directory = options.directory; return transport; }),
      withNativeStorageAdmission: jest.fn(async <T>(_id: string, work: () => Promise<T>) => {
        insideProvider = true; try { return await work(); } finally { insideProvider = false; }
      }),
      setNativeStorageOwner: jest.fn(),
      configureRemoteOperationOwnership: jest.fn((options: { saveState: (state: BlinkRemoteOperationOwnership) => Promise<void> }) => {
        remoteSave = options.saveState; return releaseOwnership;
      }),
      retryRemoteOperationPersistence: jest.fn().mockResolvedValue(undefined),
      reconcileKnownStateCommand: jest.fn().mockResolvedValue({ confirmed: true }),
      reconcileKnownLiveViews: jest.fn().mockResolvedValue([]),
      listCloudRecordings: jest.fn<ReturnType<BlinkApi['listCloudRecordings']>, Parameters<BlinkApi['listCloudRecordings']>>()
        .mockResolvedValue({ clips: [], incomplete: false }),
      downloadCloudRecording: jest.fn<ReturnType<BlinkApi['downloadCloudRecording']>, Parameters<BlinkApi['downloadCloudRecording']>>()
        .mockImplementation(async (_device, clip, directory) => {
          const bytes = Buffer.from('cloud ' + clip.mediaId), reference = path.join(directory, 'native-' + randomUUID() + '.mp4');
          await fs.writeFile(reference, bytes, { mode: 0o600, flag: 'wx' });
          return { reference, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
        }),
      setDeviceEarlyNotification: jest.fn(),
    };
    const devices: NativeRecordingRuntimeOptions['devices'] = [{ binding: { accountId: 10, networkId: 20, providerId: 40, target: 'camera', cameraId: 'camera:40', mediaDeviceType: overrides.mediaDeviceType, nativeName: overrides.nativeName ?? 'Entry native name' },
        ...(overrides.nativeStorage === false ? {} : { nativeStorage: { moduleId: '20:30', syncModuleId: 30 } }),
        settings: { exposeMotionDetected: overrides.exposure ?? true, homeKitSecureVideo: overrides.hsv ?? true },
        motion: publicMotion, recording: () => delegate }, ...(cornerDelegate ? [{
        binding: { accountId: 10, networkId: 20, providerId: 41, target: 'camera', cameraId: 'camera:41', mediaDeviceType: overrides.mediaDeviceType, nativeName: overrides.cornerNativeName ?? 'Corner native name' },
        nativeStorage: { moduleId: '20:30', syncModuleId: 30 }, settings: { exposeMotionDetected: true, homeKitSecureVideo: true },
        motion: jest.fn(), recording: () => cornerDelegate,
      }] : [])];
    const config = resolveNativeRecordingConfig(overrides.config);
    // Immediate synthetic scenarios exercise the runtime independently of the production delay resolver.
    if (overrides.config?.initialDelaySeconds === 0 && !overrides.automaticDelay) config.initialDelayMs = 0;
    const options: NativeRecordingRuntimeOptions = { client: client as unknown as BlinkApi, scope, storagePath: overrides.storagePath ?? root,
      config, firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: (event, context) => { events.push(event); reports.push({ event, context }); overrides.report?.(event, context); },
      devices, matchingDevices: overrides.matchingDevices ?? devices.flatMap(device => device.nativeStorage ? [{ ...device.binding, ...device.nativeStorage }] : []),
      eventSourceFactory: input => { source = input; return overrides.eventSourceFactory?.(input) ?? { setDemand, reconnect: reconnectSource, stop: stopSource }; },
    };
    runtime = await NativeRecordingRuntime.create(options); runtimes.push(runtime);
    if (overrides.start !== false) await runtime.start();
    const notification = (id = 'motion-1', values: Record<string, string> = {}): FcmNotification => {
      const receivedAt = Date.now();
      return {
        persistentMessageId: id, scope, receivedAt, activatedAt: receivedAt,
        data: { category: 'motion', event_type: 'cam2sm_motion', camera: '40', target: 'camera', network: '20',
          created_at: new Date(receivedAt).toISOString(), ...values },
      };
    };
    const push = (message = notification()) => source.onNotification(message, new globalThis.AbortController().signal);
    const rebind = async (next: Partial<NativeRecordingRuntimeOptions> = {}) => {
      runtime = await NativeRecordingRuntime.create({ ...options, ...next }); runtimes.push(runtime);
      await runtime.start(); return runtime;
    };
    return { runtimeOptions: options, reports, runtime, delegate, prepare, transport, client, source, setDemand, reconnectSource, stopSource, events, publicMotion, readyMotion,
      media, notification, push, state, remoteSave, cornerReady, releaseOwnership, rebind, devices };
  }

  it('collects a camera backlog, serializes that camera, and overlaps HomeKit feeds across cameras', async () => {
    const f = await setup({ secondCamera: true, config: { initialDelaySeconds: 0, matchToleranceSeconds: 0 } });
    const corner = f.devices[1].recording()!;
    const oldest = f.media[0];
    const row = (id: number, capturedAt: number, name = oldest.device_name) => ({
      ...oldest, id, device_name: name, created_at: new Date(capturedAt).toISOString(),
      media: oldest.media.replace('/request/101/', '/request/' + id + '/'),
    });
    const clipAck = async (stream: ReturnType<NativeRecordingDelegate['handleRecordingStreamRequest']>,
      delegate: NativeRecordingDelegate, streamId: number, clipId: number) => {
      const clip = await stream.next();
      expect(clip.value).toEqual({ data: Buffer.from('downloaded ' + row(clipId, 0).media), isLast: true });
      expect((await stream.next()).done).toBe(true);
      delegate.acknowledgeStream(streamId);
    };
    f.prepare.mockImplementation(async (input, selected, audioActive) => ({ ...prepared(selected, audioActive),
      fragments: [{ data: await fs.readFile(input.filePath), startMs: 0, durationMs: 1000 }] }));
    await jest.advanceTimersByTimeAsync(4_000);
    const firstWake = Date.now();
    f.media.unshift(row(102, firstWake), row(106, firstWake - 5_000), row(107, firstWake, 'Corner native name'));
    await f.push(f.notification('entry-wake'));
    await f.push(f.notification('corner-wake', { camera: '41' }));
    await jest.advanceTimersByTimeAsync(100);
    await until(async () => {
      const state = await f.state();
      return state.downloads.length === 3 && f.delegate.snapshot().state === 'ready' && corner.snapshot().state === 'ready';
    });
    expect(f.transport.getJson.mock.calls.filter(([route]) => route.base === 'api')).toHaveLength(1);
    expect(f.transport.downloadMedia.mock.calls.map(([url]) => url)).not.toContain(row(106, 0).media);
    const entryFirst = f.delegate.handleRecordingStreamRequest(11);
    const cornerFirst = corner.handleRecordingStreamRequest(21);
    expect((await entryFirst.next()).done).toBe(false);
    expect((await cornerFirst.next()).done).toBe(false);
    expect([f.delegate.snapshot().state, corner.snapshot().state]).toEqual(['streaming', 'streaming']);

    await jest.advanceTimersByTimeAsync(60_001);
    f.media.push(row(103, Date.now()));
    await f.push(f.notification('entry-wakes-again'));
    await jest.advanceTimersByTimeAsync(1);
    await until(async () => (await f.state()).downloads.length === 4);
    expect(f.delegate.snapshot().state).toBe('streaming');
    expect((await f.state()).deliveryReceipts).toBeUndefined();
    await expect(f.delegate.handleRecordingStreamRequest(12).next()).rejects.toBeInstanceOf(HDSProtocolError);

    await clipAck(entryFirst, f.delegate, 11, 101);
    await until(() => f.delegate.snapshot().state === 'ready');
    const entrySecond = f.delegate.handleRecordingStreamRequest(12);
    expect((await entrySecond.next()).done).toBe(false);
    expect(corner.snapshot().state).toBe('streaming');
    await clipAck(entrySecond, f.delegate, 12, 102);
    await until(() => f.delegate.snapshot().state === 'ready');
    const entryThird = f.delegate.handleRecordingStreamRequest(13);
    expect((await entryThird.next()).done).toBe(false);
    await clipAck(entryThird, f.delegate, 13, 103);
    await cornerFirst.return(undefined);
    await until(async () => (await f.state()).downloads.length === 0);
    expect((await f.state()).deliveryReceipts?.map(receipt => receipt.status).sort()).toEqual([
      'acknowledged', 'acknowledged', 'acknowledged', 'uncertain',
    ]);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(4);
  });

  it('retires unrequested media once and immediately offers the next clip without polling', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxRetries: 10 } });
    f.media.push({ ...f.media[0], id: 102, media: f.media[0].media.replace('/request/101/', '/request/102/') });
    await f.push(); await jest.advanceTimersByTimeAsync(1);
    await until(async () => (await f.state()).downloads.length === 2 && f.delegate.snapshot().state === 'ready');
    const [asset] = (await f.state()).downloads;
    await jest.advanceTimersByTimeAsync(30_000);
    await until(() => f.prepare.mock.calls.length === 2 && f.delegate.snapshot().state === 'ready');
    await expect(fs.stat(asset.reference)).rejects.toMatchObject({ code: 'ENOENT' });
    await acknowledgeClip(f.delegate);
    await until(async () => (await f.state()).downloads.length === 0);
    expect(f.events).not.toContain('delivery-retry-queued');
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2);
    expect((await f.state()).deliveryReceipts?.map(row => row.status)).toEqual(['not-sent', 'acknowledged']);
  });

  it('preserves a terminal disposition through a failed cleanup write and advances the camera after retry', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, matchToleranceSeconds: 0 } });
    const release = deferred<void>();
    f.prepare.mockImplementationOnce(async () => {
      await release.promise;
      throw new Error('Terminal preparation failure');
    });
    f.media.push({ ...f.media[0], id: 102, media: f.media[0].media.replace('/request/101/', '/request/102/') });
    const rename = fs.rename.bind(fs);
    const failedJournal = jest.spyOn(fs, 'rename');
    let head: NativeRecordingRuntimeState['downloads'][number], tail: typeof head;
    try {
      await f.push(); await jest.advanceTimersByTimeAsync(1);
      await until(async () => {
        const state = await f.state();
        return state.downloads.length === 2 && !state.core?.operation;
      });
      [head, tail] = (await f.state()).downloads;
      failedJournal.mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
        if (String(args[1]).endsWith('/state.json')) throw new Error('Delivery cleanup journal disk failure');
        return rename(...args);
      });
      release.resolve();
      await until(() => f.events.includes('local-delivery-faulted'));
      await expect(fs.stat(head.reference)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await f.state()).downloads).toEqual([head, tail]);
    } finally { release.resolve(); failedJournal.mockRestore(); }
    await f.runtime.retryConnection();
    await until(() => f.delegate.snapshot().state === 'ready');
    expect(f.prepare.mock.calls.map(([source]) => source.filePath)).toEqual([head.reference, tail.reference]);
    expect((await f.state()).downloads).toEqual([tail]);
    expect((await f.state()).deliveryReceipts).toEqual([expect.objectContaining({ status: 'not-sent' })]);
  });

  it('scans a camera once for due alerts and collects all distinct IDs inside both inclusive bounds', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, clipLookbackSeconds: 60, maxJobAgeSeconds: 15,
      matchToleranceSeconds: 0, maxRetries: 0 } });
    await jest.advanceTimersByTimeAsync(65_000);
    const now = Date.now();
    const row = (id: number, offset: number) => ({ ...f.media[0], id, created_at: new Date(now + offset).toISOString(),
      media: f.media[0].media.replace('/request/101/', '/request/' + id + '/') });
    f.media.push(row(108, 1), row(107, 0), row(106, -60_001), row(102, -60_000), row(102, -60_000), row(105, 0));
    await f.push(f.notification('first'));
    await f.push(f.notification('second'));
    await until(() => f.events.includes('job-retrieved') && f.delegate.snapshot().state === 'ready');
    expect(f.events).toContain('job-coalesced');
    expect((await f.state()).consumed.map(value => JSON.parse(value)[3])).toEqual([102, 105, 107]);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(4);
    expect(f.transport.getJson).toHaveBeenCalledTimes(5);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(3);
    expect(f.events).not.toContain('delivery-expired');
    expect((await f.state()).core?.queue).toEqual([]);
  });

  it('delivers the available USB page once and reports an unsupported continuation', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxRetries: 0 } });
    const list = f.transport.getJson.getMockImplementation()!;
    f.transport.getJson.mockImplementation(async (route, options) => route.base === 'api'
      ? { manifest_id: 91, media: f.media, pagination_key: 'private-cursor' } : list(route, options));
    await f.push();
    await until(() => f.delegate.snapshot().state === 'ready');
    expect(f.events).toContain('catalog-incomplete');
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.reports)).not.toContain('private-cursor');
  });

  it('lets clips mature with a legacy zero delay and coalesces close alerts into one lookup', async () => {
    const f = await setup({ automaticDelay: true, config: { initialDelaySeconds: 0, retryIntervalSeconds: 3, maxRetries: 0 } });
    await f.push(f.notification('first'));
    await jest.advanceTimersByTimeAsync(1_000);
    await f.push(f.notification('second'));
    await jest.advanceTimersByTimeAsync(59_000);
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_000);
    await until(() => f.events.includes('job-coalesced') && f.events.includes('offered'));
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(1);
    expect(f.publicMotion).toHaveBeenCalledTimes(2);
  });

  it('checks once for a delayed video after the newest coalesced alert without postponing the first scan', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, catalogRefreshSeconds: 0, retryIntervalSeconds: 2 } });
    const first = f.notification('old');
    await jest.advanceTimersByTimeAsync(1_000);
    await f.push(first);
    const latest = f.notification('new');
    await f.push(latest);
    await until(async () => f.events.includes('job-coalesced') && f.events.includes('acquisition-missing') && !(await f.state()).core?.operation);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect((await f.state()).core?.queue[0].deadline).toBe(latest.receivedAt + 900_000);
    f.media.push({ ...f.media[0], id: 102, created_at: new Date(Date.now()).toISOString(),
      media: f.media[0].media.replace('/request/101/', '/request/102/') });
    await jest.advanceTimersByTimeAsync(2_000);
    await until(() => f.events.includes('job-retrieved'));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2);
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(2);
  });

  it.each(['cam2sm_motion', 'cloud_motion'])('checks for a delayed %s clip after rejecting a newer candidate', async event_type => {
    const f = await setup({ mediaDeviceType: 'catalina', config: {
      initialDelaySeconds: 0, catalogRefreshSeconds: 0, retryIntervalSeconds: 2, maxRetries: 1 } });
    await jest.advanceTimersByTimeAsync(1_000);
    const at = Date.now();
    const row = (id: number, time: number) => ({ ...f.media[0], id, created_at: new Date(time).toISOString(),
      media: f.media[0].media.replace('/request/101/', '/request/' + id + '/') });
    if (event_type === 'cam2sm_motion') {
      const rejected = row(102, at);
      f.media.push(rejected);
      f.transport.validateMediaUrl.mockImplementation(location => {
        if (location === rejected.media) throw new BlinkOperationNotStartedError('invalid-native-route');
        return location;
      });
    } else {
      const older = { cameraId: 'camera:40', recordedAt: at - 1_000, location: '/older', mediaId: '101' };
      f.client.listCloudRecordings
        .mockResolvedValueOnce({ clips: [older, { ...older, recordedAt: at, location: '/rejected', mediaId: '102' }], incomplete: false })
        .mockResolvedValueOnce({ clips: [{ ...older, recordedAt: at, location: '/delayed', mediaId: '103' }], incomplete: false });
      const download = f.client.downloadCloudRecording.getMockImplementation()!;
      f.client.downloadCloudRecording.mockImplementation((device, clip, directory, options) => clip.mediaId === '102'
        ? Promise.reject(new BlinkHttpError('clip unavailable', 404, '', '/rejected', 'GET'))
        : download(device, clip, directory, options));
    }

    await f.push(f.notification('motion', { event_type }));
    await until(async () => f.events.includes('acquisition-missing') && !(await f.state()).core?.operation);
    expect((await f.state()).consumed).toHaveLength(1);
    f.media.splice(1, 1, row(103, at));
    await jest.advanceTimersByTimeAsync(2_000);
    await until(() => f.events.includes('job-retrieved'));

    expect((await f.state()).consumed.map(identity => {
      const parts = JSON.parse(identity);
      return event_type === 'cam2sm_motion' ? parts[3] : Number(parts[5]);
    })).toEqual([101, 103]);
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(2);
  });

  it('offers backlog immediately and finds a late older clip on just one follow-up', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, retryIntervalSeconds: 3, catalogRefreshSeconds: 0 } });
    await jest.advanceTimersByTimeAsync(70_000);
    const at = Date.now();
    f.media[0].created_at = new Date(at - 10_000).toISOString();
    await f.push();
    await until(async () => f.delegate.snapshot().state === 'ready' && !(await f.state()).core?.operation);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    f.media.push({ ...f.media[0], id: 102, created_at: new Date(at - 20_000).toISOString(),
      media: f.media[0].media.replace('/request/101/', '/request/102/') });
    await jest.advanceTimersByTimeAsync(3_000);
    await until(() => f.events.includes('job-retrieved'));
    await jest.advanceTimersByTimeAsync(10_000);
    expect((await f.state()).consumed.map(value => JSON.parse(value)[3])).toEqual([101, 102]);
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(2);
    expect(f.publicMotion).toHaveBeenCalledTimes(1);
  });

  it.each([0, 10])('ends empty listings cleanly with at most one follow-up (budget %i)', async maxRetries => {
    const f = await setup({ config: { initialDelaySeconds: 0, catalogRefreshSeconds: 0, maxRetries } });
    f.media.length = 0;
    await f.push();
    await until(async () => f.events.includes('catalog-ready') && !(await f.state()).core?.operation);
    await jest.advanceTimersByTimeAsync(5_000);
    await until(() => f.events.includes('job-empty'));
    await jest.advanceTimersByTimeAsync(90_000);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(maxRetries ? 2 : 1);
    expect(f.events).not.toContain('job-exhausted');
  });

  it.each(['cam2sm_motion', 'cloud_motion'])('pins the first eligible window when a slower %s read overlaps another scan', async event_type => {
    const f = await setup({ secondCamera: true, mediaDeviceType: 'catalina', config: {
      initialDelaySeconds: 10, clipLookbackSeconds: 10, catalogRefreshSeconds: 0, maxRetries: 0 } });
    const recordedAt = Date.now();
    const first = f.notification('first', { event_type }), corner = f.notification('corner', { event_type, camera: '41' });
    const gate = deferred<void>();
    const list = f.transport.getJson.getMockImplementation()!;
    f.media[0].device_name = 'Corner native name';
    f.transport.getJson.mockImplementation(async (route, options) => {
      if (route.base === 'api') await gate.promise;
      return list(route, options);
    });
    f.client.listCloudRecordings.mockImplementation(async () => {
      await gate.promise;
      return { clips: [{ cameraId: 'camera:41', recordedAt, location: '/clip', mediaId: '101' }], incomplete: false };
    });
    await jest.advanceTimersByTimeAsync(5_000);
    await f.push(f.notification('later-due', { event_type }));
    await f.push(first);
    await f.push(corner);
    await jest.advanceTimersByTimeAsync(5_000);
    await until(() => f.client.listCloudRecordings.mock.calls.length > 0 || f.transport.getJson.mock.calls.length > 1);
    await jest.advanceTimersByTimeAsync(6_000);
    gate.resolve();
    await until(async () => !(await f.state()).core?.queue.length);
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(2);
    expect(f.transport.downloadMedia.mock.calls.length + f.client.downloadCloudRecording.mock.calls.length).toBe(1);
    expect((await f.state()).downloads[0]?.cameraId).toBe('camera:41');
  });

  it('keeps a new alert for the second camera separate from a shared listing already in flight', async () => {
    const f = await setup({ secondCamera: true, config: { initialDelaySeconds: 0, maxRetries: 0, catalogRefreshSeconds: 0 } });
    const list = f.transport.getJson.getMockImplementation()!;
    let listings = 0;
    f.transport.getJson.mockImplementation(async (route, options) => {
      if (route.base === 'api' && ++listings === 1) {
        const first = { manifest_id: 91, media: [...f.media], page_size: 1000, pagination_key: null };
        await f.push(f.notification('corner-new', { camera: '41' }));
        f.media.push({ ...f.media[0], id: 102, device_name: 'Corner native name',
          media: f.media[0].media.replace('/request/101/', '/request/102/') });
        return first;
      }
      return list(route, options);
    });
    await f.push(f.notification('entry-first'));
    await f.push(f.notification('corner-first', { camera: '41' }));
    await until(async () => f.events.includes('job-empty') && !(await f.state()).core?.queue.length);
    expect(listings).toBe(2);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2);
  });

  it('keeps a same-tick alert arriving during a listing eligible for a later fresh scan', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxRetries: 0, catalogRefreshSeconds: 0 } });
    const list = f.transport.getJson.getMockImplementation()!;
    let during = true;
    f.transport.getJson.mockImplementation(async (route, options) => {
      if (route.base === 'api' && during) {
        during = false;
        await f.push(f.notification('newer'));
      }
      return list(route, options);
    });
    await f.push();
    await until(() => f.events.includes('job-empty'));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(2);
  });

  it('waits for the configured delay and collects the oldest clip first in a single catalog', async () => {
    const f = await setup();
    await jest.advanceTimersByTimeAsync(10_000);
    const occurredAt = Date.now();
    f.media.unshift({ ...f.media[0], id: 102, created_at: new Date(occurredAt).toISOString(),
      media: f.media[0].media.replace('/request/101/', '/request/102/') });
    await f.push();
    await jest.advanceTimersByTimeAsync(0);
    await until(async () => (await f.state()).core?.queue[0]?.eligibleAt === occurredAt + 60_000);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
    expect(f.readyMotion).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60_001);
    await until(() => f.delegate.snapshot().state === 'ready');
    await jest.advanceTimersByTimeAsync(1);
    await until(async () => (await f.state()).consumed.length === 2);
    expect((await f.state()).consumed.map(value => JSON.parse(value)[3])).toEqual([101, 102]);
    expect(f.transport.getJson.mock.calls.filter(([route]) => route.base === 'api')).toHaveLength(1);
  });

  it.each(['route', 'download'] as const)('keeps a wake pending after an older clip fails at %s', async stage => {
    const f = await setup({ config: { initialDelaySeconds: 0 } });
    const older = f.media[0];
    if (stage === 'route') {
      f.transport.validateMediaUrl.mockImplementation(location => {
        if (location === older.media) throw new BlinkOperationNotStartedError('invalid-native-route');
        return location;
      });
    } else {
      const download = f.transport.downloadMedia.getMockImplementation()!;
      f.transport.downloadMedia.mockImplementation((location, options) => {
        if (location === older.media) return Promise.reject(new OperationTimeoutError());
        return download(location, options);
      });
    }
    await jest.advanceTimersByTimeAsync(3_000);
    const wakeAt = Date.now();
    await f.push(f.notification('waiting-for-new-clip'));
    await jest.advanceTimersByTimeAsync(1);
    await until(async () => f.events.includes('download-invalid-media') && !(await f.state()).core?.operation);
    expect((await f.state()).core?.queue).toHaveLength(1);
    expect(f.readyMotion).not.toHaveBeenCalled();

    f.media.push({ ...older, id: 102, created_at: new Date(wakeAt).toISOString(),
      media: older.media.replace('/request/101/', '/request/102/') });
    await jest.advanceTimersByTimeAsync(60_001);
    await until(() => f.events.filter(event => event === 'download-invalid-media').length === 2);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => f.delegate.snapshot().state === 'ready');
    expect((await f.state()).consumed.map(value => JSON.parse(value)[3])).toEqual([102]);
  });

  it('retries a known unsent preparation timeout without downloading the clip again', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0 } });
    f.prepare.mockRejectedValueOnce(new NativeRecordingPreparationError({ phase: 'admission', deadlineExceeded: true }));
    await f.push(); await jest.advanceTimersByTimeAsync(1);
    await until(() => f.events.includes('delivery-retry-queued'));
    expect(f.readyMotion).not.toHaveBeenCalled();
    expect((await f.state()).downloads).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(6_000);
    await until(() => f.delegate.snapshot().state === 'ready');
    await acknowledgeClip(f.delegate);
    await until(async () => (await f.state()).downloads.length === 0);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect((await f.state()).deliveryReceipts).toEqual([expect.objectContaining({ status: 'acknowledged' })]);
  });

  it('finds the new clip after an older conflicting identity was the only catalog entry', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0 } });
    const older = f.media[0];
    f.media.push({ ...older, media: older.media + '?conflicting-row=1' });
    await jest.advanceTimersByTimeAsync(3_000);
    const wakeAt = Date.now();
    await f.push(f.notification('waiting-after-catalog-conflict'));
    await jest.advanceTimersByTimeAsync(1);
    await until(async () => f.events.includes('catalog-no-eligible-clip') && !(await f.state()).core?.operation);
    expect((await f.state()).core?.queue).toHaveLength(1);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();

    f.media.push({ ...older, id: 102, created_at: new Date(wakeAt).toISOString(),
      media: older.media.replace('/request/101/', '/request/102/') });
    await jest.advanceTimersByTimeAsync(60_001);
    await until(() => f.delegate.snapshot().state === 'ready');
    expect(f.transport.downloadMedia.mock.calls.map(([url]) => url)).toEqual([f.media[2].media]);
  });

  it('defers new acquisition at the recent identity limit instead of allowing a delivered clip to replay', async () => {
    const config = { initialDelaySeconds: 0, maxJobAgeSeconds: 10 };
    const owner = await setup({ config });
    await owner.runtime.stop();
    const saved = await owner.state(), now = Date.now();
    saved.consumed = Array.from({ length: 2_048 }, (_, index) =>
      JSON.stringify([10, 20, 30, index + 1_000, 'Entry native name', index === 0 ? now - 9_001 : now]));
    const [expired, stillRecent] = saved.consumed;
    await writeOwnerOnlyJsonFile(path.join(owner.runtime.directory, 'state.json'), saved);
    const f = await setup({ config });
    await f.push();
    const writes = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile');
    try {
      await jest.advanceTimersByTimeAsync(999);
      expect(writes).not.toHaveBeenCalledWith(path.join(f.runtime.directory, 'state.json'),
        expect.objectContaining({ core: expect.objectContaining({ operation: expect.anything() }) }));
    } finally { writes.mockRestore(); }

    await jest.advanceTimersByTimeAsync(2);
    await until(() => f.delegate.snapshot().state === 'ready');
    const identities = (await f.state()).consumed;
    expect(identities).toHaveLength(2_048);
    expect(identities).not.toContain(expired);
    expect(identities).toContain(stillRecent);
  });

  it('skips a consumed USB clip at a pinned cutoff even after its identity is evicted', async () => {
    const config = { initialDelaySeconds: 0, maxJobAgeSeconds: 10, maxRetries: 0 };
    const owner = await setup({ secondCamera: true, config });
    await owner.runtime.stop();
    const saved = await owner.state(), boundary = Date.now();
    const consumedCorner = JSON.stringify([10, 20, 30, 102, 'Corner native name', boundary]);
    saved.consumed = [consumedCorner, ...Array.from({ length: 2_047 }, (_, index) =>
      JSON.stringify([10, 20, 30, index + 1_000, 'Entry native name', index === 0 ? boundary - 1 : boundary + 10_000]))];
    await writeOwnerOnlyJsonFile(path.join(owner.runtime.directory, 'state.json'), saved);
    const f = await setup({ secondCamera: true, config });
    const gate = deferred<void>();
    const download = f.transport.downloadMedia.getMockImplementation()!;
    f.transport.downloadMedia.mockImplementationOnce(async (location, options) => {
      await gate.promise;
      return download(location, options);
    });
    await jest.advanceTimersByTimeAsync(10_000);
    f.media[0].created_at = new Date(Date.now()).toISOString();
    f.media.push({ ...f.media[0], id: 102, device_name: 'Corner native name', created_at: new Date(boundary).toISOString(),
      media: f.media[0].media.replace('/request/101/', '/request/102/') });
    try {
      await f.push(f.notification('entry'));
      await f.push(f.notification('corner', { camera: '41' }));
      await until(() => f.transport.downloadMedia.mock.calls.length === 1);
      await jest.advanceTimersByTimeAsync(1_000);
    } finally { gate.resolve(); }
    await until(async () => !(await f.state()).core?.queue.length);

    expect((await f.state()).consumed).not.toContain(consumedCorner);
    expect(f.transport.downloadMedia.mock.calls.map(([location]) => location)).toEqual([f.media[0].media]);
    expect(f.events.filter(event => event === 'catalog-requested')).toHaveLength(1);
  });

  it('restores an exhausted real receiver on explicit retry without rebinding or losing durable ownership and acknowledgments', async () => {
    class Worker implements FcmWorkerHandle {
      private message?: (value: unknown) => void;
      readonly send = jest.fn<void, [WorkerCommand]>();
      readonly stop = jest.fn(async () => undefined);
      onMessage(listener: (value: unknown) => void) { this.message = listener; }
      onExit(_listener: () => void) { /* The controlled worker exits only through stop(). */ }
      emit(value: unknown) { this.message?.(value); }
    }
    const key = createECDH('prime256v1'); key.setPrivateKey(Buffer.alloc(32, 1));
    const credentials: Credentials = {
      gcm: { androidId: '12345', securityToken: '67890', appId: 'owned-instance', token: 'owned-gcm-token' },
      fcm: { token: 'owned-fcm-token', installation: { token: 'installation-auth', refreshToken: 'installation-refresh', fid: 'owned-fid',
        createdAt: 1, expiresIn: 604800000 } },
      keys: { privateKey: key.getPrivateKey('base64'), publicKey: key.getPublicKey('base64'), authSecret: Buffer.alloc(16, 2).toString('base64') },
      config: { projectId: BLINK_FIREBASE_CLIENT.projectId, bundleId: FCM_BUNDLE_ID, vapidKey: '' },
    };
    const workers: Worker[] = []; let receiver!: FcmEventSource;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('Unexpected external request'));
    try {
      const f = await setup({ hsv: false, eventSourceFactory: options => {
        receiver = new FcmEventSource({ ...options, maxFailures: 2, retryBaseMs: 100, random: () => 0.5,
          spawnWorker: () => { const worker = new Worker(); workers.push(worker); return worker; } });
        return receiver;
      } });
      const activate = async (worker: Worker) => {
        worker.emit({ type: 'credentials', credentials });
        await until(() => worker.send.mock.calls.some(([message]) => message.type === 'credentials-accepted'));
        worker.emit({ type: 'ready' }); await until(() => receiver.getStatus().connected);
      };
      const enabledAt = Date.now();
      const notify = (worker: Worker, id: string, createdAt = Date.now()) => worker.emit({ type: 'notification', persistentId: id,
        receivedAt: Date.now(), data: f.notification(id, { created_at: new Date(createdAt).toISOString() }).data });
      await activate(workers[0]); notify(workers[0], 'before-outage');
      await until(() => workers[0].send.mock.calls.some(([message]) => message.type === 'ack'));
      expect(f.publicMotion).toHaveBeenCalledTimes(1);
      const ownership: BlinkRemoteOperationOwnership = { stateCommand: { reservationId: 'unknown-arm', accountId: 10, networkId: 20,
        kind: 'arm', phase: 'unresolved', statusReads: 0 } };
      await f.remoteSave(ownership);
      workers[0].emit({ type: 'failure', reason: 'transport-error', retryable: true });
      await until(() => workers[0].stop.mock.calls.length === 1);
      await jest.advanceTimersByTimeAsync(100); expect(workers).toHaveLength(2);
      workers[1].emit({ type: 'failure', reason: 'transport-error', retryable: true });
      await until(() => receiver.getStatus().faulted);
      await jest.advanceTimersByTimeAsync(3_600_000);
      await f.runtime.start(); await f.runtime.start();
      expect(workers).toHaveLength(2); expect(receiver.getStatus().faulted).toBe(true);
      expect(f.events).toContain('push-faulted:transport-error');

      await f.runtime.retryConnection(); expect(workers).toHaveLength(3);
      expect(workers[2].send).toHaveBeenCalledWith({ type: 'start', firebase: BLINK_FIREBASE_CLIENT, credentials, persistentIds: ['before-outage'] });
      await activate(workers[2]);
      notify(workers[2], 'before-outage'); notify(workers[2], 'during-outage', enabledAt + 1);
      await until(() => workers[2].send.mock.calls.filter(([message]) => message.type === 'ack').length === 2);
      expect(f.publicMotion).toHaveBeenCalledTimes(1); // An unseen notification from the outage cannot replay public motion.
      expect(receiver.snapshot().persistentIds).toEqual(['before-outage', 'during-outage']);
      expect(f.client.registerMotionNotificationKey).toHaveBeenCalledTimes(1);
      expect((await f.state()).remoteOperations).toEqual(ownership);
      expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.transport.getJson).not.toHaveBeenCalled();
      expect(f.transport.downloadMedia).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled();
      // A deliberate retry of a healthy connection also retains this enabled period.
      await f.runtime.retryConnection(); expect(workers).toHaveLength(4);
      expect(workers[2].stop).toHaveBeenCalledTimes(1);
      expect(workers[3].send).toHaveBeenCalledWith(expect.objectContaining({ type: 'start', credentials,
        persistentIds: ['before-outage', 'during-outage'] }));
    } finally { globalThis.fetch = originalFetch; }
  });

  it('keeps no-demand recovery quiet and rejects reconnect after permanent shutdown', async () => {
    const f = await setup({ exposure: false, hsv: false });
    await f.runtime.start(); await f.runtime.retryConnection();
    expect(f.setDemand).toHaveBeenCalledTimes(1); expect(f.reconnectSource).not.toHaveBeenCalled();
    expect(f.client.setDeviceEarlyNotification).not.toHaveBeenCalled();
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
    await f.runtime.stop();
    await expect(f.runtime.retryConnection()).rejects.toThrow('Native runtime stopped');
    expect(f.reconnectSource).not.toHaveBeenCalled();
  });

  it.each([true, false])('recovers an active ordinary command only on explicit retry with a known ID (%s)', async acknowledged => {
    const originalFetch = globalThis.fetch;
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'active-ordinary-recovery', tier: scope.tier });
    const auth = (api as unknown as { auth: BlinkAuth }).auth;
    auth.setAccountMetadata(scope);
    jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer fixture-auth' });
    const demand = jest.fn().mockResolvedValue(undefined), reconnect = jest.fn().mockResolvedValue(undefined);
    try {
      globalThis.fetch = jest.fn().mockImplementation(async (_url, request) => {
        if (request.method === 'POST' && acknowledged) return new Response(JSON.stringify({ id: 707 }));
        throw new OperationTimeoutError();
      });
      const runtime = await NativeRecordingRuntime.create({ client: api, scope, devices: [], matchingDevices: [], storagePath: root,
        config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: jest.fn(),
        eventSourceFactory: () => ({ setDemand: demand, reconnect, stop: jest.fn().mockResolvedValue(undefined) }) });
      runtimes.push(runtime); await runtime.start(); await runtime.start();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      await expect(api.armNetwork(20)).rejects.toBeDefined();
      const owner = api.getRemoteOperationState().stateCommand!;
      expect(owner).toMatchObject({ kind: 'arm', phase: 'unresolved', statusReads: acknowledged ? 1 : 0 });
      expect(owner.commandId).toBe(acknowledged ? 707 : undefined);
      jest.mocked(globalThis.fetch).mockClear().mockResolvedValue(new Response(JSON.stringify({ complete: true, status: 0 })));
      await runtime.start(); expect(globalThis.fetch).not.toHaveBeenCalled();
      await runtime.retryConnection();
      if (acknowledged) {
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.fetch).toHaveBeenCalledWith('https://rest-u000.immedia-semi.com/accounts/10/networks/20/commands/707',
          expect.objectContaining({ method: 'GET' }));
        expect(api.getRemoteOperationState().stateCommand).toBeUndefined();
      } else {
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(api.getRemoteOperationState().stateCommand).toEqual(owner);
      }
      jest.mocked(globalThis.fetch).mockClear();
      await runtime.start(); await runtime.retryConnection();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(demand).toHaveBeenCalledTimes(1); expect(reconnect).not.toHaveBeenCalled();
    } finally { globalThis.fetch = originalFetch; }
  });

  it.each([true, false])('recovers an unresolved native acquisition only with acknowledged terminal proof (%s)', async acknowledged => {
    const f = await setup({ config: { initialDelaySeconds: 0 } });
    if (acknowledged) f.transport.getJson.mockRejectedValueOnce(new OperationTimeoutError());
    else f.transport.postEmpty.mockRejectedValueOnce(new OperationTimeoutError());
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(async () => (await f.state()).core?.operation?.status === 'unresolved');
    await f.remoteSave((await f.state()).remoteOperations ?? {});
    const before = (await f.state()).nativeByModule['20:30'].state;
    expect(before.operation?.phase).toBe(acknowledged ? 'accepted' : 'intent');
    await f.runtime.start();
    expect(f.transport.getJson).toHaveBeenCalledTimes(acknowledged ? 1 : 0);
    await f.runtime.retryConnection();
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
    if (!acknowledged) {
      expect((await f.state()).nativeByModule['20:30'].state).toEqual(before);
      expect((await f.state()).core?.operation?.status).toBe('unresolved');
      expect(f.transport.getJson).not.toHaveBeenCalled();
      return;
    }
    expect(f.transport.getJson).toHaveBeenCalledTimes(2);
    expect(f.transport.getJson).toHaveBeenLastCalledWith({ base: 'root', path: 'accounts/10/networks/20/commands/100' },
      expect.objectContaining({ retry: false }));
    const recovered = await f.state();
    expect(recovered.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', commandId: 100,
      result: { status: 'failed', reason: 'discarded', remoteStatus: 0 } });
    expect(recovered.core?.operation).toBeUndefined(); expect(recovered.core?.queue).toEqual([]);
    await jest.advanceTimersByTimeAsync(60_000); f.media[0].created_at = new Date(Date.now()).toISOString();
    await f.push(f.notification('next-motion')); await jest.advanceTimersByTimeAsync(0);
    await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(3); expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.setDemand).toHaveBeenCalledTimes(1); expect(f.reconnectSource).toHaveBeenCalledTimes(1);
  });

  it('backs off repeated media interruptions while retaining the same prepared clip', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, retryIntervalSeconds: 1 } });
    f.transport.downloadMedia.mockRejectedValueOnce(new NativeStorageMediaDeferred(true))
      .mockRejectedValueOnce(new NativeStorageMediaDeferred(true));
    await f.push();
    await jest.advanceTimersByTimeAsync(0);
    await until(() => f.events.includes('download-paused-for-live-view'));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1999);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => f.events.includes('downloaded'));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(3);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  });

  it('leaves an in-flight native acquisition unchanged during explicit connection retry', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0 } }), response = deferred<unknown>();
    f.transport.getJson.mockImplementationOnce(() => response.promise);
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(() => f.transport.getJson.mock.calls.length === 1);
    const before = (await f.state()).core?.operation;
    expect(before?.status).toBe('active');
    await f.runtime.retryConnection();
    expect((await f.state()).core?.operation).toEqual(before);
    expect(f.transport.getJson).toHaveBeenCalledTimes(1); expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
    response.resolve({ complete: true, status: 0, commands: [{ id: 200 }] });
    await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2); expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.setDemand).toHaveBeenCalledTimes(1);
  });

  it('finishes connection retry when its selected native job expires during a held status read', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0 } }), terminal = deferred<unknown>();
    f.transport.getJson.mockRejectedValueOnce(new OperationTimeoutError());
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(async () => (await f.state()).core?.operation?.status === 'unresolved');
    await jest.advanceTimersByTimeAsync(119000);
    f.transport.getJson.mockImplementationOnce(() => terminal.promise);
    const retry = f.runtime.retryConnection();
    const completed = expect(retry).resolves.toBeUndefined();
    try {
      await until(() => f.transport.getJson.mock.calls.length === 2);
      await jest.advanceTimersByTimeAsync(1000);
      await until(async () => (await f.state()).core?.queue.length === 0);
      terminal.resolve({ complete: true, status: 0 }); await completed;
      expect((await f.state()).core?.operation).toBeUndefined();
      expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
      expect(f.reconnectSource).toHaveBeenCalledTimes(1);
    } finally { terminal.resolve({ complete: true, status: 0 }); }
  });

  it.each(['startup', 'retry'] as const)('drains held %s recovery before real SDK writer handoff without reopening its receiver', async phase => {
    const seed = await setup({ config: { initialDelaySeconds: 0 } });
    seed.transport.getJson.mockRejectedValueOnce(new OperationTimeoutError());
    await seed.push(); await jest.advanceTimersByTimeAsync(0);
    await until(async () => (await seed.state()).core?.operation?.status === 'unresolved');
    await seed.runtime.stop();
    const originalFetch = globalThis.fetch, terminal = deferred<Response>();
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'recovery-writer-handoff', tier: scope.tier });
    const auth = (api as unknown as { auth: BlinkAuth }).auth;
    auth.setAccountMetadata(scope);
    jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer fixture-auth' });
    const sources: { options: FcmEventSourceOptions; setDemand: jest.Mock; reconnect: jest.Mock; stop: jest.Mock }[] = [];
    const options: NativeRecordingRuntimeOptions = { client: api, scope, storagePath: root,
      config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: jest.fn(), matchingDevices: [],
      devices: [{ binding: { accountId: 10, networkId: 20, providerId: 40, target: 'camera', cameraId: 'camera:40', nativeName: 'Entry native name' },
        settings: { exposeMotionDetected: true, homeKitSecureVideo: false }, motion: jest.fn(), recording: () => undefined }],
      eventSourceFactory: input => {
        const source = { options: input, setDemand: jest.fn().mockResolvedValue(undefined),
          reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) };
        sources.push(source); return source;
      } };
    try {
      globalThis.fetch = jest.fn().mockImplementation(async (url, request) => {
        expect(url).toBe('https://rest-u000.immedia-semi.com/accounts/10/networks/20/commands/100');
        expect(request.method).toBe('GET');
        if (phase === 'retry' && jest.mocked(globalThis.fetch).mock.calls.length === 1) return new Response('{}', { status: 503 });
        return terminal.promise;
      });
      const runtime = await NativeRecordingRuntime.create(options); runtimes.push(runtime);
      if (phase === 'retry') await runtime.start();
      const recover = () => phase === 'startup' ? runtime.start() : runtime.retryConnection();
      const first = recover(), second = recover();
      await until(() => jest.mocked(globalThis.fetch).mock.calls.length === (phase === 'retry' ? 2 : 1));
      let stopped = false;
      const stopping = runtime.stop().then(() => { stopped = true; });
      await until(() => sources[0].stop.mock.calls.length === 1);
      expect(stopped).toBe(false);
      terminal.resolve(new Response(JSON.stringify({ complete: true, status: 0 })));
      await Promise.all([first, second, stopping]);
      expect(sources[0].reconnect).not.toHaveBeenCalled();
      expect(sources[0].setDemand).toHaveBeenCalledTimes(phase === 'retry' ? 1 : 0);
      const statePath = path.join(runtime.directory, 'state.json');
      const settled = JSON.parse(await fs.readFile(statePath, 'utf8')) as NativeRecordingRuntimeState;
      expect(settled.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', commandId: 100,
        result: { status: 'failed', reason: 'discarded', remoteStatus: 0 } });
      expect(settled.core?.operation).toBeUndefined(); expect(settled.core?.queue).toEqual([]);
      const replacement = await NativeRecordingRuntime.create(options); runtimes.push(replacement); await replacement.start();
      await sources[1].options.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['replacement-checkpoint'] });
      const checkpoint = await fs.readFile(statePath);
      await runtime.stop(); await realImmediate(); await jest.advanceTimersByTimeAsync(0);
      expect(await fs.readFile(statePath)).toEqual(checkpoint);
      expect(JSON.parse(checkpoint.toString()).push.persistentIds).toEqual(['replacement-checkpoint']);
      expect(globalThis.fetch).toHaveBeenCalledTimes(phase === 'retry' ? 2 : 1);
    } finally { terminal.resolve(new Response(JSON.stringify({ complete: true, status: 0 }))); globalThis.fetch = originalFetch; }
  });

  it.each([
    { accountId: 10, clientId: 11, tier: 'u000' },
    { accountId: 12, clientId: 11, tier: 'u000' },
    { accountId: 10, clientId: 12, tier: 'u000' },
    { accountId: 10, clientId: 11, tier: 'u001' },
  ])('replaces an idle stopped runtime using the same real API instance after scope becomes $accountId/$clientId/$tier', async nextScope => {
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'runtime-recovery', tier: 'u000' });
    const auth = (api as unknown as { auth: BlinkAuth }).auth;
    auth.setAccountMetadata(scope);
    const demand = jest.fn().mockResolvedValue(undefined), report = jest.fn();
    const options: NativeRecordingRuntimeOptions = { client: api, scope, devices: [], matchingDevices: [], storagePath: root,
      config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report,
      eventSourceFactory: () => ({ setDemand: demand, reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) }) };
    const first = await NativeRecordingRuntime.create(options); runtimes.push(first); await first.start(); await first.stop();
    auth.setAccountMetadata(nextScope);
    const replacement = await NativeRecordingRuntime.create({ ...options, scope: nextScope }); runtimes.push(replacement); await replacement.start();
    await expect(api.withNativeStorageAdmission('local-admission-proof', async () => 'admitted', {},
      { accountId: nextScope.accountId, networkId: 20, syncModuleId: 30 })).resolves.toBe('admitted');
    expect(demand).toHaveBeenNthCalledWith(1, { motionAccessory: false, hsv: false });
    expect(demand).toHaveBeenNthCalledWith(2, { motionAccessory: false, hsv: false });
    expect(api.getRemoteOperationState()).toMatchObject({ storage: [], persistenceFailed: false });
  });

  it.each([
    { acknowledged: true, commandId: 707, completeAtStartup: true },
    { acknowledged: true, commandId: 707, completeAtStartup: false },
    { acknowledged: false, commandId: 707, completeAtStartup: false },
    { acknowledged: false, commandId: undefined, completeAtStartup: false },
  ])('recovers only known acknowledged retirements on startup/retry ($acknowledged/$commandId/$completeAtStartup)', async scenario => {
    const originalFetch = globalThis.fetch;
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'retirement-recovery', tier: scope.tier });
    const auth = (api as unknown as { auth: BlinkAuth }).auth;
    auth.setAccountMetadata(scope);
    jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer fixture-auth' });
    const directory = path.join(root, '.blink-native-recording', '10-11-u000');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const saved: NativeRecordingRuntimeState = { version: 1, scope, nativeByModule: {}, consumed: [], catalogStartedAt: {}, refusedUntil: {}, downloads: [],
      remoteOperations: { liveView: { reservationId: 'retiring-view', accountId: 10, networkId: 20, deviceId: 40,
        kind: 'camera', phase: 'unresolved', commandId: scenario.commandId, retirementAcknowledged: scenario.acknowledged,
        expiresAt: Date.now() + 120000 } } };
    await writeOwnerOnlyJsonFile(path.join(directory, 'state.json'), saved);
    const demand = jest.fn().mockResolvedValue(undefined), report = jest.fn();
    try {
      globalThis.fetch = jest.fn().mockImplementation(async () => {
        const complete = scenario.completeAtStartup || (globalThis.fetch as jest.Mock).mock.calls.length > 1;
        return new Response(JSON.stringify({ complete, status: 0 }), { headers: { 'content-type': 'application/json' } });
      });
      const runtime = await NativeRecordingRuntime.create({ client: api, scope, devices: [], matchingDevices: [], storagePath: root,
        config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report,
        eventSourceFactory: () => ({ setDemand: demand, reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) }) });
      runtimes.push(runtime); await runtime.start();
      if (scenario.acknowledged) {
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        if (!scenario.completeAtStartup) {
          expect(api.getRemoteOperationState().liveView).toMatchObject({ commandId: 707, phase: 'unresolved', retirementAcknowledged: true });
          const retry = runtime.retryConnection(); await jest.advanceTimersByTimeAsync(300); await retry;
        }
        expect(api.getRemoteOperationState().liveView).toBeUndefined();
        const admission = api.withNativeStorageAdmission('recovered-admission', async () => 'allowed', {}, { accountId: 10, networkId: 20, syncModuleId: 30 });
        await jest.advanceTimersByTimeAsync(300); await expect(admission).resolves.toBe('allowed');
        for (const [url, request] of (globalThis.fetch as jest.Mock).mock.calls) {
          expect(url).toBe('https://rest-u000.immedia-semi.com/accounts/10/networks/20/commands/707'); expect(request.method).toBe('GET');
        }
        expect(globalThis.fetch).toHaveBeenCalledTimes(scenario.completeAtStartup ? 1 : 2);
      } else {
        await runtime.retryConnection();
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(api.getRemoteOperationState().liveView).toEqual(saved.remoteOperations!.liveView);
        await expect(api.withNativeStorageAdmission('blocked-admission', async () => 'must-not-run', {},
          { accountId: 10, networkId: 20, syncModuleId: 30 })).rejects.toMatchObject({ dispatched: false });
      }
      expect(demand).toHaveBeenCalledTimes(1);
    } finally { globalThis.fetch = originalFetch; }
  });

  it('persists late live-view cleanup through the replacement runtime without erasing its newer push checkpoint', async () => {
    const originalFetch = globalThis.fetch;
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'runtime-late-cleanup', tier: 'u000' });
    const auth = (api as unknown as { auth: BlinkAuth }).auth;
    auth.setAccountMetadata(scope);
    jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer fixture-auth' });
    const directory = path.join(root, '.blink-native-recording', '10-11-u000');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const saved: NativeRecordingRuntimeState = { version: 1, scope, nativeByModule: {}, consumed: [], catalogStartedAt: {}, refusedUntil: {}, downloads: [],
      remoteOperations: { liveView: { reservationId: 'existing-manual-view', accountId: 10, networkId: 20, deviceId: 40,
        kind: 'camera', phase: 'active', commandId: 707, retirementAcknowledged: false, expiresAt: Date.now() + 120000 } } };
    await writeOwnerOnlyJsonFile(path.join(directory, 'state.json'), saved);
    let source!: FcmEventSourceOptions;
    const options: NativeRecordingRuntimeOptions = { client: api, scope, devices: [], matchingDevices: [], storagePath: root,
      config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: jest.fn(),
      eventSourceFactory: input => { source = input; return { setDemand: jest.fn().mockResolvedValue(undefined), reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) }; } };
    try {
      globalThis.fetch = jest.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ complete: true, status: 0 }), { headers: { 'content-type': 'application/json' } }));
      const first = await NativeRecordingRuntime.create(options); runtimes.push(first); await first.start(); await first.stop();
      expect(api.getRemoteOperationState().liveView?.commandId).toBe(707);
      const replacement = await NativeRecordingRuntime.create(options); runtimes.push(replacement); await replacement.start();
      await source.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['new-runtime-checkpoint'] });
      await api.completeCommand(20, 707);
      const persisted = JSON.parse(await fs.readFile(path.join(replacement.directory, 'state.json'), 'utf8')) as NativeRecordingRuntimeState;
      expect(persisted.push?.persistentIds).toEqual(['new-runtime-checkpoint']);
      expect(persisted.remoteOperations).toEqual({});
      expect(api.getRemoteOperationState()).toMatchObject({ storage: [], persistenceFailed: false });
      expect(api.getRemoteOperationState().liveView).toBeUndefined();
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    } finally { globalThis.fetch = originalFetch; }
  });

  it.each(['ordinary', 'live-view', 'native', 'scheduler'] as const)('retains legacy prior-scope %s evidence without permanently vetoing a new client', async kind => {
    const directory = path.join(root, '.blink-native-recording', '10-11-u000');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const saved: NativeRecordingRuntimeState = { version: 1, scope, nativeByModule: {}, consumed: [], catalogStartedAt: {}, refusedUntil: {}, downloads: [] };
    if (kind === 'ordinary') saved.remoteOperations = { stateCommand: { reservationId: 'lost-arm', accountId: 10, networkId: 20,
      kind: 'arm', phase: 'unresolved', statusReads: 0 } };
    if (kind === 'live-view') saved.remoteOperations = { liveView: { reservationId: 'lost-view', accountId: 10, networkId: 20,
      deviceId: 40, kind: 'camera', phase: 'unresolved', retirementAcknowledged: false } };
    if (kind === 'native') saved.nativeByModule['20:30'] = { scope: { accountId: 10, networkId: 20, syncModuleId: 30 }, state: { version: 1,
      operation: { accountId: 10, networkId: 20, syncModuleId: 30, operationId: 'lost-catalog', kind: 'catalog', phase: 'intent', statusReads: 0 } } };
    if (kind === 'scheduler') saved.core = { version: 1, rememberedEvents: [], queue: [],
      operation: { operationId: 'uncertain-job', jobKey: 'job', startedAt: Date.now(), status: 'unresolved' } };
    const filename = path.join(directory, 'state.json'); await writeOwnerOnlyJsonFile(filename, saved);
    const bytes = await fs.readFile(filename), nextScope = { ...scope, clientId: 12, tier: 'u001' };
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'restart-fence', tier: nextScope.tier });
    (api as unknown as { auth: BlinkAuth }).auth.setAccountMetadata(nextScope);
    const factory = jest.fn().mockReturnValue({ setDemand: jest.fn().mockResolvedValue(undefined), reconnect: jest.fn(), stop: jest.fn().mockResolvedValue(undefined) });
    const runtime = await NativeRecordingRuntime.create({ client: api, scope: nextScope, devices: [], matchingDevices: [], storagePath: root,
      config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: jest.fn(), eventSourceFactory: factory });
    runtimes.push(runtime); await runtime.start();
    await expect(api.withNativeStorageAdmission('fresh-distinct-operation', async () => 'admitted', {},
      { accountId: 10, networkId: 20, syncModuleId: 30 })).resolves.toBe('admitted');
    expect(factory).toHaveBeenCalledTimes(1); expect(await fs.readFile(filename)).toEqual(bytes);
  });

  it('expires a prior scheduler intent without a native receipt using its original fixed lease', async () => {
    const directory = path.join(root, '.blink-native-recording', '10-11-u000');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const observation = { source: 'provider' as const, kind: 'motion-start' as const, eventId: 'receipt-not-yet-saved',
      moduleId: '20:30', cameraId: 'camera:40', occurredAt: Date.now() };
    const saved: NativeRecordingRuntimeState = { version: 1, scope, nativeByModule: {}, consumed: [], catalogStartedAt: {}, refusedUntil: {}, downloads: [],
      core: { version: 1, rememberedEvents: [], queue: [{ observation, eligibleAt: Date.now(), attempts: 1, cameraGeneration: 0 }],
        operation: { operationId: 'intent-only', jobKey: JSON.stringify(['20:30', 'camera:40', observation.eventId]),
          startedAt: Date.now(), status: 'unresolved' } } };
    const filename = path.join(directory, 'state.json'); await writeOwnerOnlyJsonFile(filename, saved);
    const bytes = await fs.readFile(filename), nextScope = { ...scope, clientId: 12 };
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'intent-only-expiry', tier: scope.tier });
    (api as unknown as { auth: BlinkAuth }).auth.setAccountMetadata(nextScope);
    const create = () => NativeRecordingRuntime.create({ client: api, scope: nextScope, devices: [], matchingDevices: [], storagePath: root,
      config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: jest.fn(),
      eventSourceFactory: () => ({ setDemand: jest.fn(), reconnect: jest.fn(), stop: jest.fn().mockResolvedValue(undefined) }) });
    await expect(create()).rejects.toThrow('Prior client/tier scope');
    await jest.advanceTimersByTimeAsync(120000);
    const replacement = await create(); runtimes.push(replacement); await replacement.start();
    await expect(api.withNativeStorageAdmission('fresh-after-intent-lease', async () => 'admitted', {},
      { accountId: 10, networkId: 20, syncModuleId: 30 })).resolves.toBe('admitted');
    expect(await fs.readFile(filename)).toEqual(bytes);
  });

  it('accepts an idle or terminal prior scope after restart without rewriting its evidence', async () => {
    const directory = path.join(root, '.blink-native-recording', '10-11-u000');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const saved: NativeRecordingRuntimeState = { version: 1, scope, consumed: [], catalogStartedAt: {}, refusedUntil: {}, downloads: [], remoteOperations: {},
      nativeByModule: { '20:30': { scope: { accountId: 10, networkId: 20, syncModuleId: 30 }, state: { version: 1,
        operation: { accountId: 10, networkId: 20, syncModuleId: 30, operationId: 'terminal-catalog', kind: 'catalog', phase: 'finished', statusReads: 1,
          commandId: 101, result: { status: 'failed', reason: 'command-failed', remoteStatus: 1 } } } } } };
    const filename = path.join(directory, 'state.json'); await writeOwnerOnlyJsonFile(filename, saved); const bytes = await fs.readFile(filename);
    const nextScope = { ...scope, clientId: 12, tier: 'u001' }, api = new BlinkApi({ email: '', password: '', hardwareId: 'idle-restart', tier: nextScope.tier });
    (api as unknown as { auth: BlinkAuth }).auth.setAccountMetadata(nextScope);
    const demand = jest.fn().mockResolvedValue(undefined);
    const runtime = await NativeRecordingRuntime.create({ client: api, scope: nextScope, devices: [], matchingDevices: [], storagePath: root,
      config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', report: jest.fn(),
      eventSourceFactory: () => ({ setDemand: demand, reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) }) });
    runtimes.push(runtime); await runtime.start();
    await expect(api.withNativeStorageAdmission('idle-proof', async () => 'admitted', {},
      { accountId: 10, networkId: 20, syncModuleId: 30 })).resolves.toBe('admitted');
    expect(demand).toHaveBeenCalledWith({ motionAccessory: false, hsv: false });
    expect(await fs.readFile(filename)).toEqual(bytes);
  });

  it('refuses an excluded camera with a duplicate native name before downloading or offering its catalog clip', async () => {
    const matchingDevices = [40, 41].map(providerId => ({ ...scope, networkId: 20, syncModuleId: 30, moduleId: '20:30',
      providerId, target: 'camera', cameraId: `camera:${providerId}`, nativeName: 'Entry native name' }));
    const f = await setup({ matchingDevices });
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('clip-ambiguous'));
    expect(f.publicMotion).toHaveBeenCalledTimes(1);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled(); expect(f.prepare).not.toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalledWith(true);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  });

  itIfPosix('cleans canonical downloaded assets through a symlinked storage ancestor, including restart cleanup', async () => {
    const real = path.join(root, 'real'), linked = path.join(root, 'linked');
    await fs.mkdir(real, { mode: 0o700 }); await fs.symlink(real, linked);
    const f = await setup({ storagePath: linked });
    expect(f.runtime.cacheDirectory).toBe(await fs.realpath(f.runtime.cacheDirectory));
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    await acknowledgeClip(f.delegate);
    await until(async () => (await f.state()).downloads.length === 0);
    expect(await fs.readdir(f.runtime.cacheDirectory)).toEqual([]);
    await f.runtime.stop();
    const saved = await f.state(), bytes = Buffer.from('saved before restart'), reference = path.join(f.runtime.cacheDirectory, 'restart-owned.mp4');
    await fs.writeFile(reference, bytes, { mode: 0o600 });
    saved.downloads.push({ reference, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), identity: 'old', capturedAt: new Date().toISOString(),
      moduleId: '20:30', cameraId: 'camera:40', jobId: 'old', policyEpoch: 0, cameraGeneration: 0 });
    await writeOwnerOnlyJsonFile(path.join(f.runtime.directory, 'state.json'), saved);
    const replacement = await setup({ storagePath: linked });
    await expect(fs.stat(reference)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await replacement.state()).downloads).toEqual([]);
    expect(replacement.transport.downloadMedia).not.toHaveBeenCalled();
    expect(replacement.events).not.toContain('local-delivery-faulted');
  });

  it('does no idle storage work and subscribes when either motion exposure or HSV is selected', async () => {
    const f = await setup({ exposure: false });
    expect(f.setDemand).toHaveBeenCalledWith({ motionAccessory: false, hsv: true });
    await jest.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.transport.getJson).not.toHaveBeenCalled();
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
    const motionOnly = await setup({ hsv: false, storagePath: path.join(root, 'motion-only') });
    expect(motionOnly.setDemand).toHaveBeenCalledWith({ motionAccessory: true, hsv: false });
    await motionOnly.push(); await jest.advanceTimersByTimeAsync(60_000);
    expect(motionOnly.publicMotion).toHaveBeenCalledTimes(1); expect(motionOnly.transport.postEmpty).not.toHaveBeenCalled();
    const disabled = await setup({ exposure: false, hsv: false, storagePath: path.join(root, 'disabled') });
    expect(disabled.setDemand).toHaveBeenCalledWith({ motionAccessory: false, hsv: false });
    expect(f.client.setDeviceEarlyNotification).not.toHaveBeenCalled();
    expect(motionOnly.client.setDeviceEarlyNotification).not.toHaveBeenCalled();
    expect(disabled.client.setDeviceEarlyNotification).not.toHaveBeenCalled();
  });

  it.each(['owned', 'pending'])('leaves a legacy %s preference journal untouched on startup and reconnect', async ownership => {
    const directory = path.join(root, '.blink-native-recording');
    await fs.mkdir(directory, { mode: 0o700 });
    const journal = path.join(directory, '.early-notification-10-u000.json');
    const original = JSON.stringify({ version: 3, scope: { accountId: 10, tier: 'u000' },
      devices: [{ kind: 'camera', networkId: 20, deviceId: 40, rawType: 'catalina', original: true, ownership }] });
    await fs.writeFile(journal, original, { mode: 0o600 });
    const f = await setup();
    await f.runtime.retryConnection();
    await f.runtime.stop();
    expect(f.client.setDeviceEarlyNotification).not.toHaveBeenCalled();
    expect(f.events.some(event => event.startsWith('early-notification'))).toBe(false);
    expect(await fs.readFile(journal, 'utf8')).toBe(original);
  });

  it.each([
    [{ hsv: false }, {}, 'hsv-disabled'],
    [{}, { event_type: 'cloud_motion' }, 'missing-cloud-binding'],
    [{ nativeStorage: false }, {}, 'missing-module'],
  ] as const)('reports the HSV gate without exposing provider event identity: %s', async (options, values, reason) => {
    const f = await setup(options);
    await f.push(f.notification('private-provider-message', values));
    expect(f.events).toContain(`motion-suppressed-${reason}`);
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
    expect(JSON.stringify(f.reports)).not.toContain('private-provider-message');
  });

  it('recovers a saved video after a late push without replaying stale public motion', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxRetries: 0 } });
    const late = f.notification();
    await jest.advanceTimersByTimeAsync(60_001);
    await f.push({ ...late, receivedAt: Date.now() });
    await until(() => f.delegate.snapshot().state === 'ready');
    expect(f.publicMotion).not.toHaveBeenCalled();
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
  });

  it('reports inactive Home permission and survives a throwing log observer', async () => {
    const f = await setup({ report: () => { throw new Error('Logger unavailable'); } });
    f.delegate.updateRecordingActive(false);
    await f.push();
    expect(f.events).toContain('motion-suppressed-home-policy-inactive');
    f.delegate.updateRecordingActive(true);
    await f.push(f.notification('next-event'));
    await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    const flows = f.reports.filter(report => ['acquisition-queued', 'acquisition-attempt', 'downloaded', 'prepared', 'offered'].includes(report.event))
      .map(report => report.context?.flow);
    expect(new Set(flows).size).toBe(1);
    expect(flows[0]).toMatch(/^flow-[a-f0-9]{10}$/);
  });

  it('keeps the transient source through repair and removes it after the Home hub acknowledges it', async () => {
    const f = await setup(); f.delegate.updateRecordingAudioActive(true);
    let finishRepair!: () => void;
    const repairing = new Promise<void>(resolve => { finishRepair = resolve; });
    const recovery = { flags: 2, attempts: 2 as const, initialWorkerCode: 'AUDIO_DISCONTINUITY' as const };
    f.prepare.mockImplementationOnce(async (_source, selected, audio) => {
      await repairing; return { ...prepared(selected, audio), recovery };
    });
    await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => f.prepare.mock.calls.length === 1);
    const source = f.prepare.mock.calls[0][0].filePath;
    expect((await fs.stat(source)).isFile()).toBe(true);
    expect(f.events).not.toContain('prepared'); expect(f.readyMotion).not.toHaveBeenCalled();
    finishRepair(); await until(() => f.events.includes('offered'));
    expect(f.reports.filter(report => report.event === 'prepared')).toEqual([
      expect.objectContaining({ context: expect.objectContaining({ recovery }) }),
    ]);
    expect(f.events).not.toContain('delivery-not-offered-preparation-failed');
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.readyMotion.mock.calls.filter(([active]) => active)).toHaveLength(1);
    expect((await fs.stat(source)).isFile()).toBe(true);
    await acknowledgeClip(f.delegate);
    await until(async () => (await f.state()).downloads.length === 0);
    await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports typed preparation failure diagnostics and cleans the failed clip without offering it', async () => {
    const f = await setup();
    f.prepare.mockRejectedValueOnce(new NativeRecordingPreparationError({ phase: 'output', workerCode: 'DECODE' }));
    await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => f.events.includes('delivery-not-offered-preparation-failed'));
    expect(f.reports.find(report => report.event === 'delivery-not-offered-preparation-failed')?.context?.preparation)
      .toEqual({ phase: 'output', workerCode: 'DECODE' });
    expect(f.events).not.toContain('prepared'); expect(f.events).not.toContain('offered');
    expect(f.readyMotion).not.toHaveBeenCalled(); expect(f.prepare).toHaveBeenCalledTimes(1);
    await until(async () => (await f.state()).downloads.length === 0);
    await expect(fs.stat(f.prepare.mock.calls[0][0].filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.delegate.snapshot().state).toBe('idle');
  });

  it('reports PIR immediately, then downloads once and only triggers HSV after local preparation', async () => {
    const f = await setup();
    await f.push(); await f.push();
    expect(f.publicMotion).toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(59_999);
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1); await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(f.transport.getJson).toHaveBeenCalledTimes(3);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.prepare).toHaveBeenCalledTimes(1); expect(f.readyMotion).toHaveBeenLastCalledWith(true);
    expect(f.events).toEqual(expect.arrayContaining(['push-received', 'motion-decoded', 'acquisition-queued', 'acquisition-attempt', 'acquisition-retrieved', 'download-started', 'downloaded', 'preparation-started', 'prepared', 'offered']));
    expect(f.events.some(event => event.includes('retained'))).toBe(false);
    const stream = f.delegate.handleRecordingStreamRequest(7);
    expect((await stream.next()).value?.isLast).toBe(false);
    await expect(f.delegate.handleRecordingStreamRequest(8).next()).rejects.toBeInstanceOf(HDSProtocolError);
    const requested = f.reports.find(report => report.event === 'home-requested');
    expect(requested?.context?.flow).toMatch(/^flow-[a-f0-9]{10}$/);
    expect(f.reports).toContainEqual(expect.objectContaining({ event: 'home-request-rejected',
      context: expect.objectContaining({ flow: requested?.context?.flow, reason: 'stream-busy' }) }));
    expect((await stream.next()).value?.isLast).toBe(true);
    expect((await stream.next()).done).toBe(true);
    f.delegate.acknowledgeStream(7);
    expect(f.events).toEqual(expect.arrayContaining(['home-requested', 'home-transfer-finished', 'home-transport-acknowledged']));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2); expect(f.transport.getJson).toHaveBeenCalledTimes(3);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    await until(async () => (await f.state()).downloads.length === 0);
    expect((await fs.stat(f.runtime.directory)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(f.runtime.directory, 'state.json'))).mode & 0o777).toBe(0o600);
    expect((await f.state()).consumed).toHaveLength(1);
  });

  it('delivers compact catalog names through their own camera recording delegates without crossing clip payloads', async () => {
    const f = await setup({ secondCamera: true, nativeName: 'Entry (SERIAL-40)', cornerNativeName: 'Corner (SERIAL-41)',
      config: { initialDelaySeconds: 0 } });
    f.media[0].device_name = 'EntrySERIAL40';
    f.media.push({ ...f.media[0], id: 102, device_name: 'CornerSERIAL41',
      media: '/api/v1/accounts/10/networks/20/sync_modules/30/local_storage/manifest/91/clip/request/102/' });
    f.prepare.mockImplementation(async (input, selected, audioActive) => ({ ...prepared(selected, audioActive),
      fragments: [{ data: await fs.readFile(input.filePath), startMs: 0, durationMs: 1000 }] }));
    const corner = f.devices[1].recording()!;
    await f.push(f.notification('corner-compact', { camera: '41' }));
    await f.push(f.notification('entry-compact'));
    await jest.advanceTimersByTimeAsync(0);
    await until(() => f.readyMotion.mock.calls.some(([active]) => active) && f.cornerReady.mock.calls.some(([active]) => active));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2);
    expect(f.prepare).toHaveBeenCalledTimes(2);
    for (const [delegate, streamId, clipId, nativeName] of [
      [f.delegate, 70, 101, 'Entry (SERIAL-40)'], [corner, 71, 102, 'Corner (SERIAL-41)'],
    ] as const) {
      const stream = delegate.handleRecordingStreamRequest(streamId);
      expect((await stream.next()).value?.isLast).toBe(false);
      expect((await stream.next()).value).toEqual({
        data: Buffer.from(`downloaded /api/v1/accounts/10/networks/20/sync_modules/30/local_storage/manifest/91/clip/request/${clipId}/`),
        isLast: true,
      });
      expect((await stream.next()).done).toBe(true);
      delegate.acknowledgeStream(streamId);
      expect(f.reports).toEqual(expect.arrayContaining(['downloaded', 'prepared', 'home-requested', 'home-transfer-finished', 'home-transport-acknowledged']
        .map(event => expect.objectContaining({ event, context: expect.objectContaining({ camera: nativeName }) }))));
    }
    await until(async () => (await f.state()).downloads.length === 0);
    expect((await f.state()).consumed).toHaveLength(2);
    const previousDownloads = f.transport.downloadMedia.mock.calls.length;
    await f.push(f.notification('entry-repeat'));
    await f.push(f.notification('corner-repeat', { camera: '41' }));
    await jest.advanceTimersByTimeAsync(0);
    await until(async () => !(await f.state()).core?.operation);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(previousDownloads);
  });

  it('does not download a compact-name collision from an excluded camera in the authoritative inventory', async () => {
    const matchingDevices = [
      { accountId: 10, networkId: 20, syncModuleId: 30, moduleId: '20:30', providerId: 40,
        target: 'camera', cameraId: 'camera:40', nativeName: 'Entry (SERIAL-40)' },
      { accountId: 10, networkId: 20, syncModuleId: 30, moduleId: '20:30', providerId: 41,
        target: 'camera', cameraId: 'camera:41', nativeName: 'EntrySERIAL40' },
    ];
    const f = await setup({ nativeName: 'Entry (SERIAL-40)', matchingDevices, config: { initialDelaySeconds: 0 } });
    f.media[0].device_name = 'EntrySERIAL40';
    expect(f.devices).toHaveLength(1);
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(() => f.events.includes('clip-ambiguous'));
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalledWith(true);
    expect((await f.state()).consumed).toEqual([]);
    await expect(f.delegate.handleRecordingStreamRequest(72).next()).rejects.toMatchObject({ reason: HDSProtocolSpecificErrorReason.CANCELLED });
  });

  it('reports only counts and an opaque flow for a refreshed catalog with no eligible clip', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0 } });
    f.media[0].device_name = 'Other private camera';
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(() => f.events.includes('acquisition-missing'));

    const acquisition = f.reports.find(report => report.event === 'acquisition-missing');
    expect(f.reports.find(report => report.event === 'catalog-no-eligible-clip')).toEqual({
      event: 'catalog-no-eligible-clip',
      context: { flow: acquisition?.context?.flow, attempt: 1,
        clipEligibility: { rows: 1, wrongNetwork: 0, otherName: 1, invalidMetadata: 0, outsideWindow: 0, consumed: 0 } },
    });
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
  });

  it('ends an unsupported clip URL before dispatch and allows another camera to use the catalog', async () => {
    const f = await setup({ secondCamera: true, config: { initialDelaySeconds: 0, maxRetries: 0 } });
    f.media.push({ ...f.media[0], id: 102, device_name: 'Corner native name',
      media: '/api/v1/accounts/10/networks/20/sync_modules/30/local_storage/manifest/91/clip/request/102/' });
    f.transport.validateMediaUrl.mockImplementationOnce(() => { throw new BlinkOperationNotStartedError('invalid-native-route'); });
    await f.push();
    await until(() => f.events.includes('job-cancelled'));
    expect(f.events).toContain('download-invalid-media');
    expect(f.events).not.toContain('download-started');
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
    expect((await f.state()).nativeByModule['20:30'].state.operation).toMatchObject({ kind: 'catalog', phase: 'finished' });

    await f.push(f.notification('valid-corner', { camera: '41' }));
    await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.cornerReady).toHaveBeenCalledWith(true);
  });

  it('waits for a fresh listing before retrying a terminally rejected USB clip on later motion', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxRetries: 0 } });
    f.transport.downloadMedia.mockRejectedValueOnce(new OperationTimeoutError());
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(async () => f.events.includes('download-invalid-media') && !(await f.state()).core?.operation);
    const failed = await f.state();
    expect(failed.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', result: { status: 'failed', reason: 'invalid-media' } });
    expect(failed.core?.queue).toEqual([]);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2); expect(f.transport.getJson).toHaveBeenCalledTimes(3);
    expect(f.prepare).not.toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalled();
    await f.push(f.notification('next-motion'));
    await jest.advanceTimersByTimeAsync(59_999);
    await until(async () => !(await f.state()).core?.operation);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(4); expect(f.transport.getJson).toHaveBeenCalledTimes(6);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(2); expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.readyMotion).toHaveBeenLastCalledWith(true);
  });

  it('retires a private clip when its durable ready save finishes after acquisition expiry', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxJobAgeSeconds: 1 } });
    const gate = deferred<void>();
    const original = secureJson.writeOwnerOnlyJsonFile;
    let clip: NativeStoredMedia | undefined;
    const writes = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (filename, value) => {
      const operation = (value as NativeRecordingRuntimeState).nativeByModule?.['20:30']?.state.operation;
      if (!clip && operation?.kind === 'clip' && operation.result?.status === 'ready') {
        clip = operation.result.value as NativeStoredMedia;
        await gate.promise;
      }
      return original(filename, value);
    });
    try {
      await f.push();
      await until(() => !!clip);
      expect((await fs.stat(clip!.reference)).isFile()).toBe(true);
      await jest.advanceTimersByTimeAsync(1000);
      expect(f.events).not.toContain('downloaded');
      gate.resolve();
      await until(async () => f.events.includes('job-abandoned') &&
        await fs.stat(clip!.reference).then(() => false, error => error.code === 'ENOENT'));
      const state = await f.state();
      expect(state.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', result: { status: 'ready' } });
      expect(state.downloads).toEqual([]);
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    } finally { gate.resolve(); writes.mockRestore(); }
  });

  it('finishes a timed-out prepared catalog and records the next motion without operator recovery', async () => {
    const f = await setup({ config: { initialDelaySeconds: 0 } });
    f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 0, commands: [{ id: 200 }] }).mockRejectedValueOnce(new OperationTimeoutError());
    await f.push(); await jest.advanceTimersByTimeAsync(0);
    await until(async () => f.events.includes('catalog-invalid-result') && !(await f.state()).core?.operation);
    const failed = await f.state();
    expect(failed.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', result: { status: 'failed', reason: 'invalid-result' } });
    expect(failed.core?.queue).toEqual([]);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1); expect(f.transport.getJson).toHaveBeenCalledTimes(2);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(60_000); f.media[0].created_at = new Date(Date.now()).toISOString();
    await f.push(f.notification('next-motion')); await jest.advanceTimersByTimeAsync(0);
    await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(3); expect(f.transport.getJson).toHaveBeenCalledTimes(5);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1); expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.setDemand).toHaveBeenCalledTimes(1); expect(f.reconnectSource).not.toHaveBeenCalled();
  });

  it('reuses the real configured delegate after client handoff, discards old media, and offers only fresh motion', async () => {
    const f = await setup(); f.delegate.updateRecordingAudioActive(true);
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    const prior = f.delegate.policy;
    await f.runtime.stop();
    expect(f.delegate.policy).toEqual({ ...prior, epoch: prior.epoch + 1 });
    expect(f.delegate.available).toBe(true); expect(f.delegate.snapshot().bytes).toBe(0);
    await expect(f.delegate.handleRecordingStreamRequest(1).next()).rejects.toMatchObject({ reason: HDSProtocolSpecificErrorReason.CANCELLED });
    const nextScope = { ...scope, clientId: 12 };
    f.client.getCachedIdentity.mockReturnValue({ ...nextScope, sharedTier: 'u001' });
    const replacement = await f.rebind({ scope: nextScope });
    expect(f.delegate.policy.allowed).toBe(true); expect(f.delegate.policy.configured).toBe(true);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(f.prepare).toHaveBeenCalledTimes(1);
    f.media[0].created_at = new Date(Date.now()).toISOString();
    await f.push({ ...f.notification('new-client-motion'), scope: nextScope });
    await jest.advanceTimersByTimeAsync(60_000); await until(() => f.prepare.mock.calls.length === 2 && f.delegate.snapshot().state === 'ready');
    expect(f.prepare.mock.calls[1][1]).toEqual(configuration()); expect(f.prepare.mock.calls[1][2]).toBe(true);
    expect(f.readyMotion).toHaveBeenLastCalledWith(true);
    const stream = f.delegate.handleRecordingStreamRequest(2); await stream.next();
    expect((await stream.next()).value?.isLast).toBe(true);
    await replacement.stop();
  });

  it('quarantines old prepared media and a new excluded-name collision after same-scope inventory replacement', async () => {
    const f = await setup(); await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    await f.runtime.stop();
    const matchingDevices = [40, 41].map(providerId => ({ accountId: 10, networkId: 20, syncModuleId: 30, moduleId: '20:30',
      providerId, target: 'camera', cameraId: `camera:${providerId}`, nativeName: 'Entry native name' }));
    await f.rebind({ matchingDevices });
    expect(f.delegate.policy.allowed).toBe(true); expect(f.delegate.snapshot().bytes).toBe(0);
    f.media[0].created_at = new Date(Date.now()).toISOString();
    await f.push(f.notification('new-inventory-motion')); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => f.events.includes('clip-ambiguous'));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1); expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.delegate.snapshot().bytes).toBe(0);
  });

  it('shares a filtered account scan across due cameras and sends cloud clips through the same delegate', async () => {
    const f = await setup({ secondCamera: true, mediaDeviceType: 'catalina', config: { initialDelaySeconds: 0, maxRetries: 0 } });
    const recordedAt = Date.now();
    const clip = { mediaId: '1234', recordedAt, location: '/private-url', cameraId: 'camera:40' };
    f.client.listCloudRecordings.mockResolvedValue({ clips: [clip, { ...clip, mediaId: '1235', cameraId: 'camera:41' },
      { ...clip, cameraId: 'camera:42' }, { ...clip, mediaId: '1236', recordedAt: recordedAt - 1 }], incomplete: true });
    await f.push(f.notification('one', { event_type: 'cloud_motion' }));
    await f.push(f.notification('two', { event_type: 'cloud_motion', camera: '41' }));
    await until(() => f.delegate.snapshot().state === 'ready' && f.devices[1].recording()?.snapshot().state === 'ready');
    expect(f.client.listCloudRecordings).toHaveBeenCalledTimes(1);
    expect(f.client.listCloudRecordings.mock.calls[0][0].map(d => d.providerId)).toEqual([40, 41]);
    expect(f.client.listCloudRecordings.mock.calls[0].slice(1, 3)).toEqual([recordedAt, recordedAt]);
    expect(f.events).toContain('catalog-incomplete');
    expect(f.client.downloadCloudRecording.mock.calls.map(([device, row]) => [device.providerId, row.mediaId]))
      .toEqual([[40, '1234'], [41, '1235']]);
    await acknowledgeClip(f.delegate);
    await acknowledgeClip(f.devices[1].recording()!);
    await until(async () => (await f.state()).downloads.length === 0);
    const saved = await f.state();
    expect(saved.deliveryReceipts?.map(item => item.status)).toEqual(['acknowledged', 'acknowledged']);
    expect(JSON.stringify([saved, f.reports])).not.toContain('/private-url');
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
  });

  it('delivers a standalone cloud recording once across fresh listings and changed URLs', async () => {
    const f = await setup({ nativeStorage: false, mediaDeviceType: 'catalina',
      config: { initialDelaySeconds: 0, maxRetries: 0, catalogRefreshSeconds: 0 } });
    const row = { mediaId: '9007199254740993', recordedAt: Date.now(), location: '/first', cameraId: 'camera:40' };
    f.client.listCloudRecordings.mockResolvedValueOnce({ clips: [row], incomplete: false })
      .mockResolvedValue({ clips: [{ ...row, location: '/next' }], incomplete: false });
    await f.push(f.notification('cloud', { event_type: 'cloud_motion' }));
    await until(() => f.delegate.snapshot().state === 'ready');
    await acknowledgeClip(f.delegate);
    await until(async () => (await f.state()).downloads.length === 0);
    await f.push(f.notification('cloud-again', { event_type: 'cloud_motion' }));
    await until(() => f.events.includes('job-empty'));
    expect(f.client.listCloudRecordings).toHaveBeenCalledTimes(2);
    expect(f.client.downloadCloudRecording).toHaveBeenCalledTimes(1);
    expect(f.client.createNativeStorageTransport).not.toHaveBeenCalled();
    expect(f.events).not.toContain('job-exhausted');
  });

  it.each([0, 503])('retries the same transiently failed cloud download (%i) without relisting', async status => {
    const f = await setup({ mediaDeviceType: 'catalina', config: {
      initialDelaySeconds: 0, retryIntervalSeconds: 2, maxRetries: 1 } });
    const clip = { cameraId: 'camera:40', mediaId: '123', recordedAt: Date.now(), location: '/clip' };
    f.client.listCloudRecordings.mockResolvedValue({ clips: [clip], incomplete: false });
    f.client.downloadCloudRecording.mockRejectedValueOnce(new BlinkHttpError('temporary', status, '', '/clip', 'GET',
      undefined, undefined, status ? 'http' : 'network'));
    await f.push(f.notification('cloud', { event_type: 'cloud_motion' }));
    await until(async () => f.events.includes('download-cloud-unavailable') && !(await f.state()).core?.operation);
    await jest.advanceTimersByTimeAsync(1_999);
    expect(f.client.downloadCloudRecording).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => f.events.includes('job-retrieved'));
    expect(f.client.downloadCloudRecording.mock.calls.map(([, row]) => row)).toEqual([clip, clip]);
    expect(f.client.listCloudRecordings).toHaveBeenCalledTimes(1);
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
  });

  it.each(['list', 'download'] as const)('respects account backoff on cloud %s throttling with zero spacing', async stage => {
    const f = await setup({ mediaDeviceType: 'catalina', config: {
      initialDelaySeconds: 0, catalogRefreshSeconds: 0, maxRetries: 1, retryIntervalSeconds: 1 } });
    const error = new BlinkHttpError('rate limited', 429, 'Rate Limited', 'private-location', 'GET');
    if (stage === 'list') f.client.listCloudRecordings.mockRejectedValueOnce(error);
    else f.client.downloadCloudRecording.mockRejectedValueOnce(error);
    f.client.listCloudRecordings.mockResolvedValue({ clips: [
      { mediaId: '42', recordedAt: Date.now(), location: '/private-url', cameraId: 'camera:40' },
    ], incomplete: false });
    await f.push(f.notification('cloud', { event_type: 'cloud_motion' }));
    await until(() => f.events.includes('acquisition-missing'));
    await jest.advanceTimersByTimeAsync(59_999);
    expect(f.client.listCloudRecordings).toHaveBeenCalledTimes(1);
    expect(f.client.downloadCloudRecording).toHaveBeenCalledTimes(stage === 'download' ? 1 : 0);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => f.events.includes('job-retrieved'));
    expect(f.client.listCloudRecordings).toHaveBeenCalledTimes(stage === 'download' ? 1 : 2);
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
  });

  it.each(['list', 'download'] as const)('ends cloud %s on a plan refusal without falling back to the Sync Module', async stage => {
    const f = await setup({ mediaDeviceType: 'catalina', config: { initialDelaySeconds: 0 } });
    const error = new BlinkHttpError('provider refused', 403, 'Forbidden', 'private-location', 'GET');
    if (stage === 'list') f.client.listCloudRecordings.mockRejectedValue(error);
    else {
      f.client.listCloudRecordings.mockResolvedValue({ clips: [
        { mediaId: '12', recordedAt: Date.now(), location: 'private-location', cameraId: 'camera:40' },
      ], incomplete: false });
      f.client.downloadCloudRecording.mockRejectedValue(error);
    }
    await f.push(f.notification('cloud', { event_type: 'cloud_motion' }));
    await until(() => f.events.includes('job-cancelled'));
    await jest.advanceTimersByTimeAsync(120_000);
    expect(f.client.listCloudRecordings).toHaveBeenCalledTimes(1);
    expect(f.transport.postEmpty).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(JSON.stringify(f.reports)).not.toContain('private-location');
  });

  it('discards cloud results when permission changes while listing', async () => {
    const f = await setup({ mediaDeviceType: 'catalina', config: { initialDelaySeconds: 0 } });
    const gate = deferred<Awaited<ReturnType<BlinkApi['listCloudRecordings']>>>();
    f.client.listCloudRecordings.mockReturnValue(gate.promise);
    await f.push(f.notification('cloud', { event_type: 'cloud_motion' }));
    await until(() => f.client.listCloudRecordings.mock.calls.length === 1);
    f.delegate.updateRecordingActive(false);
    await until(() => f.events.includes('job-cancelled'));
    expect(f.client.listCloudRecordings.mock.calls[0][3].signal?.aborted).toBe(true);
    gate.resolve({ clips: [{ mediaId: '12', recordedAt: Date.now(), location: 'private', cameraId: 'camera:40' }], incomplete: false });
    await until(async () => !(await f.state()).core?.operation);
    expect(f.client.downloadCloudRecording).not.toHaveBeenCalled();
  });

  it('supports cloud motion without a Sync Module and without native acquisition', async () => {
    const f = await setup({ nativeStorage: false });
    const message = f.notification('cloud', { event_type: 'cloud_motion' }); delete (message.data as Record<string, string>).network;
    await f.push(message); await jest.advanceTimersByTimeAsync(120_000);
    expect(f.publicMotion).toHaveBeenCalledTimes(1);
    expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.prepare).not.toHaveBeenCalled();
  });

  it.each([[undefined, 60_000], [0, 5_000], [20, 20_000]] as const)(
    'runs a missing-clip retry after %j seconds of catalog spacing and a %i ms wait', async (catalogRefreshSeconds, waitMs) => {
    const f = await setup({ config: { maxRetries: 1, catalogRefreshSeconds } }); f.media.length = 0;
    await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(async () => (await f.state()).core?.queue[0]?.attempts === 1 && !(await f.state()).core?.operation);
    await jest.advanceTimersByTimeAsync(waitMs - 1);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1); await until(() => f.events.includes('job-empty'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();
  });

  it('uses a completed shared catalog for ready Entry while missing Corner waits for its retry cooldown', async () => {
    const f = await setup({ secondCamera: true, config: { maxRetries: 1 } });
    await f.push(f.notification('corner-first', { camera: '41' })); await f.push(f.notification('entry-second'));
    await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    expect(f.readyMotion).toHaveBeenCalledWith(true); expect(f.cornerReady).not.toHaveBeenCalledWith(true);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2); // One catalog and Entry's clip, never a second catalog for Entry.
    expect(f.transport.getJson.mock.calls.filter(([route]) => route.base === 'api')).toHaveLength(1);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(59_999); expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1); await until(() => f.events.includes('job-empty'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(3);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
  });

  it('abandons a lost acknowledgement within its lease and allows fresh motion after restart without replaying the old event', async () => {
    const f = await setup(); f.transport.postEmpty.mockRejectedValue(new Error('Acknowledgement lost after dispatch'));
    await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(async () => (await f.state()).core?.operation?.status === 'unresolved');
    await f.remoteSave((await f.state()).remoteOperations ?? {});
    await jest.advanceTimersByTimeAsync(120000);
    await until(async () => (await f.state()).nativeByModule['20:30'].state.operation?.phase === 'abandoned');
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
    const restored = await setup();
    await restored.push(restored.notification('motion-3')); await jest.advanceTimersByTimeAsync(60_000);
    restored.media[0].created_at = new Date(Date.now() - 60000).toISOString();
    await until(() => restored.events.includes('offered'));
    await until(async () => (await restored.state()).core?.queue.length === 0);
    expect(restored.transport.postEmpty).toHaveBeenCalledTimes(2);
    const saved = await restored.state();
    expect(saved.core?.queue).toEqual([]);
    expect(saved.nativeByModule['20:30'].state.abandoned).toHaveLength(1);
  });

  it.each(['ordinary', 'liveView'] as const)('waits using cached %s ownership without requests, then resumes after its terminal release', async kind => {
    const f = await setup();
    f.client.getRemoteOperationState.mockReturnValue({ storage: [], persistenceFailed: false,
      ...(kind === 'ordinary' ? { stateCommand: { reservationId: 'ordinary', accountId: 10, networkId: 20,
        kind: 'arm', phase: 'accepted', commandId: 70, statusReads: 1, expiresAt: Date.now() + 120000 } as const } :
        { liveView: { reservationId: 'manual-live-view', accountId: 10, networkId: 20, deviceId: 40,
          kind: 'camera', phase: 'active', commandId: 71, retirementAcknowledged: false, expiresAt: Date.now() + 120000 } as const }) });
    await f.push(); await jest.advanceTimersByTimeAsync(119_000);
    expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.transport.getJson).not.toHaveBeenCalled();
    expect(f.client.withNativeStorageAdmission).not.toHaveBeenCalled(); expect((await f.state()).core?.queue[0].attempts).toBe(0);
    f.client.getRemoteOperationState.mockReturnValue({ storage: [], persistenceFailed: false });
    await jest.advanceTimersByTimeAsync(1000); await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2); expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
  });

  it('treats legacy unknown storage as advisory and permits a fresh motion job without probing the old owner', async () => {
    const f = await setup({ config: { maxJobAgeSeconds: 120 } });
    const remote: ReturnType<BlinkApi['getRemoteOperationState']> = { storage: [{ accountId: 10, networkId: 20, syncModuleId: 30,
      operationId: 'lost-ack', kind: 'catalog', phase: 'intent' }], persistenceFailed: false };
    f.client.getRemoteOperationState.mockReturnValue(remote);
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(f.transport.getJson.mock.calls.some(([route]) => route.path.includes('lost-ack'))).toBe(false);
    expect(f.client.getRemoteOperationState()).toEqual(remote);
  });

  it.each(['catalog', 'download'])('defers an unsent %s without consuming a provider attempt', async stage => {
    const f = await setup({ config: { maxRetries: 0 } });
    if (stage === 'download') f.client.withNativeStorageAdmission.mockImplementationOnce(f.client.withNativeStorageAdmission.getMockImplementation()!);
    f.client.withNativeStorageAdmission.mockRejectedValueOnce(Object.assign(new Error('Local owner won admission'), { dispatched: false }));
    await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(async () => f.events.includes(`${stage}-not-started`) && !(await f.state()).core?.operation);
    const dispatched = stage === 'catalog' ? 0 : 1;
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(dispatched);
    expect((await f.state()).core?.queue[0].attempts).toBe(0);
    expect((await f.state()).catalogStartedAt['20:30']).toBe(stage === 'catalog' ? undefined : Date.now());
    await jest.advanceTimersByTimeAsync(4999); expect(f.transport.postEmpty).toHaveBeenCalledTimes(dispatched);
    await jest.advanceTimersByTimeAsync(1); await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(f.client.withNativeStorageAdmission).toHaveBeenCalledTimes(3);
  });

  it.each(['catalog', 'clip'] as const)('backs off a definite %s POST refusal without holding unknown ownership or repeating POSTs every five seconds', async kind => {
    const f = await setup(), refused = new BlinkHttpError('Sync Module busy', 409, '', 'https://rest-u000.immedia-semi.com/api/v1/example', 'POST');
    const original = f.transport.postEmpty.getMockImplementation()!;
    if (kind === 'clip') f.transport.postEmpty.mockImplementationOnce(original);
    f.transport.postEmpty.mockRejectedValueOnce(refused);
    await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(async () => f.events.includes(kind === 'clip' ? 'download-refused' : 'catalog-refused') && !(await f.state()).core?.operation);
    const saved = await f.state();
    expect(saved.refusedUntil['20:30']).toBe(Date.now() + 60_000);
    expect(saved.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', result: { status: 'failed', reason: 'refused', httpStatus: 409 } });
    expect(saved.core?.queue[0].attempts).toBe(1);
    await jest.advanceTimersByTimeAsync(59_999);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(kind === 'clip' ? 2 : 1);
    await jest.advanceTimersByTimeAsync(1); await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(3); expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(f.transport.postEmpty.mock.calls.filter(([route]) => route.path.endsWith('/manifest/request'))).toHaveLength(kind === 'clip' ? 1 : 2);
  });

  it.each([
    ['catalog', 409, [1, 2, 4, 4], undefined],
    ['clip', 409, [1, 2, 4, 4], undefined],
    ['catalog', 429, [1, 1], undefined],
    ['catalog', 409, [1, 2, 4, 4], 0],
    ['clip', 409, [1, 2, 4, 4], 0],
  ] as const)('backs off %s HTTP %s using %j multipliers with %j seconds of routine spacing',
    async (kind, status, cooldowns, catalogRefreshSeconds) => {
    const f = await setup({ config: { catalogRefreshSeconds } });
    const send = f.transport.postEmpty.getMockImplementation()!;
    const stage = (route: { path: string }) => route.path.endsWith('/manifest/request') === (kind === 'catalog');
    const posts = () => f.transport.postEmpty.mock.calls.filter(([route]) => stage(route)).length;
    const refused = new BlinkHttpError('Synthetic refusal', status, '', 'https://rest-u000.immedia-semi.com/api/v1/example', 'POST');
    f.transport.postEmpty.mockImplementation(async (route, options) => {
      if (stage(route) && posts() <= cooldowns.length) throw refused;
      return send(route, options);
    });

    // A journal rename is readable before its directory sync returns. Wait for
    // the full write before moving the fake clock across the local write budget.
    const write = secureJson.writeOwnerOnlyJsonFile;
    let settledAttempt = 0;
    const writes = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (filename, value) => {
      await write(filename, value);
      const { core } = value as NativeRecordingRuntimeState;
      if (!core?.operation && core?.queue[0]) settledAttempt = core.queue[0].attempts;
    });
    try {
      await f.push();
      await jest.advanceTimersByTimeAsync(60_000);
      for (const [index, multiplier] of cooldowns.entries()) {
        const attempt = index + 1;
        await until(() => settledAttempt === attempt);
        const saved = await f.state(), delay = multiplier * 60_000;
        expect(posts()).toBe(attempt);
        expect(saved.refusedUntil['20:30']).toBe(Date.now() + delay);
        expect(saved.nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished',
          result: { status: 'failed', reason: 'refused', httpStatus: status } });
        await jest.advanceTimersByTimeAsync(delay - 1);
        expect(posts()).toBe(attempt);
        expect(f.transport.downloadMedia).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
      }
      await until(() => f.events.includes('offered'));
      expect(posts()).toBe(cooldowns.length + 1);
      expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    } finally {
      writes.mockRestore();
    }
  });

  it('backs off a completed busy clip command and acquires a later command after the cooldown', async () => {
    const f = await setup();
    const send = f.transport.postEmpty.getMockImplementation()!;
    f.transport.postEmpty.mockImplementationOnce(send).mockImplementationOnce(async (route, options) => {
      const accepted = await send(route, options);
      f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 1, status_code: 520 });
      return accepted;
    });

    await f.push();
    await jest.advanceTimersByTimeAsync(60_000);
    await until(async () => f.events.includes('download-command-busy') && !(await f.state()).core?.operation);
    const saved = await f.state(), finished = saved.nativeByModule['20:30'].state.operation;
    expect(finished).toMatchObject({ phase: 'finished', result: { status: 'failed', reason: 'command-failed', remoteStatus: 1, busy: true } });
    expect(saved.refusedUntil['20:30']).toBe(Date.now() + 60_000);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    expect(f.transport.downloadMedia).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(59_999);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(3);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect((await f.state()).nativeByModule['20:30'].state.operation?.commandId).not.toBe(finished?.commandId);
  });

  it('cancels queued work when HomeKit permission is revoked and never replays it after re-enabling', async () => {
    const f = await setup(); await f.push();
    f.delegate.updateCameraActive(false);
    await until(async () => (await f.state()).core?.queue.length === 0);
    f.delegate.updateCameraActive(true);
    await f.runtime.retryConnection();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalled();
    await f.push(f.notification('fresh-motion')); f.media[0].created_at = new Date(Date.now()).toISOString();
    await jest.advanceTimersByTimeAsync(60_000); await until(() => f.events.includes('offered'));
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
  });

  it('fences late local preparation after a permission change while keeping provider work already terminal', async () => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockReturnValue(pending.promise);
    const f = await setup({ prepare }); await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => prepare.mock.calls.length === 1);
    expect((await f.state()).nativeByModule['20:30'].state.operation?.phase).toBe('finished');
    f.delegate.updateRecordingActive(false); f.delegate.updateRecordingActive(true);
    const value = prepared(configuration(), false); pending.resolve(value);
    await until(() => value.disposed);
    expect(f.readyMotion).not.toHaveBeenCalledWith(true); expect(f.events).not.toContain('offered');
  });

  it('discards pre-restart queued jobs and owned old downloads while preserving unknown files', async () => {
    const f = await setup(); await f.push(); await f.runtime.stop();
    const saved = await f.state(), bytes = Buffer.from('prior permission period'), reference = path.join(f.runtime.cacheDirectory, 'old-owned.mp4');
    await fs.writeFile(reference, bytes, { mode: 0o600 });
    await fs.writeFile(path.join(f.runtime.cacheDirectory, 'unknown.mp4'), 'preserve');
    await fs.writeFile(path.join(f.runtime.cacheDirectory, '.DS_Store'), 'preserve');
    saved.downloads.push({ reference, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), identity: 'old', capturedAt: new Date().toISOString(),
      moduleId: '20:30', cameraId: 'camera:40', jobId: 'old', policyEpoch: 0, cameraGeneration: 0 });
    await writeOwnerOnlyJsonFile(path.join(f.runtime.directory, 'state.json'), saved);
    const restored = await setup(); await jest.advanceTimersByTimeAsync(120_000);
    expect(restored.transport.postEmpty).not.toHaveBeenCalled(); expect(restored.readyMotion).not.toHaveBeenCalledWith(true);
    await expect(fs.stat(reference)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(restored.runtime.cacheDirectory, 'unknown.mp4'), 'utf8')).toBe('preserve');
    expect(await fs.readFile(path.join(restored.runtime.cacheDirectory, '.DS_Store'), 'utf8')).toBe('preserve');
  });

  it('cancels the genuine prior permission-period queue on startup after lowering its admission limit', async () => {
    const f = await setup({ secondCamera: true, config: { maxQueuedJobs: 4 } });
    await f.push();
    await f.push(f.notification('second-camera', { camera: '41' }));
    await f.runtime.stop();
    const checkpoint = await f.state();
    expect(checkpoint.core?.queue).toHaveLength(2);

    const restored = await setup({ secondCamera: true, config: { maxQueuedJobs: 1 } });
    const recovered = await restored.state();
    expect(recovered.core?.queue).toEqual([]);
    expect(recovered.core?.rememberedEvents).toEqual(checkpoint.core?.rememberedEvents);
    expect(restored.transport.postEmpty).not.toHaveBeenCalled();
  });

  it.each([1, 4])('restores the downloads journal with a queue limit of one after running at %i', async maxQueuedJobs => {
    const held = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>()
      .mockReturnValue(held.promise);
    const f = await setup({ prepare, secondCamera: true, config: { initialDelaySeconds: 0, maxQueuedJobs } });
    let checkpoint: NativeRecordingRuntimeState;
    let files: { reference: string; contents: Buffer }[];
    try {
      f.media.push({ ...f.media[0], id: 102, device_name: 'Corner native name',
        media: '/api/v1/accounts/10/networks/20/sync_modules/30/local_storage/manifest/91/clip/request/102/' });
      await f.push();
      await until(async () => prepare.mock.calls.length === 1 && !(await f.state()).core?.operation);
      await f.push(f.notification('second-camera', { camera: '41' }));
      await until(async () => {
        const state = await f.state();
        return state.downloads.length === 2 && !state.core?.operation;
      });
      checkpoint = await f.state();
      files = await Promise.all(checkpoint.downloads.map(async ({ reference }) => ({ reference, contents: await fs.readFile(reference) })));
    } finally {
      const stopping = f.runtime.stop();
      held.resolve(prepared(configuration(), false));
      await stopping;
    }
    // Restore the journal and files as they existed before the first conversion completed.
    for (const file of files) await fs.writeFile(file.reference, file.contents, { mode: 0o600 });
    await writeOwnerOnlyJsonFile(path.join(f.runtime.directory, 'state.json'), checkpoint);

    const restored = await setup({ secondCamera: true, config: { initialDelaySeconds: 0, maxQueuedJobs: 1 } });
    const recovered = await restored.state();
    expect(recovered.downloads).toEqual([]);
    expect(recovered.consumed).toEqual(checkpoint.consumed);
    expect(recovered.nativeByModule).toEqual(checkpoint.nativeByModule);
    expect(restored.transport.postEmpty).not.toHaveBeenCalled();
    expect(restored.prepare).not.toHaveBeenCalled();
    for (const file of files) await expect(fs.stat(file.reference)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['before-result', 'before-download-index'] as const)('reclaims the %s crash window and resumes recording at the minimum cache capacity', async crashWindow => {
    const config = { maxCachedBytes: 32 * 1024 * 1024 }, f = await setup({ config }), pending = deferred<NativeStoredMedia>();
    let promoted: NativeStoredMedia | undefined, partial = '';
    f.transport.downloadMedia.mockImplementationOnce(async () => {
      const id = randomUUID(), reference = path.join(f.runtime.cacheDirectory, `native-${id}.mp4`), bytes = Buffer.from('promoted before process exit');
      await fs.writeFile(reference, bytes, { mode: 0o600 });
      partial = path.join(f.runtime.cacheDirectory, `.native-${id}.partial`); await fs.link(reference, partial);
      promoted = { reference, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      return pending.promise;
    });
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(() => !!promoted);
    const checkpoint = await f.state(), operation = checkpoint.nativeByModule['20:30'].state.operation!;
    expect(operation.phase).toBe('prepared'); expect(checkpoint.downloads).toEqual([]);
    await f.runtime.stop(); pending.resolve(promoted!);
    if (crashWindow === 'before-download-index') { operation.phase = 'finished'; operation.result = { status: 'ready', value: promoted! }; }
    await writeOwnerOnlyJsonFile(path.join(f.runtime.directory, 'state.json'), checkpoint);
    await fs.writeFile(path.join(f.runtime.cacheDirectory, '.DS_Store'), 'preserve');
    const recovered = await setup({ config });
    await expect(fs.stat(promoted!.reference)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(partial)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(recovered.runtime.cacheDirectory, '.DS_Store'), 'utf8')).toBe('preserve');
    expect(recovered.transport.postEmpty).not.toHaveBeenCalled(); expect(recovered.transport.getJson).not.toHaveBeenCalled();
    expect(recovered.prepare).not.toHaveBeenCalled();
    const retained = (await recovered.state()).nativeByModule['20:30'].state.operation!;
    expect(retained.commandId).toBe(operation.commandId); expect(retained.phase).toBe('finished');
    if (crashWindow === 'before-download-index') expect(retained.result).toEqual(operation.result);
    else expect(retained.result).toMatchObject({ status: 'failed', reason: 'discarded' });
    await recovered.push(recovered.notification('fresh-after-crash')); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => recovered.events.includes('offered'));
    expect(recovered.transport.downloadMedia).toHaveBeenCalledTimes(1); expect(recovered.prepare).toHaveBeenCalledTimes(1);
  });

  it('reclaims generated cache remnants while preserving an unknown remote obligation', async () => {
    const f = await setup(); f.transport.postEmpty.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); await until(async () => (await f.state()).core?.operation?.status === 'unresolved');
    await f.runtime.stop(); const before = (await f.state()).nativeByModule['20:30'];
    const reference = path.join(f.runtime.cacheDirectory, `native-${randomUUID()}.mp4`);
    await fs.writeFile(reference, 'orphan from an earlier local permission period', { mode: 0o600 });
    const recovered = await setup();
    await expect(fs.stat(reference)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await recovered.state()).nativeByModule['20:30']).toEqual(before);
    expect(recovered.transport.postEmpty).not.toHaveBeenCalled(); expect(recovered.transport.getJson).not.toHaveBeenCalled();
  });

  itIfPosix('refuses generated-looking symlinks instead of deleting their target or treating them as an owned orphan', async () => {
    const f = await setup(); await f.runtime.stop();
    const outside = path.join(root, 'preserved.mp4'), reference = path.join(f.runtime.cacheDirectory, `native-${randomUUID()}.mp4`);
    await fs.writeFile(outside, 'preserve', { mode: 0o600 }); await fs.symlink(outside, reference);
    await expect(setup()).rejects.toThrow('Recording cache identity changed');
    expect(await fs.readFile(outside, 'utf8')).toBe('preserve'); expect((await fs.lstat(reference)).isSymbolicLink()).toBe(true);
  });

  it('preserves concurrent push, core, module, and ordinary ownership saves in one account state', async () => {
    const f = await setup(); await f.push();
    const push: FcmReceiverState = { version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['saved-push'] };
    const ordinary: BlinkRemoteOperationOwnership = { stateCommand: { reservationId: 'ordinary', accountId: 10, networkId: 20,
      kind: 'arm', phase: 'unresolved', commandId: 70, statusReads: 1 } };
    await Promise.all([f.source.saveState(push), f.remoteSave(ordinary), jest.advanceTimersByTimeAsync(60_000)]);
    await until(() => f.events.includes('offered'));
    const saved = await f.state();
    expect(saved.push?.persistentIds).toEqual(['saved-push']);
    expect(saved.remoteOperations).toEqual(ordinary);
    expect(saved.nativeByModule['20:30'].state.operation?.phase).toBe('finished');
    expect(saved.core?.rememberedEvents).toHaveLength(1);
  });

  it('rejects foreign source scope, aborted handoff, and binding after cached client identity changes', async () => {
    const f = await setup(), message = f.notification();
    await f.push({ ...message, scope: { ...scope, clientId: 12 } });
    const controller = new globalThis.AbortController(); controller.abort(); await f.source.onNotification(message, controller.signal);
    expect(f.publicMotion).not.toHaveBeenCalled();
    f.client.getCachedIdentity.mockReturnValue({ ...scope, clientId: 12, sharedTier: 'u001' });
    await expect(f.source.bindOwnedClientToken('opaque-owned-token', new globalThis.AbortController().signal)).rejects.toThrow('scope changed');
    expect(f.client.registerMotionNotificationKey).not.toHaveBeenCalled();
    await f.push(); await jest.advanceTimersByTimeAsync(60_000); expect(f.transport.postEmpty).not.toHaveBeenCalled();
  });

  it('waits for cancellation of local preparation and cleanup before shutdown completes', async () => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockReturnValue(pending.promise);
    const f = await setup({ prepare }); await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => prepare.mock.calls.length === 1);
    const stopping = f.runtime.stop(), value = prepared(configuration(), false); pending.resolve(value); await stopping;
    expect(value.disposed).toBe(true); expect(f.events).not.toContain('offered');
    expect((await f.state()).downloads).toEqual([]);
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  });

  it.each(['preparing', 'ready', 'streaming'] as const)('fences an old-account local clip after scope changes while %s', async phase => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockReturnValue(pending.promise);
    const f = await setup(phase === 'preparing' ? { prepare } : {});
    await f.push(); await jest.advanceTimersByTimeAsync(60000);
    if (phase === 'preparing') {
      await until(() => prepare.mock.calls.length === 1);
      f.client.getCachedIdentity.mockReturnValue({ ...scope, accountId: 42, clientId: 100, sharedTier: 'u001' });
      const value = prepared(configuration(), false); pending.resolve(value);
      await until(() => f.events.includes('offered') || f.events.includes('delivery-not-offered-policy-changed'));
      expect(f.events).not.toContain('offered');
      expect(f.readyMotion).not.toHaveBeenCalledWith(true);
      expect(value.disposed).toBe(true);
    } else {
      await until(() => f.events.includes('offered'));
      const stream = f.delegate.handleRecordingStreamRequest(52);
      if (phase === 'streaming') expect((await stream.next()).value?.isLast).toBe(false);
      f.client.getCachedIdentity.mockReturnValue({ ...scope, accountId: 42, clientId: 100, sharedTier: 'u001' });
      await expect(stream.next()).rejects.toThrow();
      expect(f.delegate.snapshot().bytes).toBe(0);
      expect(f.readyMotion).toHaveBeenLastCalledWith(false);
    }
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  });

  it.each(['preparing', 'ready'] as const)('keeps permitted local media deliverable after an unrelated journal failure while %s', async phase => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockReturnValue(pending.promise);
    const f = await setup(phase === 'preparing' ? { prepare } : {});
    await f.push(); await jest.advanceTimersByTimeAsync(60000);
    if (phase === 'preparing') await until(() => prepare.mock.calls.length === 1);
    else await until(() => f.events.includes('offered'));
    const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockRejectedValueOnce(new Error('unrelated journal fault'));
    try {
      await expect(f.remoteSave({})).rejects.toThrow('unrelated journal fault');
      if (phase === 'preparing') pending.resolve(prepared(configuration(), false));
      await until(() => f.events.includes('offered'));
      const stream = f.delegate.handleRecordingStreamRequest(53);
      expect((await stream.next()).value?.isLast).toBe(false);
      expect((await stream.next()).value?.isLast).toBe(true);
      await stream.next(); f.delegate.acknowledgeStream(53);
      await f.runtime.retryConnection();
      expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
    } finally { pending.resolve(prepared(configuration(), false)); saving.mockRestore(); }
  });

  it('drains policy-triggered asset cleanup before releasing the old runtime writer', async () => {
    const pending = deferred<PreparedNativeRecording>(), gate = deferred<void>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockReturnValue(pending.promise);
    const f = await setup({ prepare }); await f.push(); await jest.advanceTimersByTimeAsync(60_000);
    await until(() => prepare.mock.calls.length === 1);
    const reference = (await f.state()).downloads[0].reference, open = fs.open.bind(fs);
    let held = false;
    const reading = jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (!held && args[0] === reference) { held = true; await gate.promise; }
      return open(...args);
    });
    try {
      f.delegate.updateCameraActive(false); await until(() => held);
      let stopped = false; const stopping = f.runtime.stop().then(() => { stopped = true; });
      pending.resolve(prepared(configuration(), false));
      await until(async () => (await f.state()).downloads.length === 0);
      expect(stopped).toBe(false); expect(f.releaseOwnership).not.toHaveBeenCalled();
      gate.resolve(); await stopping;
      expect(f.releaseOwnership).toHaveBeenCalledTimes(1);
      const checkpoint = await fs.readFile(path.join(f.runtime.directory, 'state.json'));
      await f.runtime.policyChanged('camera:40', f.delegate.policy);
      expect(await fs.readFile(path.join(f.runtime.directory, 'state.json'))).toEqual(checkpoint);
    } finally { gate.resolve(); reading.mockRestore(); }
  });

  it('stops acquisition and local delivery even if the isolated receiver reports a stop failure', async () => {
    const f = await setup(); await f.push(); f.stopSource.mockRejectedValueOnce(new Error('Receiver stop failed'));
    await expect(f.runtime.stop()).rejects.toThrow('Receiver stop failed'); runtimes = runtimes.filter(runtime => runtime !== f.runtime);
    expect(f.releaseOwnership).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.delegate.policy.allowed).toBe(true);
    expect(f.delegate.snapshot().state).toBe('idle');
    expect(f.readyMotion).not.toHaveBeenCalledWith(true);
  });

  it('preserves accepted and terminal command writes while SDK ownership drains at shutdown', async () => {
    const f = await setup(), gate = deferred<void>();
    f.releaseOwnership.mockImplementationOnce(async () => {
      await gate.promise;
      await f.remoteSave({ stateCommand: { reservationId: 'arm-draining', accountId: 10, networkId: 20,
        kind: 'arm', commandId: 707, phase: 'accepted', statusReads: 0, expiresAt: Date.now() + 120000 } });
      await f.remoteSave({});
    });
    const stopping = f.runtime.stop();
    const stopped = expect(stopping).resolves.toBeUndefined();
    try {
      await until(() => f.releaseOwnership.mock.calls.length === 1);
      const releasedBeforeDrain = f.runtime.localWriterReleased;
      gate.resolve(); await stopped;
      expect(releasedBeforeDrain).toBe(false);
      expect((await f.state()).remoteOperations).toEqual({});
      expect(f.runtime.localWriterReleased).toBe(true);
      expect(f.events).not.toContain('persistence-faulted');
      const replacement = await f.rebind();
      expect(replacement.localWriterReleased).toBe(false);
    } finally { gate.resolve(); }
  });

  it('recovers native recording on explicit retry after a transient journal failure', async () => {
    const f = await setup();
    const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockRejectedValueOnce(new Error('temporary disk failure'));
    await expect(f.remoteSave({})).rejects.toThrow('temporary disk failure');
    saving.mockRestore();
    await f.push(); expect(f.transport.postEmpty).not.toHaveBeenCalled();
    await f.runtime.retryConnection();
    expect(f.events).toContain('persistence-recovered');
    await f.push(f.notification('fresh-after-disk-recovery'));
    await jest.advanceTimersByTimeAsync(60000); await until(() => f.events.includes('offered'));
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  });

  it.each(['queued', 'persisting-intent', 'permission-revoked'] as const)(
    'retains accepted motion through held persistence recovery: %s', async phase => {
      const f = await setup({ config: { maxRetries: 0 } }), intent = deferred<void>(), recovery = deferred<void>();
      const write = secureJson.writeOwnerOnlyJsonFile;
      let heldIntent = false, recovering = false;
      const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (...args) => {
        if (phase === 'persisting-intent' && !heldIntent && (args[1] as NativeRecordingRuntimeState).core?.operation?.status === 'active') {
          heldIntent = true; await intent.promise;
        }
        return write(...args);
      });
      f.client.retryRemoteOperationPersistence.mockImplementationOnce(async () => { recovering = true; await recovery.promise; });
      try {
        await f.push(f.notification('accepted-before-fault'));
        if (phase === 'persisting-intent') {
          await jest.advanceTimersByTimeAsync(60000); await until(() => heldIntent);
        }
        saving.mockRejectedValueOnce(new Error('temporary unrelated journal failure'));
        const failed = expect(f.remoteSave({})).rejects.toThrow('temporary unrelated journal failure');
        intent.resolve(); await failed;
        const retry = f.runtime.retryConnection();
        await until(() => recovering);
        if (phase === 'permission-revoked') f.delegate.updateCameraActive(false);
        await jest.advanceTimersByTimeAsync(60000);
        expect(f.transport.postEmpty).not.toHaveBeenCalled();
        expect(f.events).not.toContain('persistence-recovered');
        recovery.resolve(); await retry;
        if (phase === 'permission-revoked') {
          await jest.advanceTimersByTimeAsync(60000);
          expect(f.transport.postEmpty).not.toHaveBeenCalled();
          expect(f.events).toContain('job-cancelled');
          expect((await f.state()).core?.queue).toEqual([]);
        } else {
          await jest.advanceTimersByTimeAsync(1000);
          await until(() => f.events.includes('offered'));
          expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
          expect(f.events).not.toContain('job-cancelled');
          expect((await f.state()).core?.rememberedEvents).toContain(JSON.stringify(['20:30', 'camera:40', 'accepted-before-fault']));
        }
      } finally { intent.resolve(); recovery.resolve(); saving.mockRestore(); }
    });

  it.each(['success', 'recovery-write-failed', 'stop-during-flush'] as const)(
    'serializes recovery composite state with concurrent ownership saves: %s', async mode => {
      const f = await setup(), disk = deferred<void>(), flush = deferred<void>();
      const write = secureJson.writeOwnerOnlyJsonFile;
      let holdRecovery = false, held = false, flushing = false;
      const eventId = 'newer-than-last-committed-state';
      const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (...args) => {
        if (holdRecovery && !held && (args[1] as NativeRecordingRuntimeState).core?.queue.some(job => job.observation.eventId === eventId)) {
          held = true; await disk.promise;
        }
        return write(...args);
      });
      f.client.retryRemoteOperationPersistence.mockImplementationOnce(async () => { flushing = true; await flush.promise; });
      try {
        await f.source.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['old-checkpoint'] });
        saving.mockRejectedValueOnce(new Error('new motion was not committed'));
        await expect(f.push(f.notification(eventId))).rejects.toThrow('new motion was not committed');
        if (mode === 'recovery-write-failed') {
          saving.mockRejectedValueOnce(new Error('recovery disk write failed'));
          await expect(f.runtime.retryConnection()).rejects.toThrow('recovery disk write failed');
          expect(f.events).not.toContain('persistence-recovered');
        }
        holdRecovery = true;
        const retry = f.runtime.retryConnection(); await until(() => held);
        const owner: BlinkRemoteOperationOwnership = { stateCommand: { reservationId: 'concurrent-sdk-owner', accountId: 10,
          networkId: 20, kind: 'arm', phase: 'unresolved', statusReads: 0, expiresAt: Date.now() + 120000 } };
        const concurrent = f.remoteSave(owner);
        disk.resolve(); await until(() => flushing); await concurrent;
        const recovered = await f.state();
        expect(recovered.core?.queue.map(job => job.observation.eventId)).toEqual([eventId]);
        expect(recovered.remoteOperations).toEqual(owner);
        await f.source.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['new-checkpoint'] });
        expect((await f.state()).core?.queue.map(job => job.observation.eventId)).toEqual([eventId]);
        expect((await f.state()).remoteOperations).toEqual(owner);
        expect(f.events).not.toContain('persistence-recovered');
        let stopping: Promise<void> | undefined;
        if (mode === 'stop-during-flush') {
          stopping = f.runtime.stop();
          expect(f.runtime.localWriterReleased).toBe(false);
        }
        flush.resolve(); await retry; await stopping;
        expect((await f.state()).push?.persistentIds).toEqual(['new-checkpoint']);
        expect(f.transport.postEmpty).not.toHaveBeenCalled();
        if (stopping) expect(f.runtime.localWriterReleased).toBe(true);
      } finally { disk.resolve(); flush.resolve(); saving.mockRestore(); }
    });

  it.each(['concurrent-core-save', 'initial-owner-intent'] as const)(
    'recovers an unsent accepted job after %s persistence failure without losing permission', async phase => {
      const f = await setup({ config: { maxRetries: 0 } }), intent = deferred<void>();
      const write = secureJson.writeOwnerOnlyJsonFile;
      let held = false, failedOwner = false;
      const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (...args) => {
        const state = args[1] as NativeRecordingRuntimeState;
        if (phase === 'concurrent-core-save' && !held && state.core?.operation?.status === 'active'
          && state.catalogStartedAt['20:30'] === undefined) { held = true; await intent.promise; }
        if (phase === 'initial-owner-intent' && !failedOwner && state.nativeByModule?.['20:30']?.state.operation?.phase === 'intent') {
          failedOwner = true; throw new Error('initial owner intent disk failure');
        }
        return write(...args);
      });
      try {
        await f.push(f.notification('must-survive-storage-health-fault'));
        await jest.advanceTimersByTimeAsync(60000);
        if (phase === 'concurrent-core-save') {
          await until(() => held);
          const queued = f.push(f.notification('later-job'));
          saving.mockRejectedValueOnce(new Error('concurrent coordinator disk failure'));
          const rejected = expect(queued).rejects.toThrow('concurrent coordinator disk failure');
          intent.resolve(); await rejected;
        } else await until(() => failedOwner);
        await until(() => f.events.includes('persistence-faulted'));
        expect(f.transport.postEmpty).not.toHaveBeenCalled();
        await f.runtime.retryConnection();
        await jest.advanceTimersByTimeAsync(phase === 'initial-owner-intent' ? 60000 : 5000);
        await until(() => f.events.includes('offered'));
        expect(f.events).not.toContain('job-cancelled');
        expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
        expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
      } finally { intent.resolve(); saving.mockRestore(); }
    });

  it('keeps every durable core snapshot monotonic when local delivery faults during queued observations and recovery', async () => {
    const f = await setup(), offer = deferred<void>(), disk = deferred<void>(), flush = deferred<void>();
    const offering = jest.spyOn(f.delegate, 'offerDownloaded').mockImplementationOnce(async () => {
      await offer.promise; throw new Error('local delivery failed independently of journal');
    });
    const write = secureJson.writeOwnerOnlyJsonFile, ids = ['queued-A', 'queued-B', 'queued-C'];
    const writes: string[][] = [];
    let held = false, flushing = false;
    const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (...args) => {
      const queued = (args[1] as NativeRecordingRuntimeState).core?.queue.map(job => job.observation.eventId).filter(id => ids.includes(id)) ?? [];
      if (queued.length && !held) { held = true; await disk.promise; }
      await write(...args);
      if (held) writes.push(queued);
    });
    f.client.retryRemoteOperationPersistence.mockImplementationOnce(async () => { flushing = true; await flush.promise; });
    try {
      await f.push(); await jest.advanceTimersByTimeAsync(60000);
      await until(async () => offering.mock.calls.length === 1 && (await f.state()).core?.queue.length === 0);
      const a = f.push(f.notification(ids[0])); await until(() => held);
      const b = f.push(f.notification(ids[1])), c = f.push(f.notification(ids[2]));
      offer.resolve(); await until(() => f.events.includes('local-delivery-faulted'));
      const retry = f.runtime.retryConnection();
      disk.resolve(); await until(() => flushing); await Promise.all([a, b, c]);
      for (let index = 1; index < writes.length; index++) {
        expect(writes[index]).toEqual(expect.arrayContaining(writes[index - 1]));
      }
      expect(writes.at(-1)).toEqual(ids);
      expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
      flush.resolve(); await retry;
      expect((await f.state()).core?.queue.map(job => job.observation.eventId)).toEqual(ids);
    } finally { offer.resolve(); disk.resolve(); flush.resolve(); saving.mockRestore(); offering.mockRestore(); }
  });

  it.each(['intent-save', 'accepted-save', 'permission-revoked'] as const)(
    'recovers a clip persistence fault using its dispatch proof: %s', async phase => {
      const f = await setup({ config: { maxRetries: 0 } }), write = secureJson.writeOwnerOnlyJsonFile;
      let failed = false;
      const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (...args) => {
        const operation = (args[1] as NativeRecordingRuntimeState).nativeByModule?.['20:30']?.state.operation;
        if (!failed && operation?.kind === 'clip' && operation.phase === (phase === 'accepted-save' ? 'accepted' : 'intent')) {
          failed = true; throw new Error('clip ownership journal failure');
        }
        return write(...args);
      });
      try {
        await f.push(f.notification('clip-job-must-survive'));
        await jest.advanceTimersByTimeAsync(60000);
        await until(() => failed && f.events.includes('persistence-faulted'));
        const postCount = f.transport.postEmpty.mock.calls.length;
        expect(postCount).toBe(phase === 'accepted-save' ? 2 : 1);
        await f.runtime.retryConnection();
        if (phase === 'permission-revoked') {
          f.delegate.updateCameraActive(false);
          await until(() => f.events.includes('job-cancelled'));
        }
        await jest.advanceTimersByTimeAsync(5000);
        if (phase === 'intent-save') {
          await until(() => f.events.includes('offered'));
          expect(f.events).not.toContain('job-cancelled');
          expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
          expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
        } else {
          expect(f.transport.postEmpty).toHaveBeenCalledTimes(postCount);
          expect(f.transport.downloadMedia).not.toHaveBeenCalled();
          expect(f.events).not.toContain('offered');
          if (phase === 'accepted-save') {
            expect((await f.state()).core?.operation?.status).toBe('unresolved');
            expect((await f.state()).core?.queue[0].attempts).toBe(1);
          } else expect((await f.state()).core?.queue).toEqual([]);
        }
        expect(f.transport.postEmpty.mock.calls.filter(([route]) => route.path.endsWith('/manifest/request'))).toHaveLength(1);
        expect(f.transport.postEmpty.mock.calls.filter(([route]) => route.path.includes('/clip/request/')))
          .toHaveLength(phase === 'permission-revoked' ? 0 : 1);
      } finally { saving.mockRestore(); }
    });

  it.each(['before-save', 'after-save'] as const)('reconciles a clip index write failure %s without replaying acquisition', async failure => {
    const f = await setup({ config: { initialDelaySeconds: 0, maxCachedBytes: 32 * 1024 * 1024 } });
    const write = secureJson.writeOwnerOnlyJsonFile, held = deferred<PreparedNativeRecording>();
    f.prepare.mockReturnValueOnce(held.promise);
    let reference: string | undefined;
    const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (filename, value) => {
      const candidate = (value as NativeRecordingRuntimeState).downloads?.[0];
      if (reference || !candidate) return write(filename, value);
      reference = candidate.reference;
      if (failure === 'after-save') await write(filename, value);
      throw new Error('clip index acknowledgment failed');
    });
    try {
      await f.push();
      await until(() => f.events.includes('acquisition-faulted'));
      expect(reference).toBeDefined();
      expect((await fs.stat(reference!)).isFile()).toBe(true);
      expect(f.prepare).not.toHaveBeenCalled();
      expect((await f.state()).downloads).toHaveLength(failure === 'after-save' ? 1 : 0);

      await f.runtime.retryConnection();
      if (failure === 'after-save') {
        await until(() => f.prepare.mock.calls.length === 1);
        expect((await f.state()).downloads[0]?.reference).toBe(reference);
        expect((await fs.stat(reference!)).isFile()).toBe(true);
        held.resolve(prepared(configuration(), false));
        await until(() => f.delegate.snapshot().state === 'ready');
        await acknowledgeClip(f.delegate);
        await until(async () => (await f.state()).downloads.length === 0);
        expect(f.prepare).toHaveBeenCalledTimes(1);
      } else {
        expect(f.prepare).not.toHaveBeenCalled();
        expect((await f.state()).downloads).toEqual([]);
      }
      await expect(fs.stat(reference!)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await f.state()).nativeByModule['20:30'].state.operation).toMatchObject({ phase: 'finished', result: { status: 'ready' } });
      expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
      expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    } finally { held.resolve(prepared(configuration(), false)); saving.mockRestore(); }
  });

  it.each(['failed-save', 'committed-new-scope', 'permission-revoked', 'stopped'] as const)(
    'uses committed auth authority while a real candidate save is pending: %s', async phase => {
      const f = await setup({ start: false, config: { maxRetries: 0 } }); await f.runtime.stop();
      const persist = deferred<void>(), response = deferred<void>();
      let saving = false, settled = false, candidate: Promise<void> = Promise.resolve();
      const api = new BlinkApi({ email: '', password: '', hardwareId: 'committed-auth-runtime', tier: scope.tier, sharedTier: scope.tier,
        authStorage: { load: async () => null, clear: async () => undefined, save: async () => {
          saving = true; await persist.promise;
          if (phase !== 'committed-new-scope') throw new Error('candidate auth save failed');
        } } });
      const auth = (api as unknown as { auth: BlinkAuth }).auth;
      auth.setAccountMetadata({ accountId: 10, clientId: 11, tier: scope.tier });
      const tokens = auth as unknown as { accessToken: string; refreshToken: string; tokenExpiry: Date;
        captureTokensUnlocked(body: { access_token: string; refresh_token: string; expires_in: number; client_id: number }, header: null): Promise<void> };
      tokens.accessToken = 'fixture-committed-token'; tokens.refreshToken = 'fixture-committed-refresh';
      tokens.tokenExpiry = new Date(Date.now() + 3600000);
      jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
      const admissions = jest.spyOn(api, 'withNativeStorageAdmission');
      const originalFetch = globalThis.fetch;
      let runtime: NativeRecordingRuntime | undefined;
      globalThis.fetch = jest.fn().mockImplementation(async (url: string, request: RequestInit) => {
        if (request.method === 'POST') return new Response(JSON.stringify({ id: url.endsWith('/manifest/request') ? 101 : 303 }));
        if (url.endsWith('/commands/101')) return new Response(JSON.stringify({ complete: true, status: 0, commands: [{ id: 202 }] }));
        if (url.endsWith('/commands/303')) return new Response(JSON.stringify({ complete: true, status: 0 }));
        if (url.endsWith('/media/202')) {
          candidate = tokens.captureTokensUnlocked({ access_token: 'fixture-candidate-token', refresh_token: 'fixture-candidate-refresh',
            expires_in: 3600, client_id: 12 }, null).then(() => { settled = true; }, () => { settled = true; });
          await response.promise;
          return new Response(JSON.stringify({ manifest_id: 91, media: f.media, page_size: 1000, pagination_key: null }));
        }
        if (url.endsWith('/clip/request/101/')) return new Response(Buffer.from('offline native video bytes'));
        throw new Error('Unexpected offline auth-authority fixture route');
      });
      try {
        runtime = await f.rebind({ client: api });
        await f.push(f.notification('job-during-uncommitted-auth'));
        await jest.advanceTimersByTimeAsync(60000); await until(() => saving);
        expect(api.getCachedIdentity()).toMatchObject(scope);
        expect(auth.getAuthHeaders().Authorization).toBe('Bearer fixture-committed-token');
        expect(settled).toBe(false);
        if (phase === 'failed-save') {
          response.resolve();
          await until(() => admissions.mock.calls.length === 2);
          await jest.advanceTimersByTimeAsync(300);
          await until(() => f.events.includes('offered'));
          await until(async () => (await f.state()).core?.queue.length === 0);
          expect(settled).toBe(false);
          persist.resolve(); await candidate;
          expect(api.getCachedIdentity()).toMatchObject(scope);
          expect(f.events).not.toContain('job-cancelled');
          expect((await f.state()).core?.queue).toEqual([]);
        } else {
          const stopping = phase === 'stopped' ? runtime.stop() : undefined;
          if (phase === 'permission-revoked') f.delegate.updateCameraActive(false);
          persist.resolve(); await candidate;
          if (phase === 'committed-new-scope') expect(api.getCachedIdentity().clientId).toBe(12);
          response.resolve(); await stopping;
          if (phase !== 'stopped') await runtime.retryConnection();
          await until(async () => phase === 'stopped' || f.events.includes('job-cancelled') || (await f.state()).core?.queue.length === 0);
          expect(f.events).not.toContain('offered');
          expect((await f.state()).downloads).toEqual([]);
          if (stopping) expect(runtime.localWriterReleased).toBe(true);
        }
        const posts = jest.mocked(globalThis.fetch).mock.calls.filter(([, request]) => request?.method === 'POST');
        expect(posts.filter(([url]) => String(url).endsWith('/manifest/request'))).toHaveLength(1);
        expect(posts.filter(([url]) => !String(url).endsWith('/manifest/request'))).toHaveLength(phase === 'failed-save' ? 1 : 0);
      } finally { persist.resolve(); response.resolve(); await candidate; await runtime?.stop().catch(() => undefined); globalThis.fetch = originalFetch; }
    });

  it.each([false, true])('flushes latest real SDK ownership before recovering its journal (acknowledged: %s)', async acknowledged => {
    const api = new BlinkApi({ email: '', password: '', hardwareId: 'runtime-journal-recovery', tier: scope.tier });
    const auth = (api as unknown as { auth: BlinkAuth }).auth;
    auth.setAccountMetadata(scope);
    jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer fixture-auth' });
    const originalFetch = globalThis.fetch, write = secureJson.writeOwnerOnlyJsonFile;
    const events: string[] = [], recovered: NativeRecordingRuntimeState[] = [], motion = jest.fn();
    let source!: FcmEventSourceOptions, runtime!: NativeRecordingRuntime, failAll = false, failLatest = false;
    let filename = path.join(root, '.blink-native-recording', '10-11-u000', 'state.json');
    const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementation(async (location, state) => {
      if (location === filename && (failAll || (failLatest && (state as NativeRecordingRuntimeState).remoteOperations?.stateCommand))) {
        throw new Error('Remote ownership journal failure');
      }
      return write(location, state);
    });
    try {
      globalThis.fetch = jest.fn().mockImplementation(async (_url, request) => {
        if (request.method === 'POST' && acknowledged) return new Response(JSON.stringify({ id: 707 }));
        throw new OperationTimeoutError();
      });
      runtime = await NativeRecordingRuntime.create({ client: api, scope, storagePath: root,
        config: resolveNativeRecordingConfig(undefined), firebase: BLINK_FIREBASE_CLIENT, appVersion: '61.0', matchingDevices: [],
        report: event => {
          events.push(event);
          if (event === 'persistence-recovered') recovered.push(JSON.parse(readFileSync(filename, 'utf8')));
        }, devices: [{ binding: { accountId: 10, networkId: 20, providerId: 40, target: 'camera', cameraId: 'camera:40', nativeName: 'Entry' },
          settings: { exposeMotionDetected: true, homeKitSecureVideo: false }, motion, recording: () => undefined }],
        eventSourceFactory: input => { source = input; return { setDemand: jest.fn().mockResolvedValue(undefined),
          reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) }; } });
      filename = path.join(runtime.directory, 'state.json');
      runtimes.push(runtime); await runtime.start();
      await source.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['before-journal-fault'] });
      failAll = true;
      await expect(api.armNetwork(20)).rejects.toBeDefined();
      const owner = api.getRemoteOperationState().stateCommand!;
      expect(owner).toMatchObject({ kind: 'arm', phase: 'unresolved', ...(acknowledged ? { commandId: 707 } : {}) });
      expect(api.getRemoteOperationState().persistenceFailed).toBe(true);
      const notify = () => {
        const receivedAt = Date.now();
        return source.onNotification({ persistentMessageId: randomUUID(), scope, receivedAt, activatedAt: receivedAt,
          data: { category: 'motion', event_type: 'cam2sm_motion', camera: '40', target: 'camera', network: '20',
            created_at: new Date(receivedAt).toISOString() } }, new globalThis.AbortController().signal);
      };
      failAll = false; failLatest = true;
      await expect(runtime.retryConnection()).rejects.toBeDefined();
      expect(events).not.toContain('persistence-recovered');
      expect(api.getRemoteOperationState().persistenceFailed).toBe(true);
      await notify(); expect(motion).toHaveBeenCalledTimes(1); // A local acquisition fault cannot silence public motion.
      failLatest = false;
      jest.mocked(globalThis.fetch).mockResolvedValue(new Response(JSON.stringify({ complete: false, status: 0 })));
      await Promise.all([runtime.retryConnection(), runtime.retryConnection()]);
      expect(recovered).toHaveLength(1);
      expect(recovered[0].remoteOperations?.stateCommand).toEqual(owner);
      expect(api.getRemoteOperationState().persistenceFailed).toBe(false);
      expect(JSON.parse(await fs.readFile(filename, 'utf8')).remoteOperations.stateCommand).toEqual(api.getRemoteOperationState().stateCommand);
      expect(api.getRemoteOperationState().stateCommand?.expiresAt).toBe(owner.expiresAt);
      await expect(api.withNativeStorageAdmission('still-excluded', async () => 'unsafe', {},
        { accountId: 10, networkId: 20, syncModuleId: 30 })).rejects.toMatchObject({ dispatched: false });
      await notify(); expect(motion).toHaveBeenCalledTimes(2);
      expect(jest.mocked(globalThis.fetch).mock.calls.filter(([, request]) => request?.method === 'POST')).toHaveLength(1);
    } finally { failAll = false; failLatest = false; saving.mockRestore(); globalThis.fetch = originalFetch; }
  });

  it('bounds shutdown during a held journal write and serializes the late file replacement before a new runtime writes', async () => {
    const f = await setup(), gate = deferred<void>();
    const write = secureJson.writeOwnerOnlyJsonFile, realpath = fs.realpath.bind(fs), lstat = fs.lstat.bind(fs);
    let held = false, replacementResolvingRoot = false;
    const resolving = jest.spyOn(fs, 'realpath').mockImplementation(async location => {
      const resolved = await realpath(location);
      if (location === root) replacementResolvingRoot = true;
      return resolved;
    });
    const loading = jest.spyOn(fs, 'lstat').mockImplementation(location => lstat(location));
    const saving = jest.spyOn(secureJson, 'writeOwnerOnlyJsonFile').mockImplementationOnce(async (...args) => {
      held = true; await gate.promise; return write(...args);
    });
    try {
      const pending = f.remoteSave({});
      const pendingFailure = expect(pending).rejects.toBeInstanceOf(OperationTimeoutError);
      await until(() => held);
      const stopped = expect(f.runtime.stop()).rejects.toBeInstanceOf(OperationTimeoutError);
      await jest.advanceTimersByTimeAsync(120000); await pendingFailure; await stopped;
      expect(f.releaseOwnership).toHaveBeenCalledTimes(1);
      runtimes = runtimes.filter(runtime => runtime !== f.runtime);
      loading.mockClear();
      const blocked = expect(f.rebind()).rejects.toBeInstanceOf(OperationTimeoutError);
      await until(() => replacementResolvingRoot);
      await jest.advanceTimersByTimeAsync(120000); await blocked;
      expect(loading).not.toHaveBeenCalledWith(path.join(f.runtime.directory, 'state.json'));
      gate.resolve();
      let replacementSource!: FcmEventSourceOptions;
      await f.rebind({ eventSourceFactory: input => {
        replacementSource = input;
        return { setDemand: jest.fn().mockResolvedValue(undefined), reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) };
      } });
      await replacementSource.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['new-checkpoint'] });
      expect((await f.state()).push?.persistentIds).toEqual(['new-checkpoint']);
    } finally { gate.resolve(); saving.mockRestore(); resolving.mockRestore(); loading.mockRestore(); }
  });

  it('bootstraps and reloads Windows-shaped modes without POSIX identity or provider requests', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const uidDescriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
    const realLstat = fs.lstat.bind(fs), realOpen = fs.open.bind(fs);
    const windowsMode = <T extends { mode: number; isDirectory(): boolean }>(stat: T): T => {
      stat.mode = (stat.mode & ~0o777) | (stat.isDirectory() ? 0o777 : 0o666);
      return stat;
    };
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    Object.defineProperty(process, 'getuid', { configurable: true, writable: true, value: undefined });
    jest.spyOn(fs, 'lstat').mockImplementation(async location => windowsMode(await realLstat(location)));
    jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args), realStat = handle.stat.bind(handle);
      jest.spyOn(handle, 'stat').mockImplementation(async () => windowsMode(await realStat()));
      return handle;
    });
    try {
      const first = await setup({ hsv: false });
      await first.source.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: ['owned-checkpoint'] });
      await first.runtime.stop();
      const reloaded = await setup({ hsv: false });
      expect((await reloaded.state()).push?.persistentIds).toEqual(['owned-checkpoint']);
      expect(reloaded.setDemand).toHaveBeenCalledWith({ motionAccessory: true, hsv: false });
      for (const value of [first, reloaded]) {
        expect(value.transport.postEmpty).not.toHaveBeenCalled();
        expect(value.transport.getJson).not.toHaveBeenCalled();
        expect(value.transport.downloadMedia).not.toHaveBeenCalled();
        expect(value.client.registerMotionNotificationKey).not.toHaveBeenCalled();
      }
      await reloaded.runtime.stop();
    } finally {
      jest.restoreAllMocks();
      Object.defineProperty(process, 'platform', platformDescriptor);
      if (uidDescriptor) Object.defineProperty(process, 'getuid', uidDescriptor);
      else Reflect.deleteProperty(process, 'getuid');
    }
  });

  itIfPosix('still refuses non-private native directories on POSIX hosts', async () => {
    const directory = path.join(root, '.blink-native-recording');
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.chmod(directory, 0o755);
    await expect(setup({ hsv: false })).rejects.toThrow('Native recording directory must be private');
  });

  itIfPosix('still refuses non-private saved runtime state on POSIX hosts', async () => {
    const first = await setup({ hsv: false });
    await first.source.saveState({ version: 1, scope, firebase: BLINK_FIREBASE_CLIENT, persistentIds: [] });
    await first.runtime.stop();
    await fs.chmod(path.join(first.runtime.directory, 'state.json'), 0o644);
    await expect(setup({ hsv: false })).rejects.toThrow('Unsafe native recording state');
  });

});
