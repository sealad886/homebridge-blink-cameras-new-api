import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { API, Logger, PlatformConfig } from 'homebridge';
import { BlinkCamerasPlatform } from '../src/platform';
import { BlinkApi as BlinkApiConstructor } from '../src/blink-api';
import { BlinkApi } from '../src/blink-api/client';
import type { BlinkAuth } from '../src/blink-api/auth';
import { FcmEventSource, type FcmEventSourceOptions } from '../src/blink-api/fcm/source';
import { NativeRecordingRuntime, type NativeRecordingRuntimeState } from '../src/native-recording-runtime';
import type { BlinkHomescreen } from '../src/types';
import { createApi, createLogger, MockCharacteristic } from './helpers/homebridge';
import * as externalFfmpeg from '../src/accessories/external-ffmpeg';
import * as protectionWorker from '../src/accessories/protection-worker-artifact';

const resolveInstalledFfmpeg = externalFfmpeg.resolveExternalFfmpegPath;

jest.mock('../src/blink-api', () => ({ BlinkApi: jest.fn() }));
jest.mock('../src/blink-api/fcm/source');

const emptyHomescreen = (): BlinkHomescreen => ({
  account: { account_id: 10 }, networks: [{ id: 20, name: 'Home', armed: false }],
  sync_modules: [{ id: 30, network_id: 20, status: 'online' }], cameras: [], doorbells: [], owls: [],
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Platform did not finish discovery');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('platform native recording and ordinary command ownership', () => {
  let directory: string;
  let api: ReturnType<typeof createApi>;
  let client: BlinkApi;
  let source: { setDemand: jest.Mock; reconnect: jest.Mock; stop: jest.Mock };
  let createRuntime: jest.SpyInstance<ReturnType<typeof NativeRecordingRuntime.create>, Parameters<typeof NativeRecordingRuntime.create>>;

  beforeEach(async () => {
    jest.spyOn(externalFfmpeg, 'resolveExternalFfmpegPath').mockReturnValue('/fixture/ffmpeg');
    jest.spyOn(externalFfmpeg, 'probeExternalFfmpeg').mockResolvedValue({ version: '6.1' });
    jest.spyOn(protectionWorker, 'loadPackagedProtectionWorker').mockReturnValue('/fixture/protection');
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'blink-platform-policy-'));
    api = createApi();
    Object.assign(api, { user: { storagePath: () => directory } });
    client = new BlinkApi({ email: '', password: '', hardwareId: 'offline-platform', tier: 'u001', sharedTier: 'e001' });
    const internals = client as unknown as { auth: BlinkAuth; accountId: number };
    internals.accountId = 10;
    jest.spyOn(internals.auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(internals.auth, 'getPersistedTier').mockResolvedValue('u001');
    jest.spyOn(internals.auth, 'getAccountId').mockReturnValue(10);
    jest.spyOn(internals.auth, 'getClientId').mockReturnValue(11);
    jest.spyOn(internals.auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer offline-fixture' });
    jest.spyOn(client, 'login').mockResolvedValue(undefined);
    (BlinkApiConstructor as jest.Mock).mockImplementation(() => client);
    source = { setDemand: jest.fn().mockResolvedValue(undefined), reconnect: jest.fn().mockResolvedValue(undefined), stop: jest.fn().mockResolvedValue(undefined) };
    (FcmEventSource as jest.Mock).mockImplementation(() => source);
    createRuntime = jest.spyOn(NativeRecordingRuntime, 'create');
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external request'));
  });

  afterEach(async () => {
    api.emit('shutdown');
    for (const result of createRuntime.mock.results) {
      if (result.type === 'return') {
        const runtime = await (result.value as Promise<NativeRecordingRuntime>).catch(() => undefined);
        await runtime?.stop().catch(() => undefined);
      }
    }
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function launch(homescreen: BlinkHomescreen, config: PlatformConfig = { platform: 'BlinkCameras' }) {
    const log = createLogger();
    jest.spyOn(client, 'getHomescreen').mockResolvedValue(homescreen);
    const platform = new BlinkCamerasPlatform(log as unknown as Logger,
      { name: 'Blink', enableStreaming: false, persistAuth: false, exposeMotionDetected: false, ...config }, api as unknown as API);
    api.emit('didFinishLaunching');
    await waitFor(() => source.setDemand.mock.calls.length > 0 || log.error.mock.calls.length > 0);
    expect(log.error).not.toHaveBeenCalled();
    expect(platform.isOperational()).toBe(true);
    return platform;
  }

  function retryControl(platform: BlinkCamerasPlatform): MockCharacteristic {
    const accessory = platform.accessories.find(item => item.context.blinkConnectionRetry)!;
    return accessory.getServiceById(platform.Service.Switch, 'blink-connection-retry')!
      .getCharacteristic(platform.Characteristic.On) as unknown as MockCharacteristic;
  }

  it.each([
    ['PATH', undefined, 'missing', 'not found on the Homebridge service PATH'],
    ['override', '/private/EXECUTABLE_PATH_CANARY', 'missing', 'configured ffmpegPath'],
    ['old version', undefined, 'version', '6.1 or later is required'],
    ['incomplete build', undefined, 'capabilities', 'lacks required'],
  ] as const)('keeps controls and public motion available with unavailable FFmpeg (%s)', async (_kind, ffmpegPath, code, warning) => {
    if (code === 'missing') {
      // Exercise actual executable discovery with a PATH guaranteed to contain no FFmpeg.
      jest.mocked(externalFfmpeg.resolveExternalFfmpegPath).mockImplementation(configured => {
        const original = process.env.PATH;
        try { process.env.PATH = directory; return resolveInstalledFfmpeg(configured); }
        finally { process.env.PATH = original; }
      });
    } else jest.mocked(externalFfmpeg.probeExternalFfmpeg).mockRejectedValue(new externalFfmpeg.ExternalFfmpegSetupError(code));
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', ffmpegPath,
      enableStreaming: true, deviceSettingOverrides: [{ deviceIdentifier: 'camera:40', homeKitSecureVideo: true }], exposeMotionDetected: true });
    expect(platform.isOperational()).toBe(true);
    expect(platform.isMediaAvailable()).toBe(false);
    expect(source.setDemand).toHaveBeenLastCalledWith({ motionAccessory: true, hsv: false });
    expect(platform.log.warn).toHaveBeenCalledWith(expect.stringContaining(warning));
    const setupWarnings = jest.mocked(platform.log.warn).mock.calls.filter(([message]) => String(message).includes('ffmpegPath'));
    expect(setupWarnings).toHaveLength(1);
    for (const text of ['Install FFmpeg 6.1+', 'libx264', 'libopus', 'restart the Blink child bridge'])
      expect(setupWarnings[0][0]).toContain(text);
    expect(JSON.stringify(setupWarnings)).not.toContain('EXECUTABLE_PATH_CANARY');
    if (code === 'missing') expect(externalFfmpeg.probeExternalFfmpeg).not.toHaveBeenCalled();

    const consumer = createRuntime.mock.calls[0][0].devices[0];
    const motion = jest.spyOn(consumer, 'motion');
    const receivedAt = Date.now();
    const notification = { persistentMessageId: 'motion-without-media', scope: { accountId: 10, clientId: 11, tier: 'u001' },
      receivedAt, activatedAt: receivedAt, data: { category: 'motion', event_type: 'cloud_motion', camera: '40', target: 'camera', network: '20',
        created_at: new Date(receivedAt).toISOString() } };
    const fcmOptions = (FcmEventSource as jest.Mock).mock.calls[0][0] as FcmEventSourceOptions;
    await fcmOptions.onNotification(notification, new AbortController().signal);
    expect(motion).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();

    jest.spyOn(client, 'armNetwork').mockResolvedValue({ id: 71 } as never);
    jest.spyOn(client, 'disarmNetwork').mockResolvedValue({ id: 72 } as never);
    jest.spyOn(client, 'disableCameraMotion').mockResolvedValue({ id: 73 } as never);
    const network = platform.accessories.find(item => item.UUID === api.hap.uuid.generate('blink-network-20'))!;
    const target = network.getService(api.hap.Service.SecuritySystem)!
      .getCharacteristic(platform.Characteristic.SecuritySystemTargetState) as unknown as MockCharacteristic;
    await expect(target.onSetHandler!(api.hap.Characteristic.SecuritySystemTargetState.AWAY_ARM)).resolves.toBeUndefined();
    await expect(target.onSetHandler!(api.hap.Characteristic.SecuritySystemTargetState.DISARM)).resolves.toBeUndefined();
    expect(client.armNetwork).toHaveBeenCalled();
    expect(client.disarmNetwork).toHaveBeenCalled();
    const camera = platform.accessories.find(item => item.UUID === api.hap.uuid.generate('blink-camera-40'))!;
    const enabled = camera.getService(api.hap.Service.Switch)!
      .getCharacteristic(platform.Characteristic.On) as unknown as MockCharacteristic;
    await expect(enabled.onSetHandler!(false)).resolves.toBeUndefined();
    expect(client.disableCameraMotion).toHaveBeenCalled();
    await refresh(platform, homescreen);
    expect(jest.mocked(platform.log.warn).mock.calls.filter(([message]) => String(message).includes('ffmpegPath'))).toHaveLength(1);
  });

  it('qualifies supported FFmpeg without changing media demand', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', deviceSettingOverrides: [{ deviceIdentifier: 'camera:40', homeKitSecureVideo: true }] });
    expect(platform.isMediaAvailable()).toBe(true);
    expect(source.setDemand).toHaveBeenLastCalledWith({ motionAccessory: false, hsv: true });
    await refresh(platform, homescreen);
    expect(externalFfmpeg.probeExternalFfmpeg).toHaveBeenCalledTimes(1);
  });

  it('stops a runtime whose creation finishes after Homebridge shutdown', async () => {
    const create = createRuntime.getMockImplementation()!;
    let creation!: NativeRecordingRuntime;
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    createRuntime.mockImplementationOnce(async options => {
      creation = await create(options);
      await gate;
      return creation;
    });
    jest.spyOn(client, 'getHomescreen').mockResolvedValue(emptyHomescreen());
    const platform = new BlinkCamerasPlatform(createLogger() as unknown as Logger,
      { platform: 'BlinkCameras', persistAuth: false }, api as unknown as API);
    api.emit('didFinishLaunching');
    try {
      await waitFor(() => !!creation);
      const stop = jest.spyOn(creation, 'stop');
      const discovery = (platform as unknown as { discoveryPromise: Promise<boolean> }).discoveryPromise;
      api.emit('shutdown');
      release();
      await expect(discovery).resolves.toBe(false);
      expect(source.setDemand).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledTimes(1);
      expect(creation.localWriterReleased).toBe(true);
    } finally { release(); }
  });

  it('gives fixed external-FFmpeg setup guidance without logging the configured executable path', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const privatePath = '/private/EXECUTABLE_PATH_CANARY';
    const platform = await launch(homescreen, { platform: 'BlinkCameras', exposeMotionDetected: true, ffmpegPath: privatePath });
    createRuntime.mock.calls[0][0].report('delivery-not-offered-preparation-failed', {
      preparation: { phase: 'configuration', workerCode: 'EXTERNAL_FFMPEG' },
    });
    expect(platform.log.warn).toHaveBeenCalledWith(expect.stringContaining('Install FFmpeg 6.1+'));
    expect(JSON.stringify(jest.mocked(platform.log.warn).mock.calls)).not.toContain(privatePath);
  });

  async function refresh(platform: BlinkCamerasPlatform, homescreen: BlinkHomescreen): Promise<void> {
    jest.mocked(client.getHomescreen).mockResolvedValue(homescreen);
    await expect(retryControl(platform).onSetHandler!(true)).resolves.toBeUndefined();
  }

  it('logs push and HSV handoffs by default with bounded safe camera context', async () => {
    const platform = await launch(emptyHomescreen());
    const log = (platform as unknown as { log: ReturnType<typeof createLogger> }).log;
    const report = createRuntime.mock.calls[0][0].report;
    log.info.mockClear(); log.debug.mockClear(); log.warn.mockClear();
    report('motion-suppressed-home-policy-inactive', { camera: 'Entry\nG8T1234567890123 (G8T1-K001-1234-5678) https://private.invalid/token',
      flow: 'flow-0123456789', attempt: 1 });
    report('push-received'); report('home-transport-acknowledged');
    report('public-motion-failed'); report('delivery-uncertain-motion-publication-failed');
    report('push-credentials-saved'); report('delivery-not-offered-preparation-failed');
    expect(log.info).toHaveBeenCalledTimes(3);
    expect(log.debug).toHaveBeenCalledWith('[NativeRecording] push-credentials-saved');
    expect(log.warn).toHaveBeenCalledWith('[NativeRecording] delivery-not-offered-preparation-failed');
    const output = JSON.stringify(log.info.mock.calls);
    expect(output).toContain('Entry'); expect(output).toContain('flow-0123456789');
    expect(log.warn).toHaveBeenCalledTimes(3);
    expect(output).not.toContain('G8T1-K001-1234-5678');
    expect(output).not.toContain('G8T1234567890123'); expect(output).not.toContain('private.invalid');
    expect(output).not.toContain('Entry\\n');
  });

  it('logs only bounded catalog eligibility counts', async () => {
    const platform = await launch(emptyHomescreen());
    const log = (platform as unknown as { log: ReturnType<typeof createLogger> }).log;
    const report = createRuntime.mock.calls[0][0].report;
    report('catalog-no-eligible-clip', { flow: 'flow-0123456789', attempt: 1,
      clipEligibility: { rows: 2, otherName: 1, consumed: 1, outsideWindow: 1001, wrongNetwork: -1,
        invalidMetadata: 'private-url', cameraName: 'private-camera' } } as never);
    expect(log.info).toHaveBeenLastCalledWith(
      '[NativeRecording] catalog-no-eligible-clip flow-0123456789 attempt=1 catalog-rows=2 other-name=1 consumed=1');
  });

  it('logs a bounded delivery reason beside existing final-fragment evidence', async () => {
    const platform = await launch(emptyHomescreen());
    const log = (platform as unknown as { log: ReturnType<typeof createLogger> }).log;
    const report = createRuntime.mock.calls[0][0].report;
    report('home-uncertain', { flow: 'flow-0123456789', finalSent: true, reason: 'hap-close-cancelled' });
    expect(log.info).toHaveBeenLastCalledWith(
      '[NativeRecording] home-uncertain flow-0123456789 final-fragment=true reason=hap-close-cancelled');
    report('home-request-rejected', { reason: 'private-request-details' } as never);
    expect(log.info).toHaveBeenLastCalledWith('[NativeRecording] home-request-rejected');
  });

  it('logs safe preparation phase and worker code at WARN and discards arbitrary diagnostic context', async () => {
    const platform = await launch(emptyHomescreen());
    const log = (platform as unknown as { log: ReturnType<typeof createLogger> }).log;
    const report = createRuntime.mock.calls[0][0].report;
    log.warn.mockClear(); log.debug.mockClear();
    report('delivery-not-offered-preparation-failed', { preparation: { phase: 'output', workerCode: 'DECODE', outputFailure: 'video-decoder' } });
    expect(log.warn).toHaveBeenLastCalledWith('[NativeRecording] delivery-not-offered-preparation-failed phase=output worker=DECODE output-failure=video-decoder');
    report('delivery-not-offered-preparation-failed', { preparation: { phase: 'output', workerCode: 'DECODE', outputFailure: 'private-codec-output' } } as never);
    expect(log.warn).toHaveBeenLastCalledWith('[NativeRecording] delivery-not-offered-preparation-failed phase=output worker=DECODE');
    report('delivery-not-offered-preparation-failed', { preparation: { phase: 'admission', deadlineExceeded: true } });
    expect(log.warn).toHaveBeenLastCalledWith('[NativeRecording] delivery-not-offered-preparation-failed phase=admission deadline=exceeded');
    report('delivery-not-offered-preparation-failed', {
      preparation: { phase: 'private-path-or-token', workerCode: 'private-url-or-password' },
    } as never);
    expect(log.warn).toHaveBeenLastCalledWith('[NativeRecording] delivery-not-offered-preparation-failed');
    expect(log.debug).not.toHaveBeenCalled();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private-');
  });

  it('logs recovery at normal levels, warns on degraded audio and excludes arbitrary recovery data', async () => {
    const platform = await launch(emptyHomescreen());
    const log = (platform as unknown as { log: ReturnType<typeof createLogger> }).log;
    const report = createRuntime.mock.calls[0][0].report;
    log.info.mockClear(); log.warn.mockClear(); log.debug.mockClear();
    report('prepared', { recovery: { flags: 1, attempts: 1 } });
    expect(log.info).toHaveBeenLastCalledWith('[NativeRecording] prepared conversion-attempts=1 recovery=audio-clock');
    report('prepared', { recovery: { flags: 6, attempts: 2, initialWorkerCode: 'AUDIO_DISCONTINUITY' } });
    expect(log.warn).toHaveBeenLastCalledWith('[NativeRecording] prepared conversion-attempts=2 recovery=audio-silence,fragments initial-worker=AUDIO_DISCONTINUITY');
    report('delivery-not-offered-preparation-failed', { preparation: { phase: 'output', workerCode: 'AUDIO_DISCONTINUITY', salvageAttempted: true } });
    expect(log.warn).toHaveBeenLastCalledWith('[NativeRecording] delivery-not-offered-preparation-failed phase=output worker=AUDIO_DISCONTINUITY recovery=exhausted');
    report('prepared', { recovery: { flags: 3, attempts: 2, initialWorkerCode: 'private-token' } } as never);
    expect(log.info).toHaveBeenLastCalledWith('[NativeRecording] prepared');
    expect(log.debug).not.toHaveBeenCalled();
    expect(JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls])).not.toContain('private-token');
  });

  it.each(['rtsp', 'rtsps', 'immis'])('redacts %s capability URLs from normal camera-context logs', async scheme => {
    const platform = await launch(emptyHomescreen());
    const log = (platform as unknown as { log: ReturnType<typeof createLogger> }).log;
    log.info.mockClear();
    createRuntime.mock.calls[0][0].report('motion-decoded', {
      camera: `Entry ${scheme}://private-user:private-password@private-host/private-capability?token=private-token`,
    });
    const output = JSON.stringify(log.info.mock.calls);
    expect(output).toContain('Entry'); expect(output).toContain('<redacted>');
    for (const secret of ['private-user', 'private-password', 'private-host', 'private-capability', 'private-token']) {
      expect(output).not.toContain(secret);
    }
  });

  it('reports retired tolerance once without changing the inherited lookback or logging its value', async () => {
    const platform = await launch(emptyHomescreen(), { platform: 'BlinkCameras',
      nativeRecording: { matchToleranceSeconds: 'retired-value', maxJobAgeSeconds: 300 } });
    expect(createRuntime.mock.calls[0][0].config.clipLookbackMs).toBe(300_000);
    const notices = jest.mocked(platform.log.warn).mock.calls.filter(([message]) => String(message).includes('matchToleranceSeconds'));
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).not.toContain('retired-value');
  });

  it('refreshes the cloud hardware binding independently of notification preferences and clip length', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true, type: 'catalina', clip_length: 60 });
    const overrides = [{ deviceIdentifier: 'camera:40', earlyNotificationMode: 'unmanaged', disableEarlyNotification: false, homeKitSecureVideo: true }];
    const config = { platform: 'BlinkCameras', earlyNotificationMode: 'unmanaged', disableEarlyNotification: true,
      syncModuleSettingOverrides: [{ syncModuleId: '30', earlyNotificationMode: 'off' }], deviceSettingOverrides: overrides };
    const original = globalThis.structuredClone(config);

    const platform = await launch(homescreen, config);
    expect(createRuntime.mock.calls[0][0].devices[0]).toEqual(expect.objectContaining({
      settings: { exposeMotionDetected: false, homeKitSecureVideo: true },
    }));
    expect(config).toEqual(original);

    overrides[0].earlyNotificationMode = 'off';
    const changedModel = globalThis.structuredClone(homescreen);
    changedModel.cameras[0].clip_length = 30;
    await refresh(platform, changedModel);
    expect(createRuntime).toHaveBeenCalledTimes(1);

    changedModel.cameras[0].type = 'catalina2';
    await refresh(platform, changedModel);
    expect(createRuntime).toHaveBeenCalledTimes(2);
    expect(createRuntime.mock.calls[1][0].devices[0].binding.mediaDeviceType).toBe('catalina2');
    overrides[0].homeKitSecureVideo = false;
    await refresh(platform, changedModel);
    expect(createRuntime).toHaveBeenCalledTimes(3);
    expect(createRuntime.mock.calls[2][0].devices[0].settings.homeKitSecureVideo).toBe(false);
  });

  it('retains the public receiver retry when it joins an ordinary in-flight status poll', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', exposeMotionDetected: true });
    let releaseHomescreen!: (value: BlinkHomescreen) => void;
    jest.mocked(client.getHomescreen).mockImplementationOnce(() => new Promise(resolve => { releaseHomescreen = resolve; }));
    const poll = (platform as unknown as { pollDeviceStates: () => Promise<void> }).pollDeviceStates.bind(platform);
    const pendingPoll = poll();
    await waitFor(() => jest.mocked(client.getHomescreen).mock.calls.length === 2);
    const retry = retryControl(platform);
    await retry.onSetHandler!(false);
    const pendingRetry = retry.onSetHandler!(true);
    expect(source.reconnect).not.toHaveBeenCalled();
    releaseHomescreen(homescreen);
    await Promise.all([pendingPoll, pendingRetry]);
    expect(createRuntime).toHaveBeenCalledTimes(1);
    expect(client.getHomescreen).toHaveBeenCalledTimes(2);
    expect(source.setDemand).toHaveBeenCalledTimes(1);
    expect(source.reconnect).toHaveBeenCalledTimes(1);
    expect(retry.value).toBe(false);
    await poll();
    expect(source.reconnect).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('joins startup discovery without reconnecting the newly initialized receiver', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    let releaseHomescreen!: (value: BlinkHomescreen) => void;
    jest.spyOn(client, 'getHomescreen').mockImplementation(() => new Promise(resolve => { releaseHomescreen = resolve; }));
    const log = createLogger();
    const platform = new BlinkCamerasPlatform(log as unknown as Logger,
      { platform: 'BlinkCameras', enableStreaming: false, persistAuth: false, exposeMotionDetected: true }, api as unknown as API);
    api.emit('didFinishLaunching');
    await waitFor(() => jest.mocked(client.getHomescreen).mock.calls.length === 1);
    const pendingRetry = retryControl(platform).onSetHandler!(true);
    releaseHomescreen(homescreen);
    await pendingRetry;
    expect(platform.isOperational()).toBe(true);
    expect(createRuntime).toHaveBeenCalledTimes(1);
    expect(client.getHomescreen).toHaveBeenCalledTimes(1);
    expect(source.setDemand).toHaveBeenCalledTimes(1);
    expect(source.reconnect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not reconnect the receiver when Blink recovery fails', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', exposeMotionDetected: true });
    jest.mocked(client.getHomescreen).mockRejectedValueOnce(new Error('offline'));
    const retry = retryControl(platform);
    await expect(retry.onSetHandler!(true)).rejects.toMatchObject({ hapStatus: -70402 });
    expect(retry.value).toBe(false);
    expect(source.reconnect).not.toHaveBeenCalled();
    expect(source.setDemand).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('recreates the runtime after a failed replacement instead of reusing its stopped predecessor', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen);
    const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const stop = jest.spyOn(original, 'stop');
    const renamed = globalThis.structuredClone(homescreen); renamed.cameras[0].name = 'Entry renamed';
    jest.mocked(client.getHomescreen).mockResolvedValue(renamed);
    createRuntime.mockRejectedValueOnce(new Error('Replacement initialization failed'));
    await expect(retryControl(platform).onSetHandler!(true)).rejects.toMatchObject({ hapStatus: -70402 });
    expect(stop).toHaveBeenCalledTimes(1);
    await refresh(platform, homescreen);
    expect(createRuntime).toHaveBeenCalledTimes(3);
    expect(source.setDemand).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retries inventory replacement after the old runtime releases its writer through a disk failure', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen);
    const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const renamed = globalThis.structuredClone(homescreen); renamed.cameras[0].name = 'Entry renamed';
    jest.mocked(client.getHomescreen).mockResolvedValue(renamed);
    const failedWrite = jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Fixture shutdown disk failure'));
    try {
      await expect(retryControl(platform).onSetHandler!(true)).rejects.toMatchObject({ hapStatus: -70402 });
      expect(original.localWriterReleased).toBe(true);
      failedWrite.mockRestore();
      await refresh(platform, renamed);
      expect(createRuntime).toHaveBeenCalledTimes(2);
      expect(source.setDemand).toHaveBeenCalledTimes(2);
      expect(platform.isOperational()).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally { failedWrite.mockRestore(); }
  });

  it('retains the old runtime when a failed shutdown has not released its local writer', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen);
    const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const stop = jest.spyOn(original, 'stop').mockRejectedValue(new Error('Writer still active'));
    const renamed = globalThis.structuredClone(homescreen); renamed.cameras[0].name = 'Entry renamed';
    jest.mocked(client.getHomescreen).mockResolvedValue(renamed);
    try {
      await expect(retryControl(platform).onSetHandler!(true)).rejects.toMatchObject({ hapStatus: -70402 });
      expect(original.localWriterReleased).toBe(false);
      await expect(retryControl(platform).onSetHandler!(true)).rejects.toMatchObject({ hapStatus: -70402 });
      expect(stop).toHaveBeenCalledTimes(2);
      expect(createRuntime).toHaveBeenCalledTimes(1);
    } finally { stop.mockRestore(); }
  });

  it('retries inventory replacement after a held old shutdown reaches its finite deadline', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen);
    const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const renamed = globalThis.structuredClone(homescreen); renamed.cameras[0].name = 'Entry renamed';
    let release!: () => void;
    source.stop.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    jest.mocked(client.getHomescreen).mockResolvedValue(renamed);
    jest.useFakeTimers();
    try {
      const retry = expect(retryControl(platform).onSetHandler!(true)).rejects.toMatchObject({ hapStatus: -70408 });
      await jest.advanceTimersByTimeAsync(120001); await retry;
      expect(original.localWriterReleased).toBe(true);
      jest.useRealTimers();
      await refresh(platform, renamed);
      expect(createRuntime).toHaveBeenCalledTimes(2);
      expect(source.setDemand).toHaveBeenCalledTimes(2);
      expect(platform.isOperational()).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally { release(); jest.useRealTimers(); }
  });

  it.each([false, true])('persists network arm/disarm without eligible cameras (all excluded: %s)', async excluded => {
    const homescreen = emptyHomescreen();
    if (excluded) homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', excludeDevices: excluded ? ['camera:40'] : [] });
    expect(createRuntime.mock.calls[0][0].devices).toEqual([]);
    expect(source.setDemand).toHaveBeenCalledWith({ motionAccessory: false, hsv: false });
    expect(fetch).not.toHaveBeenCalled();

    const statePath = path.join(directory, '.blink-native-recording', '10-11-u001', 'state.json');
    const intents: string[] = [];
    jest.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST' && /\/networks\/20\/state\/(arm|disarm)$/.test(url)) {
        const kind = url.endsWith('/arm') ? 'arm' : 'disarm';
        const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as NativeRecordingRuntimeState;
        expect(state.remoteOperations?.stateCommand).toMatchObject({ accountId: 10, networkId: 20, kind, phase: 'starting' });
        intents.push(kind);
        return new globalThis.Response(JSON.stringify({ id: 70 + intents.length }), { status: 200 });
      }
      if (init?.method === 'GET' && /\/accounts\/10\/networks\/20\/commands\/7[12]$/.test(url)) {
        return new globalThis.Response(JSON.stringify({ complete: true, status: 0 }), { status: 200 });
      }
      throw new Error('Unexpected provider request');
    });
    const accessory = platform.accessories.find(item => item.UUID === api.hap.uuid.generate('blink-network-20'))!;
    const service = accessory.getService(api.hap.Service.SecuritySystem)!;
    const target = service.getCharacteristic(platform.Characteristic.SecuritySystemTargetState) as unknown as MockCharacteristic;
    await expect(target.onSetHandler!(api.hap.Characteristic.SecuritySystemTargetState.AWAY_ARM)).resolves.toBeUndefined();
    await expect(target.onSetHandler!(api.hap.Characteristic.SecuritySystemTargetState.DISARM)).resolves.toBeUndefined();
    expect(intents).toEqual(['arm', 'disarm']);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(client.getRemoteOperationState()).toMatchObject({ storage: [], persistenceFailed: false });
    expect(client.getRemoteOperationState().stateCommand).toBeUndefined();
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as NativeRecordingRuntimeState;
    expect(state.remoteOperations?.stateCommand).toBeUndefined();
    expect(state.nativeByModule).toEqual({});
    expect(state.downloads).toEqual([]);
  });

  it('delivers a fresh doorbell press with motion and recording disabled, ignoring stale, future, or foreign presses', async () => {
    const homescreen = emptyHomescreen();
    homescreen.doorbells.push({ id: 40, network_id: 20, name: 'Front', type: 'seagull', enabled: true });
    const platform = await launch(homescreen);
    const receiver = (FcmEventSource as jest.Mock).mock.calls[0][0] as FcmEventSourceOptions;
    const consumer = createRuntime.mock.calls[0][0].devices[0];
    const motion = jest.spyOn(consumer, 'motion');
    const accessory = platform.accessories.find(item => item.UUID === api.hap.uuid.generate('blink-doorbell-40'))!;
    const event = accessory.getService(platform.Service.Doorbell)!.getCharacteristic(platform.Characteristic.ProgrammableSwitchEvent);
    const update = jest.spyOn(event, 'updateValue');
    const now = Date.now();
    const notify = (id: string, at: number, network = '20') => receiver.onNotification({
      persistentMessageId: id, scope: { accountId: 10, clientId: 11, tier: 'u001' },
      receivedAt: now, activatedAt: now - 120_000, data: { category: 'media', event_type: 'button_press',
        camera: '40', target: 'doorbell', network, created_at: new Date(at).toISOString() },
    }, new AbortController().signal);
    await notify('valid', now);
    await notify('wrong-network', now, '21');
    await notify('stale', now - 60_001);
    await notify('future', now + 1);
    expect(source.setDemand).toHaveBeenCalledWith({ motionAccessory: true, hsv: false });
    await retryControl(platform).onSetHandler!(true);
    expect(source.reconnect).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(api.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
    expect(motion).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['account', 'serial', 'ambiguous'] as const)('prevents a change in %s identity from reusing an existing recording target', async change => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', serial: 'original', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', exposeMotionDetected: true });
    const previous = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const stop = jest.spyOn(previous, 'stop');
    const next = globalThis.structuredClone(homescreen);
    if (change === 'serial') next.cameras[0].serial = 'replacement';
    if (change === 'account') {
      const original = client.getCachedIdentity();
      jest.spyOn(client, 'getCachedIdentity').mockReturnValue({ ...original, accountId: 12 });
      next.account.account_id = 12;
    }
    if (change === 'ambiguous') {
      next.cameras[0].type = 'owl';
      next.owls.push({ ...next.cameras[0], name: 'Different' });
    }
    await refresh(platform, next);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(createRuntime.mock.calls.at(-1)![0].devices).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('distinguishes per-event storage capability from radio range, name, and a stale enabled flag', async () => {
    const homescreen = emptyHomescreen();
    for (const [index, name] of ['XR', 'XR+', 'Core', 'standalone Mini'].entries()) {
      const network = 21 + index;
      homescreen.networks.push({ id: network, name, armed: true });
      if (index < 3) homescreen.sync_modules.push({ id: network + 10, network_id: network, name, status: 'online',
        local_storage_enabled: false, local_storage_compatible: index !== 2 });
      const device = { id: 40 + index, network_id: network, name, enabled: true };
      if (index === 3) homescreen.owls.push({ ...device, type: 'owl' });
      else homescreen.cameras.push({ ...device, type: 'catalina' });
    }
    await launch(homescreen);
    expect(createRuntime.mock.calls[0][0].devices.map(d => [d.binding.target, d.nativeStorage?.moduleId]))
      .toEqual([['camera', '21:31'], ['camera', '22:32'], ['camera', undefined], ['owl', undefined]]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps excluded identities in the matching inventory while filtering event and delivery consumers', async () => {
    const homescreen = emptyHomescreen();
    homescreen.networks.push({ id: 21, name: 'Away', armed: false });
    homescreen.sync_modules.push({ id: 31, network_id: 21, status: 'online' });
    homescreen.cameras.push(
      { id: 40, network_id: 20, name: 'Entry', enabled: true },
      { id: 41, network_id: 20, name: 'Entry', enabled: true },
    );
    homescreen.doorbells.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    homescreen.owls.push({ id: 40, network_id: 21, name: 'Entry', enabled: true });
    await launch(homescreen, { platform: 'BlinkCameras', excludeDevices: ['camera:41', 'doorbell:40'], excludedNetworks: ['21'] });
    const options = createRuntime.mock.calls[0][0];
    expect(options.devices.map(item => item.binding.cameraId)).toEqual(['camera:40']);
    expect(options.matchingDevices).toEqual([
      { accountId: 10, networkId: 20, providerId: 40, target: 'camera', cameraId: 'camera:40', nativeName: 'Entry', moduleId: '20:30', syncModuleId: 30 },
      { accountId: 10, networkId: 20, providerId: 41, target: 'camera', cameraId: 'camera:41', nativeName: 'Entry', moduleId: '20:30', syncModuleId: 30 },
      { accountId: 10, networkId: 20, providerId: 40, target: 'doorbell', cameraId: 'doorbell:40', nativeName: 'Entry', moduleId: '20:30', syncModuleId: 30 },
      { accountId: 10, networkId: 21, providerId: 40, target: 'owl', cameraId: 'owl:40', nativeName: 'Entry', moduleId: '21:31', syncModuleId: 31 },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['rename', 'addition', 'removal', 'module'] as const)(
    'replaces the scoped runtime after an excluded-camera inventory %s', async change => {
      const homescreen = emptyHomescreen();
      homescreen.cameras.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
      if (change !== 'addition') homescreen.cameras.push({ id: 41, network_id: 20, name: 'Garage', enabled: true });
      const platform = await launch(homescreen, { platform: 'BlinkCameras', excludeDevices: ['camera:41'] });
      const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
      const stop = jest.spyOn(original, 'stop');
      const next = globalThis.structuredClone(homescreen);
      if (change === 'rename') next.cameras[1].name = 'Entry';
      if (change === 'addition') next.cameras.push({ id: 41, network_id: 20, name: 'Entry', enabled: true });
      if (change === 'removal') next.cameras.pop();
      if (change === 'module') next.sync_modules[0].id = 31;

      await refresh(platform, next);

      expect(stop).toHaveBeenCalledTimes(1);
      expect(createRuntime).toHaveBeenCalledTimes(2);
      const options = createRuntime.mock.calls[1][0];
      expect(options.devices.map(device => device.binding.cameraId)).toEqual(['camera:40']);
      expect(options.matchingDevices.map(device => [device.cameraId, device.nativeName, device.syncModuleId]))
        .toEqual(next.cameras.map(device => [`camera:${device.id}`, device.name, next.sync_modules[0].id]));
      expect(source.setDemand).toHaveBeenCalledTimes(2);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('reuses the runtime when only camera ordering or volatile status changes', async () => {
    const homescreen = emptyHomescreen();
    homescreen.cameras.push(
      { id: 40, network_id: 20, name: 'Entry', enabled: true },
      { id: 41, network_id: 20, name: 'Garage', enabled: true },
    );
    const platform = await launch(homescreen, { platform: 'BlinkCameras', excludeDevices: ['camera:41'] });
    const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const stop = jest.spyOn(original, 'stop');
    const next = globalThis.structuredClone(homescreen);
    next.cameras.reverse();
    next.cameras[0].battery = 'ok';
    next.cameras[1].updated_at = new Date().toISOString();
    next.networks[0].armed = true;
    next.sync_modules[0].status = 'online-refreshed';

    await refresh(platform, next);

    expect(createRuntime).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(source.setDemand).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['addition', 'rebind'] as const)('refreshes a motion-only consumer after %s without native storage', async change => {
    const homescreen = emptyHomescreen();
    homescreen.sync_modules = [];
    homescreen.networks.push({ id: 21, name: 'Away', armed: false });
    if (change === 'rebind') homescreen.owls.push({ id: 40, network_id: 20, name: 'Entry', enabled: true });
    const platform = await launch(homescreen, { platform: 'BlinkCameras', exposeMotionDetected: true });
    const original = await createRuntime.mock.results[0].value as NativeRecordingRuntime;
    const stop = jest.spyOn(original, 'stop');
    const next = globalThis.structuredClone(homescreen);
    next.owls = [{ id: 40, network_id: change === 'addition' ? 20 : 21, name: 'Entry', enabled: true }];

    await refresh(platform, next);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(createRuntime).toHaveBeenCalledTimes(2);
    const options = createRuntime.mock.calls[1][0];
    expect(options.matchingDevices).toEqual([]);
    expect(options.devices).toHaveLength(1);
    const consumer = options.devices[0];
    expect(consumer.nativeStorage).toBeUndefined();
    expect(consumer.binding).toMatchObject({ cameraId: 'owl:40', networkId: next.owls[0].network_id });
    const motion = jest.spyOn(consumer, 'motion');
    const receiver = (FcmEventSource as jest.Mock).mock.calls.at(-1)![0] as FcmEventSourceOptions;
    const notify = (network: number) => {
      const receivedAt = Date.now();
      return receiver.onNotification({
        persistentMessageId: `motion-${network}`, scope: { accountId: 10, clientId: 11, tier: 'u001' },
        receivedAt, activatedAt: receivedAt,
        data: { category: 'motion', event_type: 'cloud_motion', camera: '40', target: 'owl', network: String(network),
          created_at: new Date(receivedAt).toISOString() },
      }, new globalThis.AbortController().signal);
    };
    if (change === 'rebind') {
      await notify(20);
      expect(motion).not.toHaveBeenCalled();
    }
    await notify(next.owls[0].network_id);
    expect(motion).toHaveBeenCalledTimes(1);
    expect(source.setDemand).toHaveBeenLastCalledWith({ motionAccessory: true, hsv: false });
    expect(fetch).not.toHaveBeenCalled();
  });
});
