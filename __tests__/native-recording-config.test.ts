import { nativeRecordingDevicePolicy, resolveNativeRecordingConfig } from '../src/native-recording-config';

describe('native recording configuration', () => {
  it('defaults to delayed bounded jobs and a separate conservative catalog cooldown', () => {
    expect(resolveNativeRecordingConfig(undefined)).toEqual({ initialDelayMs: 60_000, retryIntervalMs: 5_000, maxRetries: 10,
      clipLookbackMs: 900_000, catalogRefreshMs: 60_000, maxQueuedJobs: 128, maxJobAgeMs: 900_000, maxCachedBytes: 134_217_728 });
  });
  it('inherits custom job age and uses explicit lookback without changing retry age', () => {
    const legacy = { maxJobAgeSeconds: 600, matchToleranceSeconds: 'retired' };
    expect(resolveNativeRecordingConfig(legacy)).toMatchObject({ clipLookbackMs: 600_000, maxJobAgeMs: 600_000 });
    expect(resolveNativeRecordingConfig({ ...legacy, clipLookbackSeconds: 30 }))
      .toMatchObject({ clipLookbackMs: 30_000, maxJobAgeMs: 600_000 });
    expect(legacy).toEqual({ maxJobAgeSeconds: 600, matchToleranceSeconds: 'retired' });
  });
  it('applies configured units while rejecting unsafe/unbounded policy', () => {
    expect(resolveNativeRecordingConfig({ initialDelaySeconds: 10, retryIntervalSeconds: 2, maxRetries: 0, catalogRefreshSeconds: 90 }).catalogRefreshMs).toBe(90_000);
    expect(resolveNativeRecordingConfig({ catalogRefreshSeconds: 0 }).catalogRefreshMs).toBe(0);
    expect(resolveNativeRecordingConfig({ catalogRefreshSeconds: 5 }).catalogRefreshMs).toBe(5_000);
    for (const invalid of [{ catalogRefreshSeconds: -1 }, { retryIntervalSeconds: 0 }, { maxRetries: -1 },
      { maxCachedBytes: 1 }, { initialDelaySeconds: 1.5 }, { initialDelaySeconds: 100, maxJobAgeSeconds: 50 }]) {
      expect(() => resolveNativeRecordingConfig(invalid)).toThrow();
    }
  });
  it('requires a nonempty ordinary acquisition window before job expiry', () => {
    expect(() => resolveNativeRecordingConfig({ initialDelaySeconds: 1, maxJobAgeSeconds: 1 })).toThrow(/maxJobAgeSeconds/);
    expect(resolveNativeRecordingConfig({ initialDelaySeconds: 1, maxJobAgeSeconds: 2 }).maxJobAgeMs).toBe(2000);
    expect(resolveNativeRecordingConfig({ initialDelaySeconds: 0, maxJobAgeSeconds: 1 }).initialDelayMs).toBe(500);
    expect(resolveNativeRecordingConfig({ initialDelaySeconds: 0 }).initialDelayMs).toBe(60_000);
  });
  it('defaults motion exposure on and HSV off, with independent per-device OR demand', () => {
    expect(nativeRecordingDevicePolicy(undefined, { id: 1 })).toEqual({ exposeMotionDetected: true, homeKitSecureVideo: false });
    expect(nativeRecordingDevicePolicy({ exposeMotionDetected: false,
      deviceSettingOverrides: [{ deviceIdentifier: 'camera:1', homeKitSecureVideo: true }] }, { id: 1, kind: 'camera' }))
      .toEqual({ exposeMotionDetected: false, homeKitSecureVideo: true });
  });
  it('uses kind-qualified selectors without conflating equal IDs, retaining first-row precedence', () => {
    const rows = [{ deviceIdentifier: 'camera:1', homeKitSecureVideo: true }, { deviceIdentifier: '1', exposeMotionDetected: false }];
    expect(nativeRecordingDevicePolicy({ deviceSettingOverrides: rows }, { id: 1, kind: 'camera' }))
      .toEqual({ exposeMotionDetected: true, homeKitSecureVideo: true });
    expect(nativeRecordingDevicePolicy({ deviceSettingOverrides: rows }, { id: 1, kind: 'doorbell' }))
      .toEqual({ exposeMotionDetected: false, homeKitSecureVideo: false });
  });
  it('validates feature booleans even on unmatched rows', () => {
    expect(() => nativeRecordingDevicePolicy({ deviceSettingOverrides: [{ deviceIdentifier: 'other', homeKitSecureVideo: 'yes' as unknown as boolean }] }, { id: 1 })).toThrow();
    expect(() => nativeRecordingDevicePolicy({ exposeMotionDetected: 'yes' as unknown as boolean }, { id: 1 })).toThrow();
  });
  it('ignores retired notification choices without mutating the saved configuration', () => {
    const config = { earlyNotificationMode: 'off', disableEarlyNotification: true,
      syncModuleSettingOverrides: [{ syncModuleId: '20', earlyNotificationMode: 'on' }],
      deviceSettingOverrides: [{ deviceIdentifier: 'camera:1', disableEarlyNotification: false,
        earlyNotificationMode: 'unmanaged', homeKitSecureVideo: true }] };
    const original = globalThis.structuredClone(config);
    expect(nativeRecordingDevicePolicy(config, { id: 1, kind: 'camera' }))
      .toEqual({ exposeMotionDetected: true, homeKitSecureVideo: true });
    expect(config).toEqual(original);
  });
});
