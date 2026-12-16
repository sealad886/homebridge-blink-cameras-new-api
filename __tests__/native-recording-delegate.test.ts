import { Buffer } from 'node:buffer';
import { HDSProtocolError, HDSProtocolSpecificErrorReason } from 'hap-nodejs';
import type { CameraRecordingConfiguration, RecordingPacket } from 'homebridge';
import { NativeRecordingDelegate, type NativeRecordingDeliveryMetadata } from '../src/accessories/native-recording-delegate';
import { NativeRecordingPreparationError, type NativeRecordingSource, type PreparedNativeRecording, type prepareNativeRecording } from '../src/accessories/native-recording-preparation';

const configuration = (): CameraRecordingConfiguration => ({
  prebufferLength: 4000, eventTriggerTypes: [1], mediaContainerConfiguration: { type: 0, fragmentLength: 1000 },
  videoCodec: { type: 0, resolution: [320, 180, 15], parameters: { profile: 0, level: 0, bitRate: 300, iFrameInterval: 1000 } },
  audioCodec: { type: 0, samplerate: 1, audioChannels: 1, bitrateMode: 0, bitrate: 32 },
});
const source: NativeRecordingSource = { filePath: '/private/unused/file.mp4', expectedBytes: 1, expectedSha256: 'a'.repeat(64) };
function bundle(selected = configuration(), audioActive = false, durations = [1000, 500]): PreparedNativeRecording {
  let disposed = false;
  const initialization = Buffer.from('initialization');
  let durationMs = 0;
  const fragments = durations.map((duration, index) => {
    const fragment = { data: Buffer.from(`fragment-${index + 1}`), startMs: durationMs, durationMs: duration };
    durationMs += duration;
    return fragment;
  });
  const bytes = fragments.reduce((total, fragment) => total + fragment.data.length, initialization.length);
  return { initialization, fragments, configuration: selected, audioActive, bytes, durationMs,
    sourceSha256: 'a'.repeat(64), preparedSha256: 'b'.repeat(64), get disposed() { return disposed; },
    dispose: jest.fn(() => { if (disposed) return; disposed = true; initialization.fill(0); for (const fragment of fragments) fragment.data.fill(0); }) };
}
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { resolve, promise }; };

describe('finite native recording delegate', () => {
  let delegates: NativeRecordingDelegate[];
  beforeEach(() => { delegates = []; jest.useFakeTimers(); jest.setSystemTime(new Date('2026-11-09T06:00:00Z')); });
  afterEach(async () => { await Promise.all(delegates.map(delegate => delegate.stop())); jest.useRealTimers(); });

  function setup(overrides: { readyMotion?: (active: boolean) => void; prepare?: typeof prepareNativeRecording } = {}) {
    const prepared: PreparedNativeRecording[] = [];
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockImplementation(async (_source, selected, audio) => {
      const value = bundle(selected, audio); prepared.push(value); return value;
    });
    const readyMotion = jest.fn(), deliveryOutcome = jest.fn(), policyChanged = jest.fn();
    const delegate = new NativeRecordingDelegate({ preparation: { admit: work => work() }, HDSProtocolError,
      prepare, readyMotion, deliveryOutcome, policyChanged, offerTimeoutMs: 1000, acknowledgementTimeoutMs: 1000, ...overrides });
    delegates.push(delegate);
    const enable = (selected = configuration()) => { delegate.updateRecordingConfiguration(selected); delegate.updateRecordingActive(true); };
    const metadata = (id = 'clip-1'): NativeRecordingDeliveryMetadata => ({ jobId: 'job-' + id, clipIdentity: id,
      capturedAt: '2026-11-09T05:59:00+00:00', policyEpoch: delegate.policy.epoch });
    return { delegate, prepare, prepared, readyMotion, deliveryOutcome, policyChanged, enable, metadata };
  }

  async function offerFragments(durations: number[], fragmentLength = 4000, iFrameInterval = fragmentLength) {
    const selected = configuration();
    selected.mediaContainerConfiguration.fragmentLength = fragmentLength;
    selected.videoCodec.parameters.iFrameInterval = iFrameInterval;
    const prepared = bundle(selected, false, durations);
    const f = setup({ prepare: async () => prepared });
    f.enable(selected);
    await f.delegate.offerDownloaded(source, f.metadata());
    return { ...f, bundle: prepared };
  }

  it('starts disabled and performs no preparation or trigger work until HomeKit has enabled a configuration', async () => {
    const f = setup();
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'not-offered', reason: 'disabled' });
    f.delegate.updateRecordingActive(true);
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'not-offered', reason: 'disabled' });
    expect(f.prepare).not.toHaveBeenCalled(); expect(f.readyMotion).not.toHaveBeenCalled();
  });

  it('prepares before publishing internal motion and allows one ready/active file per camera', async () => {
    const pending = deferred<PreparedNativeRecording>();
    const f = setup({ prepare: jest.fn().mockReturnValue(pending.promise) }); f.enable();
    const offer = f.delegate.offerDownloaded(source, f.metadata());
    expect(f.readyMotion).not.toHaveBeenCalled();
    expect(await f.delegate.offerDownloaded(source, f.metadata('clip-2'))).toEqual({ status: 'not-offered', reason: 'busy' });
    pending.resolve(bundle());
    expect(await offer).toEqual({ status: 'ready' });
    expect(f.readyMotion).toHaveBeenLastCalledWith(true);
    expect(await f.delegate.offerDownloaded(source, f.metadata('clip-3'))).toEqual({ status: 'not-offered', reason: 'busy' });
  });

  it('checks freshness before preparing and publishing a new offer', async () => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn().mockReturnValue(pending.promise);
    const f = setup({ prepare }); f.enable();
    let fresh = false;
    const canOffer = () => fresh;
    const rejected = { status: 'not-offered', reason: 'policy-changed' };
    expect(await f.delegate.offerDownloaded(source, f.metadata(), undefined, canOffer)).toEqual(rejected);
    expect(prepare).not.toHaveBeenCalled();
    fresh = true;
    const offer = f.delegate.offerDownloaded(source, f.metadata(), undefined, canOffer);
    fresh = false;
    const value = bundle();
    pending.resolve(value);
    expect(await offer).toEqual(rejected);
    expect(value.disposed).toBe(true);
    expect(f.readyMotion).not.toHaveBeenCalled();
  });

  it('keeps a published offer requestable past its freshness limit', async () => {
    const f = setup(); f.enable();
    let fresh = true;
    expect(await f.delegate.offerDownloaded(source, f.metadata(), undefined, () => fresh)).toEqual({ status: 'ready' });
    fresh = false;
    const stream = f.delegate.handleRecordingStreamRequest(1);
    expect((await stream.next()).value?.data.toString()).toBe('initialization');
    await stream.return(undefined);
  });

  it.each(['preparing', 'ready', 'streaming'] as const)('rejects an invalid or throwing delivery authority while %s', async phase => {
    for (const throws of [false, true]) {
      const pending = deferred<PreparedNativeRecording>();
      const f = setup(phase === 'preparing' ? { prepare: jest.fn().mockReturnValue(pending.promise) } : {}); f.enable();
      let current = true;
      const authority = () => { if (!current && throws) throw new Error('Authority unavailable'); return current; };
      const offered = f.delegate.offerDownloaded(source, f.metadata(), authority);
      let value: PreparedNativeRecording;
      if (phase === 'preparing') {
        current = false; value = bundle(); pending.resolve(value);
        expect(await offered).toEqual({ status: 'not-offered', reason: 'policy-changed' });
        expect(f.readyMotion).not.toHaveBeenCalledWith(true);
      } else {
        expect(await offered).toEqual({ status: 'ready' }); value = f.prepared[0];
        const stream = f.delegate.handleRecordingStreamRequest(50);
        if (phase === 'streaming') expect((await stream.next()).value?.data.toString()).toBe('initialization');
        current = false;
        if (phase === 'ready') {
          await expect(stream.next()).rejects.toMatchObject({ reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED });
          expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'request-rejected', reason: 'offer-revoked' }));
        } else {
          await expect(stream.next()).rejects.toThrow();
          expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'uncertain', reason: 'generator-error' }));
        }
        expect(f.readyMotion).toHaveBeenLastCalledWith(false);
      }
      expect(value.disposed).toBe(true);
      expect(f.delegate.snapshot().bytes).toBe(0);
    }
  });

  it('keeps delivery available when tokens refresh within the same owning identity', async () => {
    const f = setup(); f.enable();
    const identity = { account: 10, client: 11, token: 'old-fixture-token' };
    const current = () => identity.account === 10 && identity.client === 11;
    expect(await f.delegate.offerDownloaded(source, f.metadata(), current)).toEqual({ status: 'ready' });
    identity.token = 'new-fixture-token';
    const stream = f.delegate.handleRecordingStreamRequest(51);
    expect((await stream.next()).value?.data.toString()).toBe('initialization');
    expect((await stream.next()).value?.data.toString()).toBe('fragment-1');
    const final = stream.next(); await jest.advanceTimersByTimeAsync(1000);
    expect((await final).value?.isLast).toBe(true);
    await stream.next(); f.delegate.acknowledgeStream(51);
    expect(f.prepared[0].disposed).toBe(true);
  });

  it('reports a rejected Home request and cancels the HDS transfer when no clip was offered', async () => {
    const f = setup(); f.enable();
    const request = f.delegate.handleRecordingStreamRequest(1).next();
    await expect(request).rejects.toBeInstanceOf(HDSProtocolError);
    await expect(request).rejects.toMatchObject({ reason: HDSProtocolSpecificErrorReason.CANCELLED });
    expect(f.deliveryOutcome).toHaveBeenCalledWith({ metadata: undefined, outcome: 'request-rejected', reason: 'no-ready-offer' });
  });

  it('denies Home requests while recording is disabled', async () => {
    const f = setup();
    await expect(f.delegate.handleRecordingStreamRequest(1).next()).rejects.toMatchObject({
      reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED,
    });
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'policy-disabled' }));
    expect(f.readyMotion).not.toHaveBeenCalled();
  });

  it('streams initialization then paced finite fragments with exactly one final marker; ACK means transport acknowledgement', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(7);
    const packets: RecordingPacket[] = [];
    packets.push((await stream.next()).value!); packets.push((await stream.next()).value!);
    expect(packets.map(packet => packet.data.toString())).toEqual(['initialization', 'fragment-1']);
    expect(packets.every(packet => !packet.isLast)).toBe(true);
    let resolved = false;
    const final = stream.next().then(value => { resolved = true; return value; });
    await jest.advanceTimersByTimeAsync(999); expect(resolved).toBe(false);
    await jest.advanceTimersByTimeAsync(1); packets.push((await final).value!);
    expect(packets[2]).toMatchObject({ isLast: true });
    expect((await stream.next()).done).toBe(true);
    expect(f.delegate.snapshot()).toMatchObject({ state: 'awaiting-ack', bytes: 0 });
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.deliveryOutcome.mock.calls.map(([event]) => event.outcome)).toEqual(['requested', 'transfer-finished']);
    f.delegate.acknowledgeStream(7);
    expect(f.deliveryOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'transport-acknowledged' }));
    expect(f.prepared[0].disposed).toBe(true);
    expect(packets[0].data.toString()).toBe('initialization');
    expect(f.delegate.available).toBe(true);
  });

  it('sends a short clip ending at the opening budget immediately, including its sub-second final fragment', async () => {
    const f = await offerFragments([1000, 1000, 1000, 800]);
    const stream = f.delegate.handleRecordingStreamRequest(12);
    const startedAt = globalThis.performance.now();
    const packets = [await stream.next(), await stream.next(), await stream.next(), await stream.next(), await stream.next()];
    expect(packets.map(packet => packet.value?.data.toString())).toEqual(['initialization', 'fragment-1', 'fragment-2', 'fragment-3', 'fragment-4']);
    expect(packets.map(packet => packet.value?.isLast)).toEqual([false, false, false, false, true]);
    expect(globalThis.performance.now()).toBe(startedAt);
    await stream.return(undefined);
    f.delegate.acknowledgeStream(12);
    expect(f.delegate.available).toBe(true);
  });

  it('bounds a 59.5-second clip by video end time and paces its short final fragment', async () => {
    const f = await offerFragments([...Array<number>(59).fill(1000), 500]);
    const stream = f.delegate.handleRecordingStreamRequest(13);
    await stream.next();
    for (let index = 1; index <= 3; index++) expect((await stream.next()).value?.isLast).toBe(false);
    jest.setSystemTime(Date.now() + 60_000);
    let priorDeadline = 0;
    for (let index = 4; index <= 60; index++) {
      const deadline = index === 60 ? 55_700 : index * 1000 - 3800;
      let emitted = false;
      const next = stream.next().then(packet => { emitted = true; return packet; });
      await jest.advanceTimersByTimeAsync(deadline - priorDeadline - 1);
      expect(emitted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect((await next).value).toEqual({ data: Buffer.from(`fragment-${index}`), isLast: index === 60 });
      priorDeadline = deadline;
    }
    expect((await stream.next()).done).toBe(true);
    f.delegate.acknowledgeStream(13);
    expect(f.bundle.disposed).toBe(true);
  });

  it.each([3800, 3801, Number.NaN])('keeps the start deadline for an exact-budget, long held, or unknown-duration fragment (%s ms)', async durationMs => {
    const f = await offerFragments([1000, durationMs]);
    const stream = f.delegate.handleRecordingStreamRequest(14);
    await stream.next(); await stream.next();
    let emitted = false;
    const final = stream.next().then(packet => { emitted = true; return packet; });
    await jest.advanceTimersByTimeAsync(999);
    expect(emitted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect((await final).value?.isLast).toBe(true);
    await stream.return(undefined);
    f.delegate.acknowledgeStream(14);
  });

  it('uses the shorter negotiated interval and preserves start deadlines when the budget is one second', async () => {
    const f = await offerFragments([500, 500], 4000, 1200);
    const stream = f.delegate.handleRecordingStreamRequest(15);
    await stream.next(); await stream.next();
    let emitted = false;
    const final = stream.next().then(packet => { emitted = true; return packet; });
    await jest.advanceTimersByTimeAsync(499);
    expect(emitted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect((await final).value?.isLast).toBe(true);
    await stream.return(undefined);
    f.delegate.acknowledgeStream(15);
  });

  it('checks policy between unpaced opening packets and stops a paced fragment on HAP abort', async () => {
    const f = await offerFragments([1000, 1000]);
    const immediate = f.delegate.handleRecordingStreamRequest(16);
    await immediate.next(); await immediate.next();
    f.delegate.updateCameraActive(false);
    await expect(immediate.next()).rejects.toThrow('permission was revoked');
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'cancelled', finalSent: false }));
    expect(f.bundle.disposed).toBe(true);

    const g = await offerFragments([1000, 1000, 1000, 1000]);
    const controller = new globalThis.AbortController();
    const paced = g.delegate.handleRecordingStreamRequest(17, controller.signal);
    await paced.next(); await paced.next(); await paced.next(); await paced.next();
    const pending = paced.next(); await jest.advanceTimersByTimeAsync(199);
    controller.abort();
    expect((await pending).done).toBe(true);
    expect(g.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'cancelled', finalSent: false }));
    expect(g.bundle.disposed).toBe(true);
  });

  it('reports finite transfer completion once when Home acknowledges before the generator resumes', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(8);
    await stream.next(); await stream.next();
    const final = stream.next(); await jest.advanceTimersByTimeAsync(1000);
    expect((await final).value?.isLast).toBe(true);
    f.delegate.acknowledgeStream(8);
    expect(f.deliveryOutcome.mock.calls.map(([event]) => event.outcome))
      .toEqual(['requested', 'transfer-finished', 'transport-acknowledged']);
    expect(f.prepared[0].disposed).toBe(true);
    expect((await stream.next()).done).toBe(true);
    f.delegate.acknowledgeStream(8);
    expect(f.deliveryOutcome.mock.calls.filter(([event]) => event.outcome === 'transfer-finished')).toHaveLength(1);
  });

  it('ignores ACK before a final fragment and refuses simultaneous stream requests', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(1); await stream.next();
    f.delegate.acknowledgeStream(1);
    expect(f.prepared[0].disposed).toBe(false);
    await expect(f.delegate.handleRecordingStreamRequest(2).next()).rejects.toMatchObject({ reason: HDSProtocolSpecificErrorReason.BUSY });
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith({ metadata: f.metadata(), outcome: 'request-rejected', reason: 'stream-busy' });
    f.delegate.closeRecordingStream(1, 0);
    expect((await stream.next()).done).toBe(true);
  });

  it('fences an old download after recording is disabled and re-enabled', async () => {
    const f = setup(); f.enable(); const old = f.metadata();
    f.delegate.updateRecordingActive(false); f.delegate.updateRecordingActive(true);
    expect(await f.delegate.offerDownloaded(source, old)).toEqual({ status: 'not-offered', reason: 'policy-changed' });
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it('aborts queued preparation on privacy changes and erases a late completed bundle without publishing motion', async () => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>().mockReturnValue(pending.promise);
    const f = setup({ prepare }); f.enable();
    const offer = f.delegate.offerDownloaded(source, f.metadata());
    const signal = prepare.mock.calls[0][3];
    f.delegate.updateCameraActive(false);
    expect(signal.aborted).toBe(true);
    const value = bundle(); pending.resolve(value);
    expect(await offer).toEqual({ status: 'not-offered', reason: 'policy-changed' });
    expect(value.disposed).toBe(true); expect(f.readyMotion).not.toHaveBeenCalled();
  });

  it('uses a detached selected configuration and preserves it for an already active recording', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(3); await stream.next();
    const next = configuration(); next.videoCodec.parameters.bitRate = 450;
    f.delegate.updateRecordingConfiguration(next);
    expect(f.prepared[0].configuration.videoCodec.parameters.bitRate).toBe(300);
    expect((await stream.next()).value?.data.toString()).toBe('fragment-1');
    const final = stream.next(); await jest.advanceTimersByTimeAsync(1000);
    expect((await final).value?.isLast).toBe(true); await stream.next(); f.delegate.acknowledgeStream(3);
    await f.delegate.offerDownloaded(source, f.metadata('clip-2'));
    expect(f.prepare.mock.calls[1][1].videoCodec.parameters.bitRate).toBe(450);
  });

  it('retires an offered bundle when the negotiated configuration changes and disables invalid configurations', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const changed = configuration(); changed.videoCodec.parameters.bitRate = 450;
    f.delegate.updateRecordingConfiguration(changed);
    expect(f.prepared[0].disposed).toBe(true); expect(f.readyMotion).toHaveBeenLastCalledWith(false);
    const invalid = configuration(); invalid.mediaContainerConfiguration.fragmentLength = 0;
    f.delegate.updateRecordingConfiguration(invalid);
    expect(f.delegate.policy.allowed).toBe(false);
    expect(await f.delegate.offerDownloaded(source, f.metadata('clip-2'))).toMatchObject({ status: 'not-offered', reason: 'disabled' });
  });

  it('stops audio-containing media immediately on audio revocation and never emits another fragment', async () => {
    const f = setup(); f.enable(); f.delegate.updateRecordingAudioActive(true);
    await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(1); await stream.next(); await stream.next();
    const pending = stream.next();
    f.delegate.updateRecordingAudioActive(false);
    await expect(pending).rejects.toThrow('permission was revoked');
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.deliveryOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'cancelled' }));
  });

  it('closes a paced stream promptly without waiting for its next fragment deadline', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(1); await stream.next(); await stream.next();
    const pending = stream.next(); f.delegate.closeRecordingStream(1, 0);
    expect((await pending).done).toBe(true);
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'closed', finalSent: false, reason: 'hap-close-normal' }));
  });

  it.each([
    [HDSProtocolSpecificErrorReason.CANCELLED, 'hap-close-cancelled'],
    [HDSProtocolSpecificErrorReason.TIMEOUT, 'hap-close-timeout'],
    [undefined, 'hap-close-unspecified'],
    [99 as HDSProtocolSpecificErrorReason, 'hap-close-unknown'],
  ] as const)('records unacknowledged HAP close %s after the final fragment yield', async (code, reason) => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const controller = new globalThis.AbortController();
    const stream = f.delegate.handleRecordingStreamRequest(1, controller.signal);
    await stream.next(); await stream.next();
    const final = stream.next(); await jest.advanceTimersByTimeAsync(1000);
    expect((await final).value?.isLast).toBe(true);
    controller.abort();
    f.delegate.closeRecordingStream(1, code);
    await stream.return(undefined);
    f.delegate.acknowledgeStream(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.deliveryOutcome.mock.calls.map(([event]) => event.outcome)).toEqual(['requested', 'transfer-finished', 'uncertain']);
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ finalSent: true, reason }));
  });

  it('honors HAP cancellation during pacing and ignores late callbacks for the retired stream', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const controller = new globalThis.AbortController();
    const stream = f.delegate.handleRecordingStreamRequest(1, controller.signal);
    await stream.next(); await stream.next();
    const final = stream.next();
    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    expect((await final).done).toBe(true);
    expect(f.prepared[0].dispose).toHaveBeenCalledTimes(1);
    expect(f.deliveryOutcome.mock.calls.map(([event]) => event.outcome)).toEqual(['requested', 'cancelled']);
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'hap-abort' }));
    await f.delegate.offerDownloaded(source, f.metadata('second'));
    f.delegate.closeRecordingStream(1, 0); f.delegate.acknowledgeStream(1);
    expect(f.delegate.snapshot().state).toBe('ready');
  });

  it('paces with elapsed time across a wall clock change', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const stream = f.delegate.handleRecordingStreamRequest(1); await stream.next(); await stream.next();
    jest.setSystemTime(Date.now() - 60_000);
    const pending = stream.next();
    await jest.advanceTimersByTimeAsync(1000);
    expect((await pending).value?.isLast).toBe(true);
    await stream.return(undefined);
    f.delegate.closeRecordingStream(1, 0);
    expect(f.prepared[0].dispose).toHaveBeenCalledTimes(1);
  });

  it('does not let a retired generator reset the next offer motion state', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const old = f.delegate.handleRecordingStreamRequest(1); await old.next();
    f.delegate.closeRecordingStream(1, 0);
    await f.delegate.offerDownloaded(source, f.metadata('clip-2'));
    expect(f.readyMotion).toHaveBeenLastCalledWith(true);
    await old.return(undefined);
    expect(f.readyMotion).toHaveBeenLastCalledWith(true);
  });

  it('reports a motion-publication exception as uncertain and never retries that clip as unoffered', async () => {
    const f = setup({ readyMotion: active => { if (active) throw new Error('Observer failed after it might have published'); } }); f.enable();
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'uncertain', reason: 'motion-publication-failed' });
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'not-offered', reason: 'duplicate' });
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.deliveryOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'uncertain', reason: 'motion-publication-failed' }));
  });

  it('handles immediate policy revocation from the ready observer without retaining media or a false ready result', async () => {
    let active: NativeRecordingDelegate;
    const f = setup({ readyMotion: value => { if (value) active.updateRecordingActive(false); } });
    active = f.delegate; f.enable();
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'uncertain', reason: 'policy-changed-after-offer' });
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.delegate.policy.allowed).toBe(false);
  });

  it('rejects a late request even when the expiration callback has not yet run', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    const clock = jest.spyOn(globalThis.performance, 'now').mockReturnValue(1_001);
    try {
      await expect(f.delegate.handleRecordingStreamRequest(8).next()).rejects.toMatchObject({ reason: HDSProtocolSpecificErrorReason.CANCELLED });
    } finally { clock.mockRestore(); }
    await jest.advanceTimersByTimeAsync(1_000);
    expect(f.deliveryOutcome.mock.calls.map(([event]) => event.outcome)).toEqual(['not-requested', 'request-rejected']);
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith({ metadata: f.metadata(), outcome: 'request-rejected', reason: 'offer-expired' });
    expect(f.prepared[0].disposed).toBe(true);
  });

  it('expires an unrequested prepared offer and bounds acknowledgement waits', async () => {
    const f = setup(); f.enable(); await f.delegate.offerDownloaded(source, f.metadata());
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'not-requested' }));
    expect(f.prepared[0].disposed).toBe(true);
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toMatchObject({ status: 'not-offered', reason: 'duplicate' });
    expect(await f.delegate.offerDownloaded(source, f.metadata('second'))).toMatchObject({ status: 'ready' });
    const stream = f.delegate.handleRecordingStreamRequest(1); await stream.next(); await stream.next();
    const final = stream.next(); await jest.advanceTimersByTimeAsync(1000); await final; await stream.next();
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.deliveryOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'uncertain', finalSent: true, reason: 'ack-wait-expired' }));
    expect(f.prepared[1].disposed).toBe(true);
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toMatchObject({ status: 'not-offered', reason: 'duplicate' });
  });

  it('retains only typed preparation diagnostics while never offering failed media', async () => {
    const f = setup(); f.enable();
    f.prepare.mockRejectedValueOnce(new NativeRecordingPreparationError({ phase: 'output', workerCode: 'AUDIO_DISCONTINUITY' }));
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'not-offered', reason: 'preparation-failed',
      diagnostic: { phase: 'output', workerCode: 'AUDIO_DISCONTINUITY' } });
    f.prepare.mockRejectedValueOnce(new Error('private-provider-url-and-token'));
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'not-offered', reason: 'preparation-failed' });
    expect(f.readyMotion).not.toHaveBeenCalled();
  });

  it('keeps local preparation failures unoffered and retires all media on stop', async () => {
    const f = setup(); f.enable(); f.prepare.mockRejectedValueOnce(new Error('converter failed'));
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toMatchObject({ status: 'not-offered', reason: 'preparation-failed' });
    expect(f.readyMotion).not.toHaveBeenCalled();
    await f.delegate.offerDownloaded(source, f.metadata());
    await f.delegate.stop();
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.delegate.snapshot().state).toBe('stopped');
    f.delegate.updateRecordingActive(true);
    expect(await f.delegate.offerDownloaded(source, f.metadata('clip-3'))).toMatchObject({ status: 'not-offered', reason: 'disabled' });
  });

  it.each(['ready', 'streaming', 'awaiting-ack'] as const)('retires %s media for runtime handoff while preserving HomeKit policy and configuration', async state => {
    const f = setup(); f.enable(); f.delegate.updateRecordingAudioActive(true);
    const prior = f.delegate.policy, oldMetadata = f.metadata();
    await f.delegate.offerDownloaded(source, oldMetadata);
    if (state !== 'ready') {
      const stream = f.delegate.handleRecordingStreamRequest(1); await stream.next();
      if (state === 'awaiting-ack') {
        await stream.next(); const final = stream.next(); await jest.advanceTimersByTimeAsync(1000); await final; await stream.next();
      }
    }
    f.policyChanged.mockClear();
    await f.delegate.invalidateDelivery();
    expect(f.prepared[0].disposed).toBe(true);
    expect(f.delegate.policy).toEqual({ ...prior, epoch: prior.epoch + 1 });
    expect(f.delegate.snapshot().state).toBe('idle'); expect(f.delegate.available).toBe(true);
    expect(f.policyChanged).not.toHaveBeenCalled();
    expect(await f.delegate.offerDownloaded(source, oldMetadata)).toMatchObject({ status: 'not-offered', reason: 'policy-changed' });
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toMatchObject({ status: 'not-offered', reason: 'duplicate' });
    expect(await f.delegate.offerDownloaded(source, f.metadata('fresh-clip'))).toEqual({ status: 'ready' });
    f.delegate.acknowledgeStream(1); expect(f.prepared[1].disposed).toBe(false);
    expect(f.prepare.mock.calls[1][1]).toEqual(configuration()); expect(f.prepare.mock.calls[1][2]).toBe(true);
  });

  it('drains aborted preparation at handoff and discards late media without a policy callback', async () => {
    const pending = deferred<PreparedNativeRecording>();
    const prepare = jest.fn<ReturnType<typeof prepareNativeRecording>, Parameters<typeof prepareNativeRecording>>()
      .mockReturnValueOnce(pending.promise).mockImplementation(async (_source, selected, audio) => bundle(selected, audio));
    const f = setup({ prepare }); f.enable();
    const oldOffer = f.delegate.offerDownloaded(source, f.metadata()); f.policyChanged.mockClear();
    let finished = false; const invalidating = f.delegate.invalidateDelivery().then(() => { finished = true; });
    expect(prepare.mock.calls[0][3].aborted).toBe(true); await Promise.resolve(); expect(finished).toBe(false);
    const value = bundle(); pending.resolve(value); await invalidating;
    expect(await oldOffer).toMatchObject({ status: 'not-offered', reason: 'policy-changed' });
    expect(value.disposed).toBe(true); expect(f.readyMotion).not.toHaveBeenCalled(); expect(f.policyChanged).not.toHaveBeenCalled();
    expect(await f.delegate.offerDownloaded(source, f.metadata('fresh-clip'))).toEqual({ status: 'ready' });
  });

  it('does not re-enable an explicitly disabled Home camera during delivery invalidation', async () => {
    const f = setup(); f.enable(); f.delegate.updateCameraActive(false); const prior = f.delegate.policy;
    await f.delegate.invalidateDelivery();
    expect(f.delegate.policy).toEqual({ ...prior, epoch: prior.epoch + 1 });
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toMatchObject({ status: 'not-offered', reason: 'disabled' });
    f.delegate.updateCameraActive(true);
    expect(await f.delegate.offerDownloaded(source, f.metadata())).toEqual({ status: 'ready' });
  });
});
