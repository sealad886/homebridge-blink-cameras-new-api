import { Buffer } from 'node:buffer';
import type { HAP, PrepareStreamRequest, SnapshotRequest, StreamingRequest } from 'homebridge';
import type { BlinkApi } from '../src/blink-api';
import { BlinkCameraSource, type BlinkCameraStreamingConfigInput } from '../src/accessories/camera-source';
import { createHap } from './helpers/homebridge';
import { testResponse } from './helpers/response';

const request = { width: 640, height: 360 } as SnapshotRequest;
const image = Buffer.from('PRIVATE_IMAGE_BYTES');

function fixture(config: BlinkCameraStreamingConfigInput = {}, available = () => true, offline?: () => boolean) {
  const api = {
    requestCameraThumbnail: jest.fn().mockResolvedValue({ captureOutcome: 'completed',
      thumbnail: 'https://rest-e006.immedia-semi.com/private?token=PRIVATE_MEDIA_TOKEN' }),
    getAuthHeaders: jest.fn().mockReturnValue({ Authorization: 'Bearer PRIVATE_ACCESS_TOKEN' }),
  };
  const log = jest.fn();
  const source = new BlinkCameraSource(api as unknown as BlinkApi, createHap() as unknown as HAP,
    100, 200, 'camera', 'PRIVATE_SERIAL', () => undefined, available, log, config, log, undefined, undefined, undefined, offline);
  return { source, api, log };
}

describe('camera delegate callbacks', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = jest.fn().mockImplementation(async () => testResponse({
      arrayBuffer: async () => new Uint8Array(image).buffer,
    })) as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('refuses all media requests before vendor access when media availability is false', async () => {
    const { source, api, log } = fixture({}, () => false);
    const snapshot = jest.fn();
    await source.handleSnapshotRequest(request, snapshot);
    expect(snapshot).toHaveBeenCalledWith(expect.any(Error));
    await expect(source.refreshSnapshotCache()).rejects.toThrow();
    const prepare = jest.fn();
    source.prepareStream({ sessionID: 'no-media' } as PrepareStreamRequest, prepare);
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Camera or media is unavailable') }));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Camera or media is unavailable'));
    const start = jest.fn();
    source.handleStreamRequest({ type: 'start', sessionID: 'no-media' } as StreamingRequest, start);
    expect(start).toHaveBeenCalledWith(expect.any(Error));
    const stop = jest.fn();
    source.handleStreamRequest({ type: 'stop', sessionID: 'no-media' } as StreamingRequest, stop);
    await new Promise(resolve => setImmediate(resolve));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(api.requestCameraThumbnail).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    await source.shutdown();
  });

  it.each([
    [false, true, 'Camera is inactive in Apple Home'],
    [true, false, 'Live viewing is disabled in the plugin'],
  ] as const)('reports preparation rejection for active=%s and streaming enabled=%s', async (active, enabled, reason) => {
    const { source, log } = fixture({ enabled });
    source.setCameraActive(active);
    const prepare = jest.fn();
    source.prepareStream({ sessionID: 'PRIVATE_SESSION' } as PrepareStreamRequest, prepare);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(reason) }));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_SESSION');
    await source.shutdown();
  });

  it('reports cached Blink offline status separately from media startup failure', async () => {
    const { source, log } = fixture({}, () => false, () => true);
    const prepare = jest.fn();
    source.prepareStream({ sessionID: 'offline' } as PrepareStreamRequest, prepare);
    const message = 'Blink reports the camera offline. Check its power and connectivity in the Blink app.';
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ message }));
    expect(log).toHaveBeenCalledWith(`Stream preparation rejected. ${message}`);
    await source.shutdown();
  });

  it('camera privacy-off erases persistent snapshots and permits a fresh image only after re-enable', async () => {
    const { source, api } = fixture({ persistSnapshotCache: true });
    const first = jest.fn(); await source.handleSnapshotRequest(request, first);
    const retained = first.mock.calls[0][1] as Buffer; expect(retained).toEqual(image);
    source.setCameraActive(false); expect(retained.every(byte => byte === 0)).toBe(true);
    const disabled = jest.fn(); await source.handleSnapshotRequest(request, disabled);
    expect(disabled).toHaveBeenCalledWith(expect.any(Error)); expect(api.requestCameraThumbnail).toHaveBeenCalledTimes(1);
    source.setCameraActive(true); const next = jest.fn(); await source.handleSnapshotRequest(request, next);
    expect(next).toHaveBeenCalledWith(undefined, image); expect(api.requestCameraThumbnail).toHaveBeenCalledTimes(2);
  });

  it('rejects a late snapshot from before privacy revocation even after the camera is re-enabled', async () => {
    const { source, api } = fixture();
    let complete!: (capture: { captureOutcome: string; thumbnail: string }) => void;
    api.requestCameraThumbnail.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const late = jest.fn(); const pending = source.handleSnapshotRequest(request, late);
    source.setCameraActive(false); source.setCameraActive(true);
    complete({ captureOutcome: 'completed', thumbnail: 'https://rest-e006.immedia-semi.com/private' });
    await pending; expect(late).toHaveBeenCalledWith(expect.any(Error)); expect(globalThis.fetch).not.toHaveBeenCalled();
    const fresh = jest.fn(); await source.handleSnapshotRequest(request, fresh);
    expect(fresh).toHaveBeenCalledWith(undefined, image); expect(api.requestCameraThumbnail).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('returns fresh and cached snapshots without logging image or credential content (persistent=%s)', async persistSnapshotCache => {
    const { source, api, log } = fixture({ persistSnapshotCache });
    const first = jest.fn(); const second = jest.fn();
    await source.handleSnapshotRequest(request, first);
    await source.handleSnapshotRequest(request, second);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0][1]).toEqual(image);
    expect(second.mock.calls[0][1]).toBe(first.mock.calls[0][1]);
    expect(api.requestCameraThumbnail).toHaveBeenCalledTimes(1);
    for (const secret of ['PRIVATE_IMAGE_BYTES', 'PRIVATE_MEDIA_TOKEN', 'PRIVATE_ACCESS_TOKEN', 'PRIVATE_SERIAL', image.toString('base64')]) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
  });

  it.each([false, true])('completes snapshot callbacks when the logger throws (capture fails=%s)', async fails => {
    const { source, api, log } = fixture();
    log.mockImplementation(() => { throw new Error('Logger unavailable'); });
    if (fails) api.requestCameraThumbnail.mockRejectedValue(new Error('PRIVATE_PROVIDER_FAILURE'));
    const callback = jest.fn();

    await source.handleSnapshotRequest(request, callback);

    expect(log).toHaveBeenCalled();
    expect(callback).toHaveBeenCalledTimes(1);
    if (fails) expect(callback).toHaveBeenCalledWith(expect.objectContaining({ hapStatus: -70402 }));
    else expect(callback).toHaveBeenCalledWith(undefined, image);
  });

  it('serves repeated cached snapshots without routine diagnostic chatter', async () => {
    const { source, api, log } = fixture();
    await source.handleSnapshotRequest(request, jest.fn());
    log.mockClear();
    for (let index = 0; index < 50; index++) {
      const callback = jest.fn();
      await source.handleSnapshotRequest(request, callback);
      expect(callback).toHaveBeenCalledWith(undefined, image);
    }
    expect(api.requestCameraThumbnail).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it('returns unavailable and failed snapshot callback errors once', async () => {
    const offline = fixture({}, () => false);
    const unavailable = jest.fn();
    await offline.source.handleSnapshotRequest(request, unavailable);
    expect(unavailable).toHaveBeenCalledTimes(1);
    expect(offline.api.requestCameraThumbnail).not.toHaveBeenCalled();

    const failed = fixture();
    failed.api.requestCameraThumbnail.mockRejectedValue(new Error('PRIVATE_PROVIDER_FAILURE'));
    const callback = jest.fn();
    await failed.source.handleSnapshotRequest(request, callback);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ hapStatus: -70402 }));
  });

  it('does not reclassify a caller callback exception as a failed snapshot or call it again', async () => {
    const { source } = fixture();
    const failure = new Error('Synthetic caller exception');
    const callback = jest.fn(() => { throw failure; });
    await expect(source.handleSnapshotRequest(request, callback)).rejects.toBe(failure);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('returns disabled prepare and stream callback arguments once', () => {
    const { source } = fixture({ enabled: false });
    const prepare = jest.fn();
    source.prepareStream({ sessionID: 'PRIVATE_SESSION' } as PrepareStreamRequest, prepare);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(expect.any(Error));
    for (const type of ['start', 'reconfigure', 'stop'] as const) {
      const callback = jest.fn();
      source.handleStreamRequest({ type, sessionID: 'PRIVATE_SESSION', video: request } as unknown as StreamingRequest, callback);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
    }
  });
});
