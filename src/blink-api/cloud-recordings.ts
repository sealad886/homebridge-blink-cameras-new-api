import { isBlinkMotionDevice, parseBlinkOffsetTimestamp, type BlinkMotionDevice } from './motion-events';

export interface CloudRecordingDevice extends BlinkMotionDevice {
  mediaDeviceType: string;
}

export interface CloudRecordingClip {
  mediaId: string;
  recordedAt: number;
  location: string;
  cameraId: string;
}

export function isCloudRecordingDevice(device: unknown): device is CloudRecordingDevice {
  return isBlinkMotionDevice(device) && ['camera', 'owl', 'doorbell'].includes(device.target)
    && typeof (device as CloudRecordingDevice).mediaDeviceType === 'string'
    && /^[a-z][a-z0-9_]{0,63}$/.test((device as CloudRecordingDevice).mediaDeviceType);
}

function exactMediaId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value)
    && (value.length < 19 || value <= '9223372036854775807')) return value;
}

/** The catalog supplies the address. Validate the historical Blink clip route at the current shared origin. */
export function cloudRecordingPath(location: unknown, origin: string, accountId: number, mediaId: string): string | undefined {
  if (typeof location !== 'string' || !exactMediaId(mediaId)) return;
  const expected = `/api/v2/accounts/${accountId}/media/clip/${mediaId}.mp4`;
  if (location === expected || location === `${origin}${expected}`) return expected.slice(1);
}

function deviceKey(networkId: unknown, deviceType: unknown, deviceId: unknown): string | undefined {
  if (typeof networkId !== 'number' || !Number.isSafeInteger(networkId) || networkId <= 0
    || typeof deviceId !== 'number' || !Number.isSafeInteger(deviceId) || deviceId <= 0
    || typeof deviceType !== 'string') return;
  return `${networkId}:${deviceType}:${deviceId}`;
}

export function decodeCloudRecordingPage(value: unknown, devices: readonly CloudRecordingDevice[],
  from: number, through: number, origin: string): { clips: CloudRecordingClip[]; cursor: string | null | undefined } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Blink cloud catalog.');
  const { media, pagination_key: paginationKey } = value as Record<string, unknown>;
  if (!Array.isArray(media) || media.length > 1000) throw new Error('Invalid Blink cloud catalog.');
  const bindings = new Map(devices.map(device => [deviceKey(device.networkId, device.target, device.providerId), device]));
  const clips: CloudRecordingClip[] = [];
  for (const row of media) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const fields = row as Record<string, unknown>;
    const device = bindings.get(deviceKey(fields.network_id, fields.device, fields.device_id));
    if (!device || fields.type !== 'video' || (fields.deleted != null && fields.deleted !== false)
      || (fields.partial != null && fields.partial !== false)
      || (fields.no_media_reason != null && fields.no_media_reason !== 'none')) continue;
    const mediaId = exactMediaId(fields.id);
    if (!mediaId) throw new Error('Invalid Blink cloud media identifier.');
    const recordedAt = parseBlinkOffsetTimestamp(fields.clip_start_millis);
    if (recordedAt === null || recordedAt < from || recordedAt > through) continue;
    const createdAt = parseBlinkOffsetTimestamp(fields.created_at);
    if (fields.created_at != null && (createdAt === null || createdAt < recordedAt)) continue;
    const location = fields.media;
    if (typeof location === 'string' && cloudRecordingPath(location, origin, device.accountId, mediaId)) {
      clips.push({ mediaId, recordedAt, location, cameraId: device.cameraId });
    }
  }
  return { clips, cursor: paginationKey === null ? null : exactMediaId(paginationKey) };
}
