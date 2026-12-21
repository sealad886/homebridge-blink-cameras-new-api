import { Buffer } from 'node:buffer';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import process from 'node:process';
import { PassThrough, Writable } from 'node:stream';
import { withinRequestBudget } from '../src/operation-budget';
import { createExternalLiveCodec, liveFfmpegArguments, type ExternalLiveCodecOptions } from '../src/accessories/external-live-codec';
import { ExternalFfmpegSetupError, probeExternalFfmpeg, resolveExternalFfmpegPath, type ExternalFfmpegProcessOptions } from '../src/accessories/external-ffmpeg';
import type { CodecPacket } from '../src/accessories/ffmpeg-packets';
import { classifyLiveProbeBootstrap, type LiveProbeInventory } from '../src/accessories/live-probe-prefix';

const ffmpeg = (() => { try { return resolveExternalFfmpegPath(process.env.BLINK_FFMPEG_TEST_PATH ?? (existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg')); } catch { return undefined; } })();
// The test seam runs the external codec directly; product always uses the separately qualified protection launcher.
const direct: ExternalFfmpegProcessOptions['launch'] = (_command, args, options) => spawn(args[1], args.slice(2), options);
function options(codec?: 'opus' | 'pcma' | 'pcmu', rate: 8000 | 16000 | 24000 = 16000): ExternalLiveCodecOptions {
  return { ffmpegPath: ffmpeg!, protectionPath: process.execPath, video: { width: 16, height: 16, fps: 15, bitrate: 100000, maxFrames: 100, profile: 0, level: 0 },
    ...(codec ? { audio: { codec, rate, bitrate: 24000, mtu: 1200, packetTime: codec === 'opus' ? 20 as const : undefined } } : {}) };
}
const fixture = (latm: boolean, audio = true, duration = 0.4) => execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=32x16:rate=5:duration=${duration}`,
  ...(audio ? ['-f', 'lavfi', '-i', `sine=sample_rate=16000:duration=${duration}`] : []), '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', ...(audio ? ['-c:a', 'aac'] : ['-an']),
  ...(latm ? ['-mpegts_flags', 'latm'] : []), '-f', 'mpegts', 'pipe:1'], { timeout: 5000, maxBuffer: 1024 * 1024 });
function oggPage(packet: Buffer, serial: number, sequence: number, flags: number, granule: bigint): Buffer {
  const laces = [...Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255], page = Buffer.alloc(27 + laces.length + packet.length);
  page.write('OggS'); page[5] = flags; page.writeBigUInt64LE(granule, 6); page.writeUInt32LE(serial, 14); page.writeUInt32LE(sequence, 18);
  page[26] = laces.length; Buffer.from(laces).copy(page, 27); packet.copy(page, 27 + laces.length);
  let crc = 0; for (const byte of page) { crc ^= byte << 24; for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x80000000 ? 0x04c11db7 : 0)) >>> 0; }
  page.writeUInt32LE(crc, 22); return page;
}
function opusOgg(packets: CodecPacket[], rate: number): { bytes: Buffer; paddingUs: bigint } {
  const reference = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `anullsrc=r=${rate}:cl=mono`, '-t', '0.04', '-c:a', 'libopus', '-ar', String(rate), '-frame_duration', '20', '-f', 'opus', 'pipe:1'], { timeout: 5000, maxBuffer: 65536 });
  const position = reference.indexOf('OpusHead'); expect(position).toBeGreaterThan(0); const head = Buffer.from(reference.subarray(position, position + 19));
  const tags = Buffer.alloc(16); tags.write('OpusTags'); let granule = 0n;
  return { paddingUs: BigInt(head.readUInt16LE(10)) * 1000000n / 48000n, bytes: Buffer.concat([oggPage(head, 1, 0, 2, 0n), oggPage(tags, 1, 1, 0, 0n), ...packets.map((packet, index) => {
    granule += packet.duration * 48000n / 1000000n; return oggPage(packet.data, 1, index + 2, index === packets.length - 1 ? 4 : 0, granule);
  })]) };
}
function inputClockDifference(input: Buffer, rate: number): bigint {
  const text = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-copyts', '-f', 'mpegts', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'rawvideo', '-enc_time_base:v', '1/90000', '-fps_mode:v', 'passthrough',
    '-c:a', 'pcm_s16le', '-ar', String(rate), '-ac', '1', '-f', 'framecrc', 'pipe:1'], { input, timeout: 5000, maxBuffer: 65536 }).toString();
  const times: Array<bigint | undefined> = [], bases: Array<[bigint, bigint]> = [];
  for (const line of text.split('\n')) {
    const base = /^#tb ([01]): (\d+)\/(\d+)/.exec(line); if (base) bases[Number(base[1])] = [BigInt(base[2]), BigInt(base[3])];
    const record = /^([01]),\s*-?\d+,\s*(-?\d+),/.exec(line);
    if (record) { const index = Number(record[1]); times[index] ??= BigInt(record[2]) * bases[index][0] * 1000000n / bases[index][1]; }
  }
  if (times[0] === undefined || times[1] === undefined) throw new Error('Synthetic source timing unavailable');
  return times[0] - times[1];
}

test('missing installation produces actionable fixed setup error without exposing its path', () => {
  expect(() => resolveExternalFfmpegPath('/nonexistent/private-tool')).toThrow(ExternalFfmpegSetupError);
  try { resolveExternalFfmpegPath('/nonexistent/private-tool'); } catch (error) { expect((error as Error).message).not.toContain('private-tool'); }
});
(ffmpeg ? test : test.skip)('installed external executable passes bounded minimum-version and codec capability checks', async () => {
  await expect(probeExternalFfmpeg(ffmpeg!, process.execPath, undefined, direct)).resolves.toMatchObject({ version: expect.any(String) });
}, 15000);
(ffmpeg ? test : test.skip).each(([false, true] as const).flatMap(latm => ([['opus', 16000], ['opus', 24000], ['pcma', 8000], ['pcmu', 8000]] as const).map(([codec, rate]) => [latm, codec, rate] as const)))(
  'external AAC/LATM=%s -> %s/%d preserves packets, source dimensions, decodable pictures and audio', async (latm, codec, rate) => {
    const packets: CodecPacket[] = [], source = jest.fn(), owner = new globalThis.AbortController();
    const session = await createExternalLiveCodec(options(codec, rate), { packet: async value => { packets.push({ ...value, data: Buffer.from(value.data) }); }, sourceInfo: source }, owner.signal,
      { launch: direct, probe: async () => ({ version: 'test' }) });
    try {
      const input = fixture(latm); for (let at = 0; at < input.length; at += 4096) await session.write(input.subarray(at, at + 4096)); await session.end();
      expect(session.failed).toBe(false); expect(source).toHaveBeenCalledWith({ width: 32, height: 16, fpsNumerator: 5, fpsDenominator: 1 });
      const video = packets.filter(p => p.stream === 1), audio = packets.filter(p => p.stream === 2); expect(video).toHaveLength(2); expect(audio.length).toBeGreaterThan(1);
      const pixels = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'h264', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
        { input: Buffer.concat(video.map(p => p.data)), timeout: 5000, maxBuffer: 65536 }); expect(pixels).toHaveLength(2 * 16 * 16 * 3);
      const wrapped = codec === 'opus' ? opusOgg(audio, rate) : { bytes: Buffer.concat(audio.map(p => p.data)), paddingUs: 0n }, bytes = wrapped.bytes;
      const sound = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', ...(codec === 'opus' ? ['-f', 'ogg'] : ['-f', codec === 'pcma' ? 'alaw' : 'mulaw', '-ar', '8000', '-ac', '1']),
        '-i', 'pipe:0', '-f', 's16le', '-ar', String(rate), 'pipe:1'], { input: bytes, timeout: 5000, maxBuffer: 65536 });
      expect(sound.length).toBeGreaterThan(rate * 0.3 * 2); expect(sound.some(byte => byte !== 0)).toBe(true);
      expect(audio.every(p => p.data.length + 22 <= 1200)).toBe(true);
      if (codec !== 'opus') expect(audio[0].data).toHaveLength(160);
      const difference = video[0].pts - (audio[0].pts + wrapped.paddingUs) - inputClockDifference(input, rate);
      expect(Number(difference < 0n ? -difference : difference)).toBeLessThanOrEqual(1);
    } finally { await session.stop(); }
  }, 10000);
(ffmpeg ? test : test.skip).each([['opus', 16000], ['opus', 24000], ['pcma', 8000], ['pcmu', 8000]] as const)(
  'preserves video-only sources when %s/%d audio is requested', async (codec, rate) => {
    const packets: CodecPacket[] = [], owner = new globalThis.AbortController();
    const session = await createExternalLiveCodec(options(codec, rate), { packet: async value => { packets.push({ ...value, data: Buffer.from(value.data) }); } }, owner.signal,
      { launch: direct, probe: async () => ({ version: 'test' }) });
    try {
      const input = fixture(false, false); for (let at = 0; at < input.length; at += 4096) await session.write(input.subarray(at, at + 4096)); await session.end();
      expect(session.failed).toBe(false); expect(packets.filter(packet => packet.stream === 1)).toHaveLength(2);
      expect(packets.some(packet => packet.stream === 2)).toBe(false);
      const pixels = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'h264', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
        { input: Buffer.concat(packets.map(packet => packet.data)), timeout: 5000, maxBuffer: 65536 });
      expect(pixels).toHaveLength(2 * 16 * 16 * 3); expect(pixels.some(byte => byte > 32)).toBe(true);
    } finally { await session.stop(); for (const packet of packets) packet.data.fill(0); }
  }, 10000);
(ffmpeg ? test : test.skip).each((['veryfast', 'ultrafast'] as const).flatMap(softwarePreset =>
  ([[0, 66], [1, 77], [2, 100]] as const).map(([profile, spsProfile]) => [softwarePreset, profile, spsProfile] as const)))(
  'honors negotiated H.264 profile with %s and profile %i', async (softwarePreset, profile, spsProfile) => {
    const selected = options();
    selected.video = { ...selected.video, profile, softwarePreset };
    const packets: Buffer[] = [];
    const session = await createExternalLiveCodec(selected, {
      packet: async packet => { packets.push(Buffer.from(packet.data)); },
    }, new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
    try {
      await session.write(fixture(false, false));
      await session.end();
      expect(packets).toHaveLength(2);
      const header = Buffer.from([0, 0, 0, 1, 0x67]), sps = packets[0].indexOf(header);
      expect(sps).toBeGreaterThanOrEqual(0);
      expect(packets[0][sps + header.length]).toBe(spsProfile);
    } finally { await session.stop(); }
  }, 10000);
(ffmpeg ? test : test.skip)('refuses missing audio payload even when its tee output failure is ignored', async () => {
  const owner = new globalThis.AbortController();
  const session = await createExternalLiveCodec(options('opus'), { packet: async () => {} }, owner.signal,
    { launch: (command, args, value) => direct(command, args.map(argument => argument.replace(']pipe:4', ']pipe:99')), value), probe: async () => ({ version: 'test' }) });
  try {
    await session.write(fixture(false)); await expect(session.end()).rejects.toThrow('External live codec unavailable');
    expect(session.failed).toBe(true);
  } finally { await session.stop(); }
}, 10000);
(ffmpeg ? test : test.skip)('refuses corrupt source audio instead of degrading a present audio stream', async () => {
  const input = fixture(false); let corrupt = 0;
  for (let at = 0; at + 188 <= input.length; at += 188) {
    expect(input[at]).toBe(0x47); if (((input[at + 1] & 31) << 8 | input[at + 2]) !== 257) continue;
    const adaptation = (input[at + 3] >> 4) & 3; if (!(adaptation & 1)) continue;
    let payload = at + (adaptation === 3 ? 5 + input[at + 4] : 4);
    if (input[at + 1] & 64) { expect(input.subarray(payload, payload + 3)).toEqual(Buffer.from([0, 0, 1])); payload += 9 + input[payload + 8]; }
    if (payload < at + 188) { input.fill(0, payload, at + 188); corrupt++; }
  }
  expect(corrupt).toBeGreaterThan(0);
  const session = await createExternalLiveCodec(options('opus'), { packet: async () => {} }, new globalThis.AbortController().signal,
    { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    await session.write(input); await expect(session.end()).rejects.toThrow('External live codec unavailable'); expect(session.failed).toBe(true);
  } finally { await session.stop(); input.fill(0); }
}, 10000);
(ffmpeg ? test : test.skip)('still fails corrupt AAC after healthy live video has started', async () => {
  const input = fixture(false, true, 10), damagedFrom = Math.floor(input.length * 0.75 / 188) * 188; let corrupt = 0;
  for (let at = damagedFrom; at + 188 <= input.length; at += 188) {
    if (((input[at + 1] & 31) << 8 | input[at + 2]) !== 257) continue;
    const adaptation = (input[at + 3] >> 4) & 3; if (!(adaptation & 1)) continue;
    let payload = at + (adaptation === 3 ? 5 + input[at + 4] : 4);
    if (input[at + 1] & 64) payload += 9 + input[payload + 8];
    if (payload < at + 188) { input.fill(0, payload, at + 188); corrupt++; }
  }
  expect(corrupt).toBeGreaterThan(0);
  let started!: () => void; const firstVideo = new Promise<void>(resolve => { started = resolve; }); let pictures = 0;
  const session = await createExternalLiveCodec(options('opus'), { packet: async packet => { if (packet.stream === 1) { pictures++; started(); } } },
    new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    for (let at = 0; at < damagedFrom; at += 4096) await session.write(input.subarray(at, Math.min(damagedFrom, at + 4096)));
    await withinRequestBudget(firstVideo, { deadline: Date.now() + 2000 }); expect(pictures).toBeGreaterThan(0);
    await expect((async () => {
      for (let at = damagedFrom; at < input.length; at += 4096) await session.write(input.subarray(at, at + 4096));
      await session.end();
    })()).rejects.toThrow('External live codec unavailable');
    await session.whenClosed; expect(session.failed).toBe(true);
  } finally { await session.stop(); input.fill(0); }
}, 10000);
(ffmpeg ? test : test.skip)('STOP before any input closes without launching a codec', async () => {
  let child: ReturnType<typeof spawn> | undefined;
  const session = await createExternalLiveCodec(options(), { packet: async () => {} }, new globalThis.AbortController().signal,
    { launch: (command, args, value) => { child = direct(command, args, value); return child; }, probe: async () => ({ version: 'test' }) });
  await session.stop(); expect(child).toBeUndefined(); expect(session.failed).toBe(false);
  await expect(session.write(Buffer.from([1]))).rejects.toThrow('External live codec unavailable');
});
test.each(['timeout', 'STOP'] as const)('bounds a timer-started prefix flush on %s and fences delayed child closure', async outcome => {
  jest.useFakeTimers();
  const write = jest.fn(), kill = jest.fn();
  const stdin = new Writable({ write }), stderr = new PassThrough();
  const outputs = [new PassThrough(), new PassThrough(), new PassThrough()];
  const child = Object.assign(new EventEmitter(), { stdin, stderr, stdio: [stdin, null, stderr, ...outputs], kill });
  const owner = new globalThis.AbortController();
  const session = await createExternalLiveCodec({ ...options(), ffmpegPath: process.execPath },
    { packet: async () => {} }, owner.signal, { launch: () => child as unknown as ChildProcess, probe: async () => ({ version: 'test' }) });
  try {
    await session.write(Buffer.from([0x47]));
    await jest.advanceTimersByTimeAsync(200);
    expect(write).toHaveBeenCalledTimes(1);
    const next = expect(session.write(Buffer.from([0]))).rejects.toThrow('External live codec unavailable');
    if (outcome === 'STOP') owner.abort();
    else await jest.advanceTimersByTimeAsync(2_000);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(write).toHaveBeenCalledTimes(1);
    expect(session.failed).toBe(outcome === 'timeout');
    stdin.destroy(); stderr.destroy(); for (const pipe of outputs) pipe.destroy();
    child.emit('close', null);
    await next;
    await session.whenClosed;
  } finally {
    const stopped = session.stop();
    for (const pipe of outputs) pipe.destroy();
    child.emit('close', null);
    await stopped;
    jest.useRealTimers();
  }
});
(ffmpeg ? test : test.skip)('shortens probing only after a fragmented random-access start identifies its video and audio', async () => {
  const input = fixture(false);
  const profile = jest.fn(), packets = jest.fn(async () => {});
  const session = await createExternalLiveCodec(options('opus'), { packet: packets, probeProfile: profile },
    new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    for (let at = 0; at < input.length; at += 311) await session.write(input.subarray(at, at + 311));
    await session.end();
    expect(profile).toHaveBeenCalledTimes(1);
    expect(profile).toHaveBeenCalledWith(true, 'ready', 'bootstrap', '1b,0f');
    expect(packets).toHaveBeenCalled();
  } finally { await session.stop(); input.fill(0); }
});
(ffmpeg ? test : test.skip)('rechecks the final undersized fragment when the startup prefix timer expires', async () => {
  const input = fixture(false), profile = jest.fn();
  let ready!: () => void;
  const selected = new Promise<void>(resolve => { ready = resolve; });
  const session = await createExternalLiveCodec(options('opus'), {
    packet: async () => {}, probeProfile: (...args) => { profile(...args); ready(); },
  }, new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    let length = 188;
    while (length <= input.length && classifyLiveProbeBootstrap(input.subarray(0, length), true) !== 'ready') length += 188;
    expect(length).toBeLessThanOrEqual(input.length);
    await session.write(input.subarray(0, length - 1));
    await session.write(input.subarray(length - 1, length));
    expect(profile).not.toHaveBeenCalled();
    await withinRequestBudget(selected, { deadline: Date.now() + 2000 });
    expect(profile).toHaveBeenCalledWith(true, 'ready', 'timer', '1b,0f');
    if (length < input.length) await session.write(input.subarray(length));
    await session.end();
  } finally { await session.stop(); input.fill(0); }
});
(ffmpeg ? test : test.skip)('recognizes delayed tables and an IDR whose optional transport hint is absent', async () => {
  const input = fixture(false);
  const tables: Buffer[] = [], media: Buffer[] = [];
  for (let at = 0; at + 188 <= input.length; at += 188) {
    const packet = input.subarray(at, at + 188);
    const pid = ((packet[1] & 31) << 8) | packet[2];
    if (pid === 0 || pid === 4096) tables.push(packet);
    else {
      if (pid === 256 && packet[3] & 32 && packet[4]) packet[5] &= ~0x40;
      media.push(packet);
    }
  }
  expect(classifyLiveProbeBootstrap(Buffer.concat(media), true)).toBe('pat-missing');
  expect(classifyLiveProbeBootstrap(tables[0], true)).toBe('pmt-missing');
  expect(classifyLiveProbeBootstrap(Buffer.concat([...media, ...tables]), true)).toBe('ready');
  const profile = jest.fn(), packets = jest.fn(async () => {});
  const session = await createExternalLiveCodec(options('opus'), { packet: packets, probeProfile: profile },
    new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    await session.write(Buffer.concat([...media, ...tables]));
    await session.end();
    expect(profile).toHaveBeenCalledWith(true, 'ready', 'bootstrap', '1b,0f');
    expect(packets).toHaveBeenCalled();
  } finally { await session.stop(); input.fill(0); }
});
(ffmpeg ? test : test.skip)('retains fast video startup for recognized but unselected LATM audio', async () => {
  const input = fixture(true);
  const profile = jest.fn(), packets = jest.fn(async () => {});
  const session = await createExternalLiveCodec(options(), { packet: packets, probeProfile: profile },
    new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    await session.write(input);
    await session.end();
    expect(profile).toHaveBeenCalledWith(true, 'ready', 'bootstrap', '1b,11');
    expect(packets).toHaveBeenCalled();
  } finally { await session.stop(); input.fill(0); }
});
(ffmpeg ? test : test.skip).each([false, true])('uses the first declared AAC stream for fast startup (delayed=%s)', async delayed => {
  const input = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=32x16:rate=5:duration=0.8',
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=0.8',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=16000:duration=0.8',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'],
  { timeout: 5000, maxBuffer: 1024 * 1024 });
  const withoutFirstAudio: Buffer[] = [], firstAudio: Buffer[] = [], duplicate = Buffer.from(input);
  for (let at = 0; at + 188 <= input.length; at += 188) {
    const pid = ((input[at + 1] & 31) << 8) | input[at + 2];
    (pid === 257 ? firstAudio : withoutFirstAudio).push(input.subarray(at, at + 188));
    if (pid === 4096 && input[at + 1] & 64) {
      const section = at + 5 + input[at + 4];
      const streams = section + 12 + (input.readUInt16BE(section + 10) & 4095);
      expect(input.readUInt16BE(streams + 11) & 8191).toBe(258);
      duplicate.writeUInt16BE(0xe101, streams + 11);
    }
  }
  expect(classifyLiveProbeBootstrap(Buffer.concat(withoutFirstAudio), true)).toBe('first-aac-pending');
  expect(classifyLiveProbeBootstrap(duplicate, true)).toBe('stream-map-unsupported');
  const profile = jest.fn(), audio: Buffer[] = [];
  let ready!: () => void;
  const selected = new Promise<void>(resolve => { ready = resolve; });
  const session = await createExternalLiveCodec(options('pcma', 8000), {
    packet: async packet => { if (packet.stream === 2) audio.push(Buffer.from(packet.data)); },
    probeProfile: (...args) => { profile(...args); ready(); },
  }, new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    if (delayed) {
      await session.write(Buffer.concat(withoutFirstAudio));
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(profile).not.toHaveBeenCalled();
      await session.write(Buffer.concat(firstAudio));
      await withinRequestBudget(selected, { deadline: Date.now() + 1000 });
    } else await session.write(input);
    await session.end();
    expect(profile).toHaveBeenCalledWith(true, 'ready', expect.any(String), '1b,0f,0f');
    expect(audio.length).toBeGreaterThan(0);
    expect(Buffer.concat(audio).every(byte => byte === 0xd5)).toBe(true);
  } finally { await session.stop(); input.fill(0); duplicate.fill(0); }
});
(ffmpeg ? test : test.skip).each(['registered-klv', 'ambiguous-private'])('classifies a PMT with %s data and records only stream types', async format => {
  const input = fixture(false), inventory: LiveProbeInventory = {};
  for (let at = 0; at + 188 <= input.length; at += 188) {
    if (((input[at + 1] & 31) << 8 | input[at + 2]) !== 4096 || !(input[at + 1] & 64)) continue;
    const section = at + 5 + input[at + 4];
    const size = input.readUInt16BE(section + 1) & 4095, crc = section + 3 + size - 4;
    const descriptor = format === 'registered-klv' ? Buffer.from([5, 4, 0x4b, 0x4c, 0x56, 0x41]) : Buffer.alloc(0);
    input.writeUInt16BE(0xb000 | (size + 5 + descriptor.length), section + 1);
    Buffer.from([0x06, 0xe3, 0x21, 0xf0, descriptor.length]).copy(input, crc);
    descriptor.copy(input, crc + 5);
    const checksumAt = crc + 5 + descriptor.length;
    let checksum = -1;
    for (const byte of input.subarray(section, checksumAt)) {
      checksum ^= byte << 24;
      for (let bit = 0; bit < 8; bit++) checksum = (checksum << 1) ^ (checksum < 0 ? 0x04c11db7 : 0);
    }
    input.writeUInt32BE(checksum >>> 0, checksumAt);
  }
  expect(classifyLiveProbeBootstrap(input, true, inventory)).toBe(format === 'registered-klv' ? 'ready' : 'stream-map-unsupported');
  expect(inventory.types).toEqual([0x1b, 0x0f, 0x06]);
  const profile = jest.fn(), packets = jest.fn(async () => {});
  const session = await createExternalLiveCodec(options('opus'), { packet: packets, probeProfile: profile },
    new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    await session.write(input);
    await session.end();
    expect(profile).toHaveBeenCalledWith(format === 'registered-klv',
      format === 'registered-klv' ? 'ready' : 'stream-map-unsupported',
      format === 'registered-klv' ? 'bootstrap' : 'end', '1b,0f,06');
    expect(packets).toHaveBeenCalled();
  } finally { await session.stop(); input.fill(0); }
});
(ffmpeg ? test : test.skip).each([0, 4])('plays a paced four-second GOP source starting at picture %d', async first => {
  const input = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'lavfi',
    '-i', 'testsrc2=size=32x16:rate=10:duration=6', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0',
    '-g', '40', '-x264-params', 'scenecut=0:repeat-headers=1:annexb=1',
    '-mpegts_flags', 'pat_pmt_at_frames', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1'],
  { timeout: 5000, maxBuffer: 1024 * 1024 });
  const tables: number[] = [];
  for (let at = 0; at + 188 <= input.length; at += 188) {
    if ((input[at + 1] & 31) === 0 && input[at + 2] === 0) tables.push(at);
  }
  expect(tables).toHaveLength(60);
  const profile = jest.fn(), packets = jest.fn(async () => {});
  const session = await createExternalLiveCodec(options(), { packet: packets, probeProfile: profile },
    new globalThis.AbortController().signal, { launch: direct, probe: async () => ({ version: 'test' }) });
  try {
    for (let i = first; i < tables.length; i++) {
      if (i !== first) await new Promise(resolve => setTimeout(resolve, 100));
      const chunk = input.subarray(tables[i], tables[i + 1] ?? input.length);
      for (let at = 0; at < chunk.length; at += 311) await session.write(chunk.subarray(at, at + 311));
    }
    await session.end();
    expect(profile).toHaveBeenCalledTimes(1);
    expect(profile).toHaveBeenCalledWith(first === 0, first === 0 ? 'ready' : 'random-access-unconfirmed',
      first === 0 ? 'bootstrap' : 'timer', '1b');
    expect(packets).toHaveBeenCalledTimes(first === 0 ? 60 : 20);
  } finally { await session.stop(); input.fill(0); }
}, 15000);
(ffmpeg ? test : test.skip).each(['exhaust', 'cancel'] as const)('bounds incomplete keyframe discovery and closes its child on %s', async action => {
  const input = execFileSync(ffmpeg!, ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=16x16:rate=10:duration=7',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', '100', '-x264-params', 'scenecut=0:repeat-headers=1:annexb=1',
    '-mpegts_flags', 'pat_pmt_at_frames', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1'], { timeout: 5000, maxBuffer: 1024 * 1024 });
  let table = 0, pictures = 0, join = 0;
  for (let at = 0; at < input.length; at += 188) {
    expect(input[at]).toBe(0x47); const pid = ((input[at + 1] & 31) << 8) | input[at + 2];
    if (pid === 0) table = at;
    if (pid === 256 && (input[at + 1] & 64) && pictures++ === 2) { join = table; break; }
  }
  expect(join).toBeGreaterThan(0);
  const owner = new globalThis.AbortController(), packets = jest.fn(), profile = jest.fn(); let child: ReturnType<typeof spawn> | undefined;
  const session = await createExternalLiveCodec(options(), { packet: packets, probeProfile: profile }, owner.signal,
    { launch: (command, args, value) => { child = direct(command, args, value); return child; }, probe: async () => ({ version: 'test' }) });
  try {
    const tail = input.subarray(join, action === 'cancel' ? join + 188 * 3 : input.length);
    for (let at = 0; at < tail.length; at += 4096) {
      try { await session.write(tail.subarray(at, at + 4096)); }
      catch { if (action !== 'exhaust') throw new Error('Unexpected discovery write failure'); break; }
    }
    // No END: missing decoder bootstrap must hit the discovery budget, or STOP
    // must cancel a still-starved discovery without waiting for that budget.
    if (action === 'cancel') owner.abort();
    await withinRequestBudget(session.whenClosed, { deadline: Date.now() + 2000 });
    if (action === 'exhaust') expect(profile).toHaveBeenCalledWith(false, 'random-access-unconfirmed', expect.any(String), '1b');
    if (child) expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(session.failed).toBe(action === 'exhaust'); expect(packets).not.toHaveBeenCalled();
  } finally { await session.stop(); input.fill(0); }
}, 10000);
test('arguments admit only pipes and numeric profiles, never controller keys or provider URLs', () => {
  const args = liveFfmpegArguments(options('opus')); expect(args).toContain('pipe:0'); expect(args.join(' ')).not.toMatch(/srtp|rtsp|https?:/);
  expect(args).toContain('pipe'); expect(args.join(' ')).toContain('showinfo@blink_source');
});

test.each([['opus', 16000, 'libopus'], ['pcma', 8000, 'pcm_alaw'], ['pcmu', 8000, 'pcm_mulaw']] as const)(
  'maps %s and the live encoding preset to FFmpeg options', (codec, rate, encoder) => {
    const selected = options(codec, rate);
    for (const preset of ['veryfast', 'ultrafast'] as const) {
      const args = liveFfmpegArguments({ ...selected, video: { ...selected.video, softwarePreset: preset } });
      const flag = (name: string) => args[args.indexOf(name) + 1];
      expect(flag('-preset')).toBe(preset);
      expect(flag('-c:a')).toBe(encoder);
      expect(flag('-ar')).toBe(String(rate));
      expect(flag('-b:v')).toBe('100000');
      expect(flag('-maxrate:v')).toBe('100000');
      expect(flag('-bufsize:v')).toBe('200000');
      if (codec === 'opus') {
        expect(flag('-b:a')).toBe('24000');
        expect(flag('-frame_duration')).toBe('20');
      } else {
        expect(args).not.toContain('-b:a');
      }
      if (codec === 'opus' && preset === 'ultrafast') expect(flag('-compression_level')).toBe('3');
      else expect(args).not.toContain('-compression_level');
    }
  });
