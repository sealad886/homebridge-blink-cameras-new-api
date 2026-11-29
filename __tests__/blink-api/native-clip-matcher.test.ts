import { findNativeClips, matchNativeClip, nativeClipIdentity, type NativeClipMatchOptions } from '../../src/blink-api/native-clip-matcher';
import type { NativeMotionDevice } from '../../src/blink-api/motion-events';
import type { NativeStorageClip } from '../../src/blink-api/native-storage';

const at = Date.parse('2026-11-09T06:00:00Z');
const camera: NativeMotionDevice = {
  accountId: 10, networkId: 20, syncModuleId: 30, moduleId: 'sync:30', providerId: 40,
  target: 'known-target', cameraId: 'camera:40', nativeName: 'Entry native name',
};
const scope = { accountId: 10, networkId: 20, syncModuleId: 30, moduleId: 'sync:30' };
const clip = (clipId: number, overrides: Partial<NativeStorageClip> = {}): NativeStorageClip => ({
  clipId, networkId: 20, deviceName: 'Entry native name', capturedAt: '2026-11-09T06:00:00Z',
  mediaUrl: `/opaque/local_storage/manifest/91/clip/request/${clipId}`, ...overrides,
});
const options = (clips: NativeStorageClip[], overrides: Partial<NativeClipMatchOptions> = {}): NativeClipMatchOptions => ({
  catalog: { manifestId: 91, clips, pageSize: 1_000, paginationKey: null },
  scope, camera, devices: [camera], occurredAt: at, toleranceMs: 2_000, ...overrides,
});

describe('native clip metadata matching', () => {
  it('matches exact native name/network and preserves original capture text and media identity', () => {
    const selected = clip(101, { capturedAt: '2026-11-09T07:00:00.500+01:00' });
    const result = matchNativeClip(options([selected]));

    expect(result).toEqual({
      status: 'matched', manifestId: 91, clip: selected, captureTimeMs: at + 500, deltaMs: 500,
      identity: nativeClipIdentity(scope, selected),
    });
  });

  it.each(['Entry Camera (AB-12)', 'EntryCameraAB12'])('matches the full raw or observed compacted provider name: %s', deviceName => {
    const decorated = { ...camera, nativeName: 'Entry Camera (AB-12)' };
    const selected = clip(101, { deviceName });
    expect(matchNativeClip(options([selected], { camera: decorated, devices: [decorated] })))
      .toMatchObject({ status: 'matched', clip: selected, identity: nativeClipIdentity(scope, selected) });
  });

  it.each(['Entry Camera AB12', 'entryCameraAB12', 'Entry', 'AB12'])('does not normalize catalog text or match a partial/case-folded name: %s', deviceName => {
    const decorated = { ...camera, nativeName: 'Entry Camera (AB-12)' };
    expect(matchNativeClip(options([clip(101, { deviceName })], { camera: decorated, devices: [decorated] })))
      .toMatchObject({ status: 'missing' });
  });

  it.each(['Entry-Camera', 'Entry Camera', 'EntryCamera'])('rejects compacted-name collisions with any known scoped camera: %s', otherName => {
    const selected = { ...camera, nativeName: 'Entry-Camera' };
    const other = { ...selected, providerId: 41, cameraId: 'camera:41', nativeName: otherName };
    for (const deviceName of ['Entry-Camera', 'EntryCamera']) {
      expect(matchNativeClip(options([clip(101, { deviceName })], { camera: selected, devices: [selected, other] })))
        .toEqual({ status: 'ambiguous', reason: 'duplicate-device-name' });
    }
  });

  it('rejects a compacted alias collision across distinct provider device kinds', () => {
    const selected = { ...camera, nativeName: 'Entry-Camera' };
    const other = { ...selected, target: 'other-kind', cameraId: 'other-kind:40', nativeName: 'EntryCamera' };
    expect(matchNativeClip(options([clip(101, { deviceName: 'EntryCamera' })], { camera: selected, devices: [selected, other] })))
      .toEqual({ status: 'ambiguous', reason: 'duplicate-device-name' });
  });

  it('keeps compacted aliases scoped to the accepted account, network and module', () => {
    const selected = { ...camera, nativeName: 'Entry-Camera' };
    const alias = { ...camera, providerId: 41, cameraId: 'camera:41', nativeName: 'EntryCamera' };
    const devices = [selected, { ...alias, accountId: 11 }, { ...alias, networkId: 21 },
      { ...alias, syncModuleId: 31, moduleId: 'sync:31' }];
    expect(matchNativeClip(options([clip(101, { deviceName: 'EntryCamera' })], { camera: selected, devices })).status).toBe('matched');
    expect(matchNativeClip(options([clip(101, { deviceName: 'EntryCamera', networkId: 21 })], { camera: selected, devices })))
      .toMatchObject({ status: 'missing' });
  });

  it('keeps Unicode raw names exact and never creates an empty or transliterated alias', () => {
    const selected = { ...camera, nativeName: '門口!!' };
    for (const deviceName of ['門口', '', null]) {
      expect(matchNativeClip(options([clip(101, { deviceName })], { camera: selected, devices: [selected] })))
        .toMatchObject({ status: 'missing' });
    }
    expect(matchNativeClip(options([clip(101, { deviceName: selected.nativeName })], { camera: selected, devices: [selected] })).status)
      .toBe('matched');
    const accented = { ...camera, nativeName: 'Entrée (AB-12)' };
    expect(matchNativeClip(options([clip(101, { deviceName: 'EntreeAB12' })], { camera: accented, devices: [accented] })))
      .toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([clip(101, { deviceName: 'EntreAB12' })], { camera: accented, devices: [accented] })).status)
      .toBe('matched');
  });

  it('preserves consumed, timestamp and conflicting-identity guards for compacted names', () => {
    const selected = { ...camera, nativeName: 'Entry Camera (AB-12)' };
    const current = clip(101, { deviceName: 'EntryCameraAB12' });
    const scoped = { camera: selected, devices: [selected] };
    expect(matchNativeClip(options([current], { ...scoped, consumedClipIdentities: new Set([nativeClipIdentity(scope, current)!]) })))
      .toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([{ ...current, capturedAt: '2026-11-09T06:00:02.001Z' }], scoped)))
      .toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([current, { ...current, deviceName: 'OtherCamera' }], scoped)))
      .toEqual({ status: 'ambiguous', reason: 'conflicting-clip-identity' });
  });

  it('chooses the nearest unique candidate independently of catalog ordering', () => {
    const farther = clip(101, { capturedAt: '2026-11-09T06:00:01.500Z' });
    const nearer = clip(102, { capturedAt: '2026-11-09T05:59:59.500Z' });
    const forward = matchNativeClip(options([farther, nearer]));
    const reversed = matchNativeClip(options([nearer, farther]));

    expect(forward).toEqual(reversed);
    expect(forward.status).toBe('matched');
    if (forward.status === 'matched') expect(forward.clip.clipId).toBe(102);
  });

  it('includes both tolerance boundaries and rejects the next millisecond', () => {
    for (const timestamp of ['2026-11-09T05:59:58.000Z', '2026-11-09T06:00:02.000Z']) {
      expect(matchNativeClip(options([clip(101, { capturedAt: timestamp })])).status).toBe('matched');
    }
    expect(matchNativeClip(options([clip(101, { capturedAt: '2026-11-09T06:00:02.001Z' })]))).toMatchObject({ status: 'missing' });
  });

  it('rejects equidistant distinct media instead of guessing by media ID or list order', () => {
    const before = clip(101, { capturedAt: '2026-11-09T05:59:59Z' });
    const after = clip(102, { capturedAt: '2026-11-09T06:00:01Z' });

    expect(matchNativeClip(options([before, after]))).toEqual({ status: 'ambiguous', reason: 'equidistant-clips' });
    expect(matchNativeClip(options([after, before]))).toEqual({ status: 'ambiguous', reason: 'equidistant-clips' });
  });

  it('rejects duplicate native names for distinct known camera identities in the same scope', () => {
    const other = { ...camera, providerId: 41, cameraId: 'camera:41' };
    expect(matchNativeClip(options([clip(101)], { devices: [camera, other] }))).toEqual({ status: 'ambiguous', reason: 'duplicate-device-name' });
    const otherKind = { ...camera, target: 'other-kind', cameraId: 'other-kind:40' };
    expect(matchNativeClip(options([clip(101)], { devices: [camera, otherKind] }))).toEqual({ status: 'ambiguous', reason: 'duplicate-device-name' });
  });

  it('does not confuse equal names on other networks/modules/accounts', () => {
    const devices = [camera, { ...camera, networkId: 21 }, { ...camera, syncModuleId: 31, moduleId: 'sync:31' }, { ...camera, accountId: 11 }];
    expect(matchNativeClip(options([clip(101)], { devices })).status).toBe('matched');
  });

  it('never matches HomeKit display aliases or wrong-camera/network metadata', () => {
    expect(matchNativeClip(options([clip(101, { deviceName: 'Entry' })]))).toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([clip(101, { deviceName: 'Corner' })]))).toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([clip(101, { networkId: 21 })]))).toMatchObject({ status: 'missing' });
  });

  it('counts one exclusion per catalog row without returning catalog data', () => {
    const consumed = clip(101);
    const staleConsumed = clip(102, { capturedAt: '2026-11-09T05:59:00Z' });
    const rows = [consumed, staleConsumed, clip(103, { deviceName: 'Other private camera' }),
      clip(104, { networkId: 21 }), clip(105, { capturedAt: null })];

    expect(matchNativeClip(options(rows, {
      consumedClipIdentities: new Set([nativeClipIdentity(scope, consumed)!, nativeClipIdentity(scope, staleConsumed)!]),
    }))).toEqual({
      status: 'missing',
      eligibility: { rows: 5, wrongNetwork: 1, otherName: 1, invalidMetadata: 1, outsideWindow: 1, consumed: 1 },
    });
  });

  it('requires the selected camera to exist in the authoritative device inventory', () => {
    expect(matchNativeClip(options([clip(101)], { devices: [] }))).toEqual({ status: 'invalid', reason: 'unknown-camera' });
    expect(matchNativeClip(options([clip(101)], { camera: { ...camera, nativeName: 'arbitrary-name' } })))
      .toEqual({ status: 'invalid', reason: 'unknown-camera' });
  });

  it.each([
    { accountId: 11 }, { networkId: 21 }, { syncModuleId: 31 }, { moduleId: 'other-module' },
  ])('rejects catalog/device scope mismatch: %p', changed => {
    expect(matchNativeClip(options([clip(101)], { scope: { ...scope, ...changed } }))).toEqual({ status: 'invalid', reason: 'scope-mismatch' });
  });

  it('reports conflicting metadata for the same native media ID as unsafe', () => {
    const current = clip(101);
    const wrongCamera = clip(101, { deviceName: 'Corner' });
    expect(matchNativeClip(options([current, wrongCamera]))).toEqual({ status: 'ambiguous', reason: 'conflicting-clip-identity' });
    expect(matchNativeClip(options([current, clip(101, { mediaUrl: '/different-opaque-route' })])))
      .toEqual({ status: 'ambiguous', reason: 'conflicting-clip-identity' });
  });

  it('deduplicates identical catalog rows, including equivalent timestamp offsets', () => {
    const current = clip(101);
    expect(matchNativeClip(options([current, { ...current }, { ...current, capturedAt: '2026-11-09T07:00:00+01:00' }])).status).toBe('matched');
  });

  it('excludes already consumed clip identities rather than repeatedly importing one clip', () => {
    const current = clip(101);
    const consumedClipIdentities = new Set([nativeClipIdentity(scope, current)!]);
    expect(matchNativeClip(options([current], { consumedClipIdentities }))).toMatchObject({ status: 'missing' });
    const laterReuse = clip(101, { capturedAt: '2026-11-09T06:00:01Z' });
    expect(matchNativeClip(options([laterReuse], { consumedClipIdentities })).status).toBe('matched');
  });

  it('does not infer a filename, date, camera or capture time from an opaque URL', () => {
    const misleading = clip(101, { capturedAt: null, mediaUrl: '/2026/11/09/06-00-00_Entry.mp4' });
    expect(matchNativeClip(options([misleading]))).toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([clip(101, { capturedAt: '2026-11-09T06:00:00' })]))).toMatchObject({ status: 'missing' });
    expect(matchNativeClip(options([clip(101, { mediaUrl: null })]))).toMatchObject({ status: 'missing' });
  });

  it('treats an empty valid catalog as missing without constructing a manifest-zero request', () => {
    expect(matchNativeClip(options([], { catalog: { manifestId: null, clips: [], pageSize: null, paginationKey: null } }))).toEqual({
      status: 'missing',
      eligibility: { rows: 0, wrongNetwork: 0, otherName: 0, invalidMetadata: 0, outsideWindow: 0, consumed: 0 },
    });
    expect(matchNativeClip(options([clip(101)], { catalog: { manifestId: null, clips: [clip(101)], pageSize: null, paginationKey: null } })))
      .toEqual({ status: 'invalid', reason: 'invalid-input' });
  });

  it('validates motion time and tolerance before searching', () => {
    expect(matchNativeClip(options([clip(101)], { occurredAt: NaN }))).toEqual({ status: 'invalid', reason: 'invalid-input' });
    expect(matchNativeClip(options([clip(101)], { toleranceMs: -1 }))).toEqual({ status: 'invalid', reason: 'invalid-input' });
    expect(matchNativeClip(options([clip(101)], { toleranceMs: Infinity }))).toEqual({ status: 'invalid', reason: 'invalid-input' });
  });
});

describe('consumed native clip identity', () => {
  it('is stable across catalog refreshes and alternate offset spellings, while bound to source scope', () => {
    const current = clip(101);
    const equivalent = clip(101, { capturedAt: '2026-11-09T07:00:00+01:00', mediaUrl: '/new-manifest/42/opaque' });
    expect(nativeClipIdentity(scope, equivalent)).toBe(nativeClipIdentity(scope, current));
    expect(nativeClipIdentity({ ...scope, syncModuleId: 31 }, current)).not.toBe(nativeClipIdentity(scope, current));
    expect(nativeClipIdentity({ ...scope, accountId: 11 }, current)).not.toBe(nativeClipIdentity(scope, current));
  });
});

describe('native clip enumeration', () => {
  it('skips a conflicting older clip ID while preserving strict matching', () => {
    const earlier = clip(101, { capturedAt: new Date(at - 1_000).toISOString() });
    const conflicting = { ...earlier, mediaUrl: '/different-opaque-route' };
    const newer = clip(102);
    const bounds = { notBefore: at - 1_000, notAfter: at };
    const rows = [earlier, newer, conflicting];
    const ambiguity = { status: 'ambiguous', reason: 'conflicting-clip-identity' };

    expect(findNativeClips({ ...options(rows), ...bounds })).toEqual({
      status: 'found',
      clips: [{ clip: newer, manifestId: 91, identity: nativeClipIdentity(scope, newer), captureTimeMs: at }],
    });
    expect(findNativeClips({ ...options([earlier, conflicting]), ...bounds })).toEqual({
      status: 'missing',
      eligibility: { rows: 2, wrongNetwork: 0, otherName: 0, invalidMetadata: 2, outsideWindow: 0, consumed: 0 },
    });
    expect(matchNativeClip(options(rows))).toEqual(ambiguity);
    expect(matchNativeClip(options(rows, { toleranceMs: 0 }))).toMatchObject({ status: 'matched', clip: newer });
  });

  it('uses inclusive bounds and returns distinct same-time clips in capture and clip ID order', () => {
    const earlier = clip(130, { capturedAt: new Date(at - 1_000).toISOString() });
    const tied = [clip(102), clip(101)];
    const result = findNativeClips({ ...options([
      ...tied, earlier, clip(103, { deviceName: 'Corner native name' }),
      clip(104, { capturedAt: new Date(at - 1_001).toISOString() }),
      clip(105, { capturedAt: new Date(at + 1).toISOString() }),
      clip(106), tied[0],
    ]), notBefore: at - 1_000, notAfter: at, consumedClipIdentities: new Set([nativeClipIdentity(scope, clip(106))!]) });
    expect(result).toEqual({ status: 'found', clips: [earlier, tied[1], tied[0]].map(item => ({
      clip: item, manifestId: 91, identity: nativeClipIdentity(scope, item), captureTimeMs: Date.parse(item.capturedAt!),
    })) });
  });
});
