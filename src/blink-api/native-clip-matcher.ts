import type { NativeStorageCatalog, NativeStorageClip, NativeStorageScope } from './native-storage';
import { isNativeMotionDevice, parseBlinkOffsetTimestamp, type NativeMotionDevice } from './motion-events';

export interface NativeClipCatalogScope extends NativeStorageScope { moduleId: string; }

export interface NativeClipFindOptions {
  catalog: NativeStorageCatalog | ReturnType<typeof indexNativeCatalog>;
  /** Scope of the accepted catalog workflow, not inferred from a media URL. */
  scope: NativeClipCatalogScope;
  camera: NativeMotionDevice;
  /** All known devices, including devices not enabled for HSV, detect name collisions. */
  devices: readonly NativeMotionDevice[];
  notBefore: number;
  notAfter: number;
  consumedClipIdentities?: ReadonlySet<string>;
}

/** Aggregate first-exclusion counts for a catalog with no eligible clip. */
export interface NativeClipEligibility {
  rows: number;
  wrongNetwork: number;
  otherName: number;
  invalidMetadata: number;
  outsideWindow: number;
  consumed: number;
}

export interface NativeClipCandidate {
  clip: NativeStorageClip;
  manifestId: number;
  identity: string;
  captureTimeMs: number;
}

type NativeClipSelectionFailure = { status: 'missing'; eligibility: NativeClipEligibility }
  | { status: 'ambiguous'; reason: 'duplicate-device-name' }
  | { status: 'invalid'; reason: 'scope-mismatch' | 'unknown-camera' | 'invalid-input' };

export type NativeClipFindResult = { status: 'found'; clips: NativeClipCandidate[] } | NativeClipSelectionFailure;

const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const validScope = (scope: NativeClipCatalogScope): boolean => !!scope && positiveId(scope.accountId) && positiveId(scope.networkId)
  && positiveId(scope.syncModuleId) && text(scope.moduleId);
const sameScope = (scope: NativeClipCatalogScope, device: NativeMotionDevice): boolean => device.accountId === scope.accountId
  && device.networkId === scope.networkId && device.syncModuleId === scope.syncModuleId && device.moduleId === scope.moduleId;
const deviceIdentity = (device: NativeMotionDevice): string => JSON.stringify([device.providerId, device.target]);
// Observed USB catalog names retain only ASCII alphanumerics from the full provider name.
const catalogNames = (name: string): string[] => [name, name.replace(/[^a-zA-Z0-9]/g, '')].filter(Boolean);

function clipKey(scope: NativeClipCatalogScope, clip: NativeStorageClip, capturedAt: number | null): string | null {
  if (!validScope(scope) || !positiveId(clip.clipId) || clip.networkId !== scope.networkId || !text(clip.deviceName) || capturedAt === null) return null;
  return JSON.stringify([scope.accountId, scope.networkId, scope.syncModuleId, clip.clipId, clip.deviceName, capturedAt]);
}

/** Stable across catalog refreshes and equivalent timestamp-offset spellings. */
export function nativeClipIdentity(scope: NativeClipCatalogScope, clip: NativeStorageClip): string | null {
  return clip && typeof clip === 'object' ? clipKey(scope, clip, parseBlinkOffsetTimestamp(clip.capturedAt)) : null;
}

/** One pass per module listing, including collisions with cameras that did not wake. */
export function indexNativeCatalog(catalog: NativeStorageCatalog, networkId: number) {
  type Row = { clip: NativeStorageClip; captureTimeMs: number | null };
  const byName = new Map<string, Row[]>(), seen = new Map<number, Row>();
  const collisions = new Set<number>();
  let wrongNetwork = 0, invalidMetadata = 0;
  for (const clip of catalog.clips) {
    if (!clip || typeof clip.deviceName !== 'string') {
      if (clip?.networkId === networkId) collisions.add(clip.clipId);
      invalidMetadata++;
      continue;
    }
    if (clip.networkId !== networkId) { wrongNetwork++; continue; }
    const row = { clip, captureTimeMs: parseBlinkOffsetTimestamp(clip.capturedAt) };
    const first = seen.get(clip.clipId);
    if (!first) seen.set(clip.clipId, row);
    else if (first.clip.deviceName !== clip.deviceName || first.captureTimeMs !== row.captureTimeMs
      || first.clip.mediaUrl !== clip.mediaUrl) collisions.add(clip.clipId);
    const group = byName.get(clip.deviceName);
    if (group) group.push(row);
    else byName.set(clip.deviceName, [row]);
  }
  return { byName, collisions, wrongNetwork, invalidMetadata, networkId, rows: catalog.clips.length, manifestId: catalog.manifestId };
}

/** List distinct, eligible clips for this camera in capture order. */
export function findNativeClips(options: NativeClipFindOptions): NativeClipFindResult {
  const { catalog, scope, camera, notBefore, notAfter } = options;
  if (!validScope(scope) || !isNativeMotionDevice(camera) || !sameScope(scope, camera)) return { status: 'invalid', reason: 'scope-mismatch' };
  if (!catalog || ('byName' in catalog ? catalog.networkId !== scope.networkId : !Array.isArray(catalog.clips) || catalog.clips.length > 1_000)
    || !Array.isArray(options.devices)
    || options.devices.length > 1_000 || options.devices.some(device => !isNativeMotionDevice(device))
    || !Number.isSafeInteger(notBefore) || notBefore < 0 || !Number.isSafeInteger(notAfter) || notAfter < notBefore) return { status: 'invalid', reason: 'invalid-input' };
  const devices = options.devices.filter(device => isNativeMotionDevice(device) && sameScope(scope, device));
  if (!devices.some(device => deviceIdentity(device) === deviceIdentity(camera) && device.cameraId === camera.cameraId && device.nativeName === camera.nativeName)) {
    return { status: 'invalid', reason: 'unknown-camera' };
  }
  const names = new Set(catalogNames(camera.nativeName));
  const sameName = new Set(devices.filter(device => catalogNames(device.nativeName).some(name => names.has(name))).map(deviceIdentity));
  if (sameName.size > 1) return { status: 'ambiguous', reason: 'duplicate-device-name' };
  const index = 'byName' in catalog ? catalog : indexNativeCatalog(catalog, scope.networkId);
  const { rows, wrongNetwork, invalidMetadata, collisions, manifestId } = index;
  const eligibility: NativeClipEligibility = { rows, wrongNetwork, otherName: rows - wrongNetwork - invalidMetadata,
    invalidMetadata, outsideWindow: 0, consumed: 0 };
  if (!rows) return { status: 'missing', eligibility };
  if (!positiveId(manifestId)) return { status: 'invalid', reason: 'invalid-input' };
  const candidates = new Map<string, NativeClipCandidate>();
  for (const name of names) for (const { clip, captureTimeMs } of index.byName.get(name) ?? []) {
    eligibility.otherName--;
    const identity = clipKey(scope, clip, captureTimeMs);
    if (!identity || captureTimeMs === null || typeof clip.mediaUrl !== 'string' || !clip.mediaUrl.length || clip.mediaUrl.length > 8_192) {
      eligibility.invalidMetadata++; continue;
    }
    if (captureTimeMs < notBefore || captureTimeMs > notAfter) { eligibility.outsideWindow++; continue; }
    if (options.consumedClipIdentities?.has(identity)) { eligibility.consumed++; continue; }
    if (collisions.has(clip.clipId)) {
      eligibility.invalidMetadata++;
      continue;
    }
    candidates.set(identity, { clip: { ...clip }, manifestId, identity, captureTimeMs });
  }
  if (!candidates.size) return { status: 'missing', eligibility };
  return { status: 'found', clips: [...candidates.values()]
    .sort((a, b) => a.captureTimeMs - b.captureTimeMs || a.clip.clipId - b.clip.clipId) };
}
