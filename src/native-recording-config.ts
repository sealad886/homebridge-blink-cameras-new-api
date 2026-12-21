import { matchesDeviceIdentifier } from './settings-inventory';

export interface NativeRecordingConfigInput {
  initialDelaySeconds?: number;
  retryIntervalSeconds?: number;
  maxRetries?: number;
  clipLookbackSeconds?: number;
  /** @deprecated Accepted for migration only. */
  matchToleranceSeconds?: unknown;
  catalogRefreshSeconds?: number;
  maxQueuedJobs?: number;
  maxJobAgeSeconds?: number;
  maxCachedBytes?: number;
}

export interface NativeRecordingConfig {
  initialDelayMs: number;
  retryIntervalMs: number;
  maxRetries: number;
  clipLookbackMs: number;
  catalogRefreshMs: number;
  maxQueuedJobs: number;
  maxJobAgeMs: number;
  maxCachedBytes: number;
}

export interface NativeRecordingDeviceOverride {
  deviceIdentifier: string;
  exposeMotionDetected?: boolean;
  homeKitSecureVideo?: boolean;
}
export interface NativeRecordingPolicyConfig {
  exposeMotionDetected?: boolean;
  deviceSettingOverrides?: readonly NativeRecordingDeviceOverride[];
}
export interface NativeRecordingDevicePolicy {
  exposeMotionDetected: boolean;
  homeKitSecureVideo: boolean;
}

export const NATIVE_RECORDING_CONFIG_FIELDS = Object.freeze({
  initialDelaySeconds: { default: 60, minimum: 0, maximum: 3_600 },
  retryIntervalSeconds: { default: 5, minimum: 1, maximum: 300 },
  maxRetries: { default: 10, minimum: 0, maximum: 100 },
  clipLookbackSeconds: { default: undefined, minimum: 1, maximum: 86_400 },
  catalogRefreshSeconds: { default: 60, minimum: 0, maximum: 3_600 },
  maxQueuedJobs: { default: 128, minimum: 1, maximum: 1_024 },
  maxJobAgeSeconds: { default: 900, minimum: 1, maximum: 86_400 },
  maxCachedBytes: { default: 128 * 1024 * 1024, minimum: 32 * 1024 * 1024, maximum: 1024 * 1024 * 1024 },
});

const integer = (value: unknown, fallback: number, minimum: number, maximum: number, field: string): number => {
  const result = value === undefined ? fallback : value;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw new Error(`Invalid nativeRecording.${field}: expected an integer from ${minimum} to ${maximum}`);
  }
  return result;
};

export function resolveNativeRecordingConfig(input: NativeRecordingConfigInput | undefined): NativeRecordingConfig {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw new Error('Invalid nativeRecording configuration');
  const config = input ?? {};
  const number = (key: Exclude<keyof typeof NATIVE_RECORDING_CONFIG_FIELDS, 'clipLookbackSeconds'>): number => {
    const rule = NATIVE_RECORDING_CONFIG_FIELDS[key];
    return integer(config[key], rule.default, rule.minimum, rule.maximum, key);
  };
  const maxJobAgeSeconds = number('maxJobAgeSeconds');
  const initialDelaySeconds = number('initialDelaySeconds');
  const lookback = NATIVE_RECORDING_CONFIG_FIELDS.clipLookbackSeconds;
  const result: NativeRecordingConfig = {
    initialDelayMs: initialDelaySeconds === 0
      ? Math.min(NATIVE_RECORDING_CONFIG_FIELDS.initialDelaySeconds.default * 1000, maxJobAgeSeconds * 500)
      : initialDelaySeconds * 1000,
    retryIntervalMs: number('retryIntervalSeconds') * 1000,
    maxRetries: number('maxRetries'),
    clipLookbackMs: integer(config.clipLookbackSeconds, maxJobAgeSeconds, lookback.minimum, lookback.maximum, 'clipLookbackSeconds') * 1000,
    catalogRefreshMs: number('catalogRefreshSeconds') * 1000, maxQueuedJobs: number('maxQueuedJobs'),
    maxJobAgeMs: maxJobAgeSeconds * 1000, maxCachedBytes: number('maxCachedBytes'),
  };
  if (result.maxJobAgeMs <= result.initialDelayMs) throw new Error('nativeRecording.maxJobAgeSeconds must exceed the initial delay');
  return result;
}

export function nativeRecordingDevicePolicy(config: NativeRecordingPolicyConfig | undefined,
  device: { id: number; name?: string; serial?: string; kind?: 'camera' | 'owl' | 'doorbell' }): NativeRecordingDevicePolicy {
  const { deviceSettingOverrides: overrides, exposeMotionDetected = true } = config ?? {};
  if (typeof exposeMotionDetected !== 'boolean') throw new Error('Invalid exposeMotionDetected');
  if (overrides !== undefined && !Array.isArray(overrides)) throw new Error('Invalid per-camera settings list');
  for (const row of overrides ?? []) {
    if (!row || typeof row.deviceIdentifier !== 'string' || !row.deviceIdentifier.trim()) throw new Error('Invalid per-camera deviceIdentifier');
    for (const key of ['exposeMotionDetected', 'homeKitSecureVideo'] as const) {
      if (row[key] !== undefined && typeof row[key] !== 'boolean') throw new Error(`Invalid per-camera ${key}`);
    }
  }
  const row = overrides?.find(entry => matchesDeviceIdentifier(device, entry.deviceIdentifier, device.kind));
  return { exposeMotionDetected: row?.exposeMotionDetected ?? exposeMotionDetected, homeKitSecureVideo: row?.homeKitSecureVideo ?? false };
}
