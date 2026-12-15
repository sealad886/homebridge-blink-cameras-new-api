import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { URL } from 'node:url';
import { BlinkApi } from '../../src/blink-api/client';
import { BlinkAuth } from '../../src/blink-api/auth';
import type { CloudRecordingDevice } from '../../src/blink-api/cloud-recordings';

const { Response } = globalThis;
const origin = 'https://rest-e001.immedia-semi.com';
const accountId = 314159;
const camera: CloudRecordingDevice = { accountId, networkId: 20, providerId: 40, target: 'camera',
  cameraId: 'camera:40', nativeName: 'Entry', mediaDeviceType: 'catalina_indoor' };
const owl: CloudRecordingDevice = { ...camera, providerId: 41, target: 'owl', cameraId: 'owl:41', mediaDeviceType: 'owl' };
const time = '2026-12-15T10:05:00+00:00';
const recordedAt = Date.parse(time);
const from = recordedAt - 300_000;
const through = recordedAt + 60_000;
const mediaPath = (id: number | string) => `/api/v2/accounts/${accountId}/media/clip/${id}.mp4`;
const row = (id: number | string, overrides: Record<string, unknown> = {}) => ({
  id, device: 'camera', device_id: 40, network_id: 20, type: 'video', media: mediaPath(id),
  clip_start_millis: time, ...overrides,
});
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

describe('Blink cloud recording API', () => {
  let api: BlinkApi;
  let auth: BlinkAuth;
  let remote: jest.Mock;
  let errors: string[];
  let directory: string;

  beforeEach(async () => {
    errors = [];
    const log = jest.fn((value: string) => errors.push(value));
    api = new BlinkApi({ email: '', password: '', hardwareId: 'cloud-fixture', tier: 'u001', sharedTier: 'e001',
      debugAuth: true, logger: { info: log, debug: log, warn: log, error: log } });
    auth = (api as unknown as { auth: BlinkAuth }).auth;
    jest.spyOn(auth, 'ensureValidToken').mockResolvedValue(undefined);
    jest.spyOn(auth, 'getAccountId').mockReturnValue(accountId);
    jest.spyOn(auth, 'getClientId').mockReturnValue(123);
    jest.spyOn(auth, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer test-only' });
    remote = jest.spyOn(globalThis, 'fetch') as jest.Mock;
    remote.mockRejectedValue(new Error('Unexpected network request.'));
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'blink-cloud-sdk-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('shares an account POST, freezes the time range and preserves scoped IDs across overlapping pages', async () => {
    const cursor = '9223372036854775807';
    const largeId = '9007199254740993';
    remote.mockResolvedValueOnce(json({ media: [row(700), row(largeId, { device: 'owl', device_id: 41 })], pagination_key: cursor }))
      .mockResolvedValueOnce(json({ media: [row(700, { media: origin + mediaPath(700) }), row(701)], pagination_key: null }));
    const result = await api.listCloudRecordings([camera, owl], from, through, {});
    expect(result).toEqual({ incomplete: false, clips: [
      { mediaId: '700', recordedAt, cameraId: camera.cameraId, location: mediaPath(700) },
      { mediaId: '701', recordedAt, cameraId: camera.cameraId, location: mediaPath(701) },
      { mediaId: largeId, recordedAt, cameraId: owl.cameraId, location: mediaPath(largeId) },
    ] });
    expect(remote).toHaveBeenCalledTimes(2);
    for (const [index, [address, request]] of remote.mock.calls.entries()) {
      const url = new URL(address);
      expect(url.origin).toBe(origin);
      expect(url.pathname).toBe(`/api/v4/accounts/${accountId}/media`);
      expect([...url.searchParams]).toEqual([
        ['start_time', new Date(from).toISOString()], ['end_time', new Date(through).toISOString()],
        ...(index === 0 ? [] : [['pagination_key', cursor]]),
      ]);
      expect(request).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer test-only' } });
      expect(JSON.parse(request.body)).toEqual({ filters: { devices: { catalina_indoor: [40], owl: [41] } } });
    }
    expect(errors.join(' ')).not.toMatch(new RegExp(`${accountId}|${cursor}|test-only`));
  });

  it('keeps legacy, newer, and doorbell roles distinct even with overlapping IDs and names', async () => {
    // Synthetic hardware keys stand in for the provider types supplied by discovery.
    const legacy = { ...camera, mediaDeviceType: 'legacy_camera' };
    const newer = { ...camera, target: 'owl', cameraId: 'owl:40', mediaDeviceType: 'new_mini' };
    const bell = { ...camera, target: 'doorbell', cameraId: 'doorbell:40', mediaDeviceType: 'lotus' };
    remote.mockResolvedValueOnce(json({ media: [row(701), row(702, { device: 'owl' }),
      row(703, { device: 'doorbell' }), row(704, { device: 'module' })], pagination_key: null }));
    const result = await api.listCloudRecordings([legacy, newer, bell], from, through, {});
    expect(result.clips.map(clip => clip.cameraId)).toEqual(['camera:40', 'owl:40', 'doorbell:40']);
    expect(JSON.parse(remote.mock.calls[0][1].body).filters.devices)
      .toEqual({ legacy_camera: [40], new_mini: [40], lotus: [40] });
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it('accepts inclusive clip start times and filters invalid, foreign, incomplete and conflicting rows', async () => {
    remote.mockResolvedValueOnce(json({ pagination_key: '123', media: [
      row(700, { clip_start_millis: new Date(from - 1).toISOString() }),
      row(701, { clip_start_millis: new Date(from).toISOString() }),
      row(702, { clip_start_millis: new Date(through).toISOString(), no_media_reason: 'none' }),
      row(703, { clip_start_millis: new Date(through + 1).toISOString() }),
      row(704, { clip_start_millis: null, created_at: time }),
      row(705, { created_at: new Date(from).toISOString() }),
      row(706, { type: 'event' }),
      row(707, { network_id: 21 }),
      row(708, { device: 'owl' }),
      row(709, { device_id: null, camera_id: 40 }),
      row(710, { deleted: true }),
      row(711, { partial: true }),
      row(712, { no_media_reason: 'no_subscription' }),
      row(713),
      row(714, { media: 'https://redirect.example/other.mp4' }),
      row(715, { media: mediaPath(716) }),
    ] })).mockResolvedValueOnce(json({ pagination_key: null, media: [row(713, { clip_start_millis: new Date(recordedAt + 1).toISOString() })] }));
    const result = await api.listCloudRecordings([camera], from, through, {});
    expect(result.clips.map(clip => clip.mediaId)).toEqual(['701', '702']);
    expect(result.incomplete).toBe(false);
  });

  it.each(['repeat', 'missing', 'unsafe', 'cap'])('reports incomplete pagination for a %s continuation', async kind => {
    const pages = kind === 'repeat' ? 2 : kind === 'cap' ? 8 : 1;
    for (let page = 0; page < pages; page++) {
      remote.mockResolvedValueOnce(json({ media: [row(700)], pagination_key: kind === 'missing' ? undefined
        : kind === 'unsafe' ? 9007199254740992 : String(kind === 'repeat' ? 1 : page + 1) }));
    }
    const result = await api.listCloudRecordings([camera], from, through, {});
    expect(result.incomplete).toBe(true);
    expect(result.clips).toHaveLength(1);
    expect(remote).toHaveBeenCalledTimes(pages);
  });

  it('rejects a catalog with a lossy numeric ID without sending a continuation request', async () => {
    remote.mockResolvedValueOnce(new Response(JSON.stringify({ media: [row(700)], pagination_key: 2 })
      .replace('"id":700', '"id":9007199254740993')));
    await expect(api.listCloudRecordings([camera], from, through, {})).rejects.toThrow('Invalid Blink cloud media identifier.');
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it('does not send a continuation after the authenticated scope changes during a read', async () => {
    remote.mockImplementationOnce(async () => {
      jest.spyOn(auth, 'getClientId').mockReturnValue(124);
      return json({ media: [row(700)], pagination_key: 2 });
    });
    await expect(api.listCloudRecordings([camera], from, through, {})).rejects.toThrow();
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it('downloads a validated clip privately and omits account, media and credentials from diagnostics', async () => {
    const id = '9007199254740993';
    const bytes = Buffer.from('fixture');
    remote.mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'video/mp4' } }));
    const result = await api.downloadCloudRecording(camera,
      { mediaId: id, recordedAt, location: origin + mediaPath(id), cameraId: camera.cameraId }, directory, {});
    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledWith(origin + mediaPath(id),
      expect.objectContaining({ method: 'GET', redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer test-only' }) }));
    expect(await fs.readFile(result.reference)).toEqual(bytes);
    expect((await fs.stat(result.reference)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(directory)).toEqual([path.basename(result.reference)]);
    expect(result).toMatchObject({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(errors.join(' ')).not.toMatch(new RegExp(`${accountId}|${id}|test-only`));
  });

  it.each([
    `https://foreign.example${mediaPath(700)}`, `//rest-e001.immedia-semi.com${mediaPath(700)}`,
    mediaPath(701), mediaPath(700).replace(String(accountId), '199'), `${mediaPath(700)}?signed=yes`,
    mediaPath(700).replace('/clip/', '/wrong/../clip/'), `${mediaPath(700)}#anything`,
  ])('declines an unqualified media location %s before dispatch', async location => {
    await expect(api.downloadCloudRecording(camera,
      { mediaId: '700', recordedAt, location, cameraId: camera.cameraId }, directory, {})).rejects.toThrow('Invalid Blink cloud clip location.');
    expect(remote).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it.each([302, 403, 410, 429])('does not retry or cache a refused or expired link (%i)', async status => {
    remote.mockResolvedValueOnce(new Response(null, { status }));
    await expect(api.downloadCloudRecording(camera,
      { mediaId: '700', recordedAt, location: mediaPath(700), cameraId: camera.cameraId }, directory, {})).rejects.toMatchObject({ status });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('cancels a cloud media body beyond the download budget without caching a file', async () => {
    const cancel = jest.fn();
    const body = new globalThis.ReadableStream({ cancel });
    remote.mockResolvedValueOnce(new Response(body, { headers: { 'content-length': String(32 * 1024 * 1024 + 1) } }));
    await expect(api.downloadCloudRecording(camera,
      { mediaId: '700', recordedAt, location: mediaPath(700), cameraId: camera.cameraId }, directory, {})).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(directory)).toEqual([]);
  });
});
