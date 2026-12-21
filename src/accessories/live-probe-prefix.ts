import type { Buffer } from 'node:buffer';

/** Recognize a narrow MPEG-TS start. FFmpeg handles everything outside this shape. */
export type LiveProbeBootstrap = 'ready' | 'transport-unconfirmed' | 'pat-missing' | 'pat-unsupported' | 'pmt-missing'
  | 'pmt-unsupported' | 'stream-map-unsupported' | 'video-unconfirmed' | 'random-access-unconfirmed' | 'audio-unconfirmed'
  | 'first-aac-pending' | 'first-aac-header-short' | 'first-aac-header-unconfirmed';

function currentPsi(bytes: Buffer, start: number, end: number): boolean {
  if (!(bytes[start + 5] & 1)) return false;
  let checksum = -1;
  for (let index = start; index < end; index++) {
    checksum ^= bytes[index] << 24;
    for (let bit = 0; bit < 8; bit++) checksum = (checksum << 1) ^ (checksum < 0 ? 0x04c11db7 : 0);
  }
  return checksum === 0;
}

export interface LiveProbeInventory { types?: number[]; truncated?: boolean }

export function classifyLiveProbeBootstrap(bytes: Buffer, audio: boolean, inventory?: LiveProbeInventory): LiveProbeBootstrap {
  let pmt = -1, video = -1, aac = -1, videoStarted = false, idr = false, audioStarted = false;
  let patStart = 0, patEnd = 0, firstMapOffset = -1;
  let dualAac = false, audioPesSeen = false, audioHeaderShort = false;
  let nals = 0, prefix = 0, nextNal = false;
  for (let at = 0; at + 188 <= bytes.length; at += 188) {
    const end = at + 188;
    if (bytes[at] !== 0x47 || bytes[at + 1] & 0x80 || bytes[at + 3] & 0xc0) return 'transport-unconfirmed';
    const pid = ((bytes[at + 1] & 31) << 8) | bytes[at + 2];
    const start = (bytes[at + 1] & 64) !== 0;
    const flags = bytes[at + 3];
    if (!(flags & 16)) continue;
    let payload = at + 4;
    if (flags & 32) payload += 1 + bytes[payload];
    if (payload >= end) return 'transport-unconfirmed';
    if (start && (pid === 0 || pid === pmt)) {
      if (at === firstMapOffset) continue;
      const unsupported = pid === 0 ? 'pat-unsupported' : 'pmt-unsupported';
      payload += 1 + bytes[payload];
      if (payload + 8 > end) return unsupported;
      const tableEnd = payload + 3 + ((bytes[payload + 1] & 15) << 8) + bytes[payload + 2] - 4;
      if (tableEnd < payload + 8 || tableEnd + 4 > end || bytes[payload + 6] || bytes[payload + 7]) return unsupported;
      if (pid === 0) {
        if (bytes[payload] !== 0 || tableEnd !== payload + 12 || !bytes.readUInt16BE(payload + 8)) return unsupported;
        const pmtPid = bytes.readUInt16BE(payload + 10) & 8191;
        if (pmtPid < 16 || pmtPid === 8191 || (pmt >= 0 && pmt !== pmtPid)) return unsupported;
        pmt = pmtPid;
        patStart = payload; patEnd = tableEnd + 4;
      } else {
        if (bytes[payload] !== 2 || payload + 12 > tableEnd) return unsupported;
        let stream = payload + 12 + (bytes.readUInt16BE(payload + 10) & 4095);
        let videoPid = -1, audioPid = -1, aacCount = 0, streamCount = 0, unknown = false, latm = false;
        const types = inventory ? [] as number[] : undefined, pids = new Set<number>();
        for (; stream + 5 <= tableEnd; stream += 5 + (bytes.readUInt16BE(stream + 3) & 4095)) {
          const type = bytes[stream], descriptors = bytes.readUInt16BE(stream + 3) & 4095;
          const streamPid = bytes.readUInt16BE(stream + 1) & 8191;
          if (streamCount++ === 8) {
            if (inventory) { inventory.types = types; inventory.truncated = true; }
            return 'stream-map-unsupported';
          }
          types?.push(type);
          if (stream + 5 + descriptors > tableEnd) return unsupported;
          unknown ||= streamPid < 16 || streamPid === 8191 || streamPid === pmt || pids.has(streamPid);
          pids.add(streamPid);
          if (type === 0x1b && videoPid < 0) videoPid = streamPid;
          else if (type === 0x0f) { if (++aacCount === 1 && audio) audioPid = streamPid; }
          else if (type === 0x11) latm = true;
          // FFmpeg recognizes these exact registrations as data. No further
          // descriptor may override the stream's media type.
          else if (type === 0x06 && descriptors === 6 && bytes[stream + 5] === 5 && bytes[stream + 6] === 4 &&
            [0x4b4c5641, 0x49443320].includes(bytes.readUInt32BE(stream + 7))) continue;
          else unknown = true;
        }
        if (stream !== tableEnd) return unsupported;
        if (inventory) { inventory.types = types; inventory.truncated = false; }
        if (unknown || videoPid < 0) return 'stream-map-unsupported';
        if (audio && (audioPid < 0 || latm)) return 'audio-unconfirmed';
        if (audio && aacCount > 1) {
          // In a single program FFmpeg discovers these streams in PMT order.
          // Keep the first declared AAC PID, matching -map 0:a:0.
          if (aacCount !== 2 || streamCount !== 3) return 'stream-map-unsupported';
          if (!currentPsi(bytes, patStart, patEnd)) return 'pat-unsupported';
          if (bytes.readUInt16BE(patStart + 8) !== bytes.readUInt16BE(payload + 3) || !currentPsi(bytes, payload, tableEnd + 4)) return 'pmt-unsupported';
        }
        if (video >= 0 && (video !== videoPid || aac !== audioPid)) return 'stream-map-unsupported';
        dualAac = audio && aacCount === 2;
        // The stream map may follow the first PES. Check from the start so
        // preceding non-random-access video cannot masquerade as startup.
        if (video < 0) { firstMapOffset = at; at = -188; }
        video = videoPid;
        aac = audioPid;
      }
    } else if ((pid === video && !idr) || (audio && pid === aac && !audioStarted)) {
      if (start) {
        if (pid === aac) audioPesSeen = true;
        if (pid === video && videoStarted) return 'random-access-unconfirmed';
        if (payload + 9 > end ||
          bytes[payload] !== 0 || bytes[payload + 1] !== 0 || bytes[payload + 2] !== 1) return pid === video ? 'video-unconfirmed' : 'audio-unconfirmed';
        payload += 9 + bytes[payload + 8];
        if (payload >= end) return pid === video ? 'video-unconfirmed' : dualAac ? 'first-aac-header-short' : 'audio-unconfirmed';
        if (pid === video) videoStarted = true;
        else if (payload + 7 > end) audioHeaderShort = true;
        else if (bytes[payload] === 0xff && (bytes[payload + 1] & 0xf6) === 0xf0) {
          const rateIndex = (bytes[payload + 2] >> 2) & 15;
          const frameLength = ((bytes[payload + 3] & 3) << 11) | (bytes[payload + 4] << 3) | (bytes[payload + 5] >> 5);
          audioStarted = rateIndex <= 12 && frameLength > (bytes[payload + 1] & 1 ? 7 : 9);
        }
      }
      if (pid === video) {
        if (!videoStarted) return 'video-unconfirmed';
        for (; payload < end; payload++) {
          const byte = bytes[payload];
          if (nextNal) {
            if (byte & 0x80) return 'video-unconfirmed';
            const type = byte & 31;
            if (type === 7) nals |= 1;
            if (type === 8) nals |= 2;
            if (type >= 1 && type <= 5) {
              if (type !== 5 || nals !== 3) return 'random-access-unconfirmed';
              idr = true;
              break;
            }
          }
          nextNal = byte === 1 && prefix >= 2;
          prefix = byte === 0 ? prefix + 1 : 0;
        }
      }
    }
    if (idr && (!audio || audioStarted)) return 'ready';
  }
  if (pmt < 0) return 'pat-missing';
  if (video < 0) return 'pmt-missing';
  if (idr && dualAac) return !audioPesSeen ? 'first-aac-pending'
    : audioHeaderShort ? 'first-aac-header-short' : 'first-aac-header-unconfirmed';
  return idr ? 'audio-unconfirmed' : 'video-unconfirmed';
}
