import * as hap from 'hap-nodejs';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import type { PlatformAccessory } from 'homebridge';
import { CameraAccessory } from '../src/accessories/camera';
import { DoorbellAccessory } from '../src/accessories/doorbell';
import { OwlAccessory } from '../src/accessories/owl';
import { snapshotNativeRecordingConfiguration } from '../src/accessories/native-recording-preparation';
import { resolveStreamingConfig } from '../src/accessories/camera-source';
import type { BlinkCamerasPlatform } from '../src/platform';

function selectedConfiguration(rate: number, { profile = 0, level = 2, resolution = [1280, 720, 15],
  trigger = hap.EventTriggerOption.MOTION }: { profile?: number; level?: number; resolution?: readonly [number, number, number]; trigger?: number } = {}): string {
  const integer = (value: number, bytes = 4) => {
    const data = Buffer.alloc(bytes);
    if (bytes === 8) data.writeBigUInt64LE(BigInt(value)); else data.writeUIntLE(value, 0, bytes);
    return data;
  };
  const container = hap.encode(1, integer(4000), 2, integer(trigger, 8), 3, hap.encode(1, 0, 2, hap.encode(1, integer(4000))));
  const video = hap.encode(1, 0, 2, hap.encode(1, profile, 2, level, 3, integer(500), 4, integer(1000)),
    3, hap.encode(1, integer(resolution[0], 2), 2, integer(resolution[1], 2), 3, resolution[2]));
  const audio = hap.encode(1, 0, 2, hap.encode(1, 1, 2, 0, 3, rate, 4, integer(32)));
  return hap.encode(1, container, 2, video, 3, audio).toString('base64');
}

describe('native recording HomeKit assembly', () => {
  function setup(exposeMotionDetected: boolean, homeKitSecureVideo: boolean, kind: 'camera' | 'doorbell' | 'owl' = 'camera', enableAudio = true,
    accessory = new hap.Accessory('Entry', hap.uuid.generate(`assembly-${exposeMotionDetected}-${homeKitSecureVideo}`))) {
    const cachedMotion = accessory.getServiceById(hap.Service.MotionSensor, 'motion-sensor')
      ?? accessory.addService(hap.Service.MotionSensor, 'Entry Motion Sensor', 'motion-sensor');
    const policyChanged = jest.fn().mockResolvedValue(undefined), apiClient = { enableCameraMotion: jest.fn(), disableCameraMotion: jest.fn() };
    const platform = {
      config: { exposeMotionDetected, deviceSettingOverrides: [{ deviceIdentifier: `${kind}:40`, homeKitSecureVideo }] },
      Service: hap.Service, Characteristic: hap.Characteristic,
      api: { hap, updatePlatformAccessories: jest.fn() }, apiClient,
      log: { info: jest.fn(), debug: jest.fn(), error: jest.fn() },
      streamingConfig: resolveStreamingConfig({ enabled: false, audio: { enabled: enableAudio } }),
      getDeviceMotionTimeout: () => 1000, getDeviceInputQuality: () => 'auto', isOperational: () => true, isMediaAvailable: () => true, isTemperatureEnabled: () => false,
      getNativeRecordingPreparation: () => ({ admit: (work: () => Promise<unknown>) => work() }),
      nativeRecordingPolicyChanged: policyChanged, nativeRecordingDeliveryOutcome: jest.fn(),
    };
    const Handler = { camera: CameraAccessory, doorbell: DoorbellAccessory, owl: OwlAccessory }[kind];
    const handler = new Handler(platform as unknown as BlinkCamerasPlatform, accessory as unknown as PlatformAccessory,
      { id: 40, network_id: 20, name: 'Native Entry', enabled: true });
    return { accessory, handler, policyChanged, apiClient, cachedMotion };
  }

  it('keeps public PIR motion separate from the hidden HomeKit recording trigger', async () => {
    jest.useFakeTimers();
    try {
      const f = setup(true, true);
      const publicMotion = f.accessory.getServiceById(hap.Service.MotionSensor, 'motion-sensor')!;
      const internalMotion = f.accessory.getServiceById(hap.Service.MotionSensor, 'native-recording-motion')!;
      const recording = f.handler.getNativeRecordingDelegate()!;
      expect(publicMotion).toBe(f.cachedMotion);
      expect(publicMotion.getCharacteristic(hap.Characteristic.Name).value).toBe('Entry Motion Detected');
      expect(internalMotion.isHiddenService).toBe(true);
      f.handler.triggerMotion(1000);
      expect(publicMotion.getCharacteristic(hap.Characteristic.MotionDetected).value).toBe(true);
      expect(internalMotion.getCharacteristic(hap.Characteristic.MotionDetected).value).toBe(false);
      await expect(recording.handleRecordingStreamRequest(1).next()).rejects.toMatchObject({
        reason: hap.HDSProtocolSpecificErrorReason.NOT_ALLOWED,
      });
      expect(f.apiClient.enableCameraMotion).not.toHaveBeenCalled();
      expect(f.apiClient.disableCameraMotion).not.toHaveBeenCalled();
      await recording.stop();
      jest.advanceTimersByTime(1000);
    } finally { jest.useRealTimers(); }
  });

  it.each(['camera', 'doorbell', 'owl'] as const)('restores %s motion services inactive and removes the legacy public recording link', async kind => {
    const before = setup(true, true, kind);
    const characteristic = hap.Characteristic.MotionDetected;
    const hidden = before.accessory.getServiceById(hap.Service.MotionSensor, 'native-recording-motion')!;
    const recording = before.accessory.getService(hap.Service.CameraRecordingManagement)!;
    const otherSensor = before.accessory.addService(hap.Service.OccupancySensor, 'Other Sensor', 'other-sensor');
    recording.addLinkedService(before.cachedMotion);
    recording.addLinkedService(otherSensor);
    before.cachedMotion.getCharacteristic(characteristic).updateValue(true);
    hidden.getCharacteristic(characteristic).updateValue(true);
    const restored = hap.Accessory.deserialize(globalThis.structuredClone(hap.Accessory.serialize(before.accessory)));
    await before.handler.shutdown();
    const after = setup(true, true, kind, true, restored);
    try {
      const publicMotion = after.cachedMotion.getCharacteristic(characteristic);
      const recordingMotion = restored.getServiceById(hap.Service.MotionSensor, 'native-recording-motion')!;
      const links = restored.getService(hap.Service.CameraRecordingManagement)!.linkedServices;
      expect(publicMotion.value).toBe(false);
      expect(recordingMotion.getCharacteristic(characteristic).value).toBe(false);
      expect(links).toContain(recordingMotion);
      expect(links).not.toContain(after.cachedMotion);
      expect(links).toContain(restored.getServiceById(hap.Service.OccupancySensor, 'other-sensor'));

      const changes = jest.fn();
      publicMotion.on('change', changes);
      after.handler.triggerMotion();
      expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ oldValue: false, newValue: true }));
      expect(recordingMotion.getCharacteristic(characteristic).value).toBe(false);
    } finally {
      await after.handler.shutdown();
    }
    expect(after.cachedMotion.getCharacteristic(characteristic).value).toBe(false);
  });

  it('sends a cancelled HDS close after a valid open without an offered clip', async () => {
    const registration = jest.spyOn(hap.DataStreamManagement.prototype, 'onRequestMessage');
    const f = setup(true, true);
    try {
      const recording = f.accessory.getService(hap.Service.CameraRecordingManagement)!;
      await recording.getCharacteristic(hap.Characteristic.SelectedCameraRecordingConfiguration)
        .handleSetRequest(selectedConfiguration(hap.AudioRecordingSamplerate.KHZ_16));
      await recording.getCharacteristic(hap.Characteristic.Active).handleSetRequest(hap.Characteristic.Active.ACTIVE);
      const open = registration.mock.calls.find(([protocol, topic]) => protocol === 'dataSend' && topic === 'open')![2];
      const connection = Object.assign(new EventEmitter(), {
        sendResponse: jest.fn(), sendEvent: jest.fn(),
        addProtocolHandler: jest.fn(), removeProtocolHandler: jest.fn(), isConsideredClosed: () => false,
      });
      open(connection as unknown as hap.DataStreamConnection, 2, { streamId: 1, target: 'controller', type: 'ipcamera.recording' });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(connection.sendResponse).toHaveBeenCalledWith('dataSend', 'open', 2, hap.HDSStatus.SUCCESS, { status: hap.HDSStatus.SUCCESS });
      expect(connection.sendEvent).toHaveBeenCalledTimes(1);
      expect(connection.sendEvent).toHaveBeenCalledWith('dataSend', 'close', {
        streamId: 1, reason: hap.HDSProtocolSpecificErrorReason.CANCELLED,
      });
    } finally {
      registration.mockRestore();
      await f.handler.shutdown();
    }
  });

  it('permits HSV without public motion exposure, preserving the separate writable motion switch', async () => {
    const f = setup(false, true);
    expect(f.accessory.getServiceById(hap.Service.MotionSensor, 'motion-sensor')).toBeUndefined();
    expect(f.accessory.getServiceById(hap.Service.MotionSensor, 'native-recording-motion')).toBeDefined();
    expect(f.accessory.getServiceById(hap.Service.Switch, 'motion-switch')).toBeDefined();
    expect(f.handler.getNativeRecordingDelegate()).toBeDefined();
    await f.handler.getNativeRecordingDelegate()!.stop();
  });

  it('does not add a recording controller when HSV is disabled', () => {
    const f = setup(true, false);
    expect(f.handler.getNativeRecordingDelegate()).toBeUndefined();
    expect(f.accessory.getServiceById(hap.Service.MotionSensor, 'native-recording-motion')).toBeUndefined();
  });

  it('binds recording, camera, and audio permission writes to the installed HAP management services', async () => {
    const f = setup(true, true), delegate = f.handler.getNativeRecordingDelegate()!;
    const recording = f.accessory.getService(hap.Service.CameraRecordingManagement)!;
    const operating = f.accessory.getService(hap.Service.CameraOperatingMode)!;
    const set = (service: hap.Service, characteristic: typeof hap.Characteristic.Active | typeof hap.Characteristic.RecordingAudioActive
      | typeof hap.Characteristic.HomeKitCameraActive, value: boolean | number) => new Promise<void>((resolve, reject) => {
      service.getCharacteristic(characteristic).setValue(value, error => error ? reject(error) : resolve());
    });
    expect(delegate.policy.recordingActive).toBe(false);
    await set(recording, hap.Characteristic.Active, hap.Characteristic.Active.ACTIVE);
    expect(delegate.policy.recordingActive).toBe(true);
    await set(recording, hap.Characteristic.RecordingAudioActive, true);
    expect(delegate.policy.audioActive).toBe(true);
    await set(operating, hap.Characteristic.HomeKitCameraActive, false);
    expect(delegate.policy.cameraActive).toBe(false); expect(delegate.policy.allowed).toBe(false);
    f.handler.updateAvailability();
    expect(delegate.policy.cameraActive).toBe(false);
    expect(f.policyChanged).toHaveBeenCalledWith('camera', 40, expect.objectContaining({ cameraActive: false, audioActive: true }));
    await delegate.stop();
  });

  it('keeps the doorbell ring event without publishing a ready recording trigger', async () => {
    const f = setup(true, true, 'doorbell');
    const event = f.accessory.getService(hap.Service.Doorbell)!.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent);
    const received = jest.fn(); event.on('change', received);
    try {
      const recording = f.accessory.getService(hap.Service.CameraRecordingManagement)!;
      const delegate = f.handler.getNativeRecordingDelegate()!;
      await recording.getCharacteristic(hap.Characteristic.Active).handleSetRequest(1);
      await recording.getCharacteristic(hap.Characteristic.SelectedCameraRecordingConfiguration)
        .handleSetRequest(selectedConfiguration(hap.AudioRecordingSamplerate.KHZ_16, { trigger: hap.EventTriggerOption.DOORBELL }));
      expect(delegate.policy).toMatchObject({ recordingActive: true, configured: false, allowed: false });
      expect(received).not.toHaveBeenCalled();
      (f.handler as DoorbellAccessory).triggerRing();
      expect(received).toHaveBeenCalledTimes(1);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ newValue: hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS }));
      const trigger = f.accessory.getServiceById(hap.Service.MotionSensor, 'native-recording-motion')!;
      expect(trigger.getCharacteristic(hap.Characteristic.MotionDetected).value).toBe(false);
    } finally { await f.handler.shutdown(); }
  });

  it.each([false, true])('enforces global audio permission independently of Home recording choices (%s)', async enableAudio => {
    const f = setup(true, true, 'camera', enableAudio), delegate = f.handler.getNativeRecordingDelegate()!;
    const management = f.accessory.getService(hap.Service.CameraRecordingManagement)!;
    const audio = management.getCharacteristic(hap.Characteristic.RecordingAudioActive);
    delegate.updateRecordingConfiguration({
      prebufferLength: 4000, eventTriggerTypes: [1], mediaContainerConfiguration: { type: 0, fragmentLength: 1000 },
      videoCodec: { type: 0, resolution: [1280, 720, 15], parameters: { profile: 0, level: 2, bitRate: 500, iFrameInterval: 1000 } },
      audioCodec: { type: 0, samplerate: 1, audioChannels: 1, bitrateMode: 0, bitrate: 32 },
    });
    const set = (characteristic: hap.Characteristic, value: boolean) => new Promise<void>((resolve, reject) => {
      characteristic.setValue(value, error => error ? reject(error) : resolve());
    });
    try {
      await set(management.getCharacteristic(hap.Characteristic.Active), true);
      for (const requested of [true, false, true]) {
        await set(audio, requested);
        expect(delegate.policy.audioActive).toBe(enableAudio && requested);
        expect(Boolean(audio.value)).toBe(enableAudio && requested);
        expect(delegate.policy.allowed).toBe(true);
      }
    } finally { await f.handler.shutdown(); }
  });


  it('restores the same configuration and waits for a new selection after upgrade or rollback', async () => {
    const current = setup(true, true), restored = setup(true, true), upgraded = setup(true, true);
    const management = (f: typeof current) => f.handler['cameraController'].recordingManagement!;
    const currentOptions = management(current)['options'];
    const legacyOptions = { ...currentOptions,
      video: { ...currentOptions.video, parameters: { ...currentOptions.video.parameters, levels: [0, 1, 2] } } };
    const legacy = new hap.RecordingManagement(legacyOptions, current.handler.getNativeRecordingDelegate()!, new Set([hap.EventTriggerOption.MOTION]));
    const rollbackDelegate = jest.fn();
    const rollback = new hap.RecordingManagement(legacyOptions, {
      updateRecordingActive: jest.fn(), updateRecordingConfiguration: rollbackDelegate, handleRecordingStreamRequest: async function* () {},
      closeRecordingStream: jest.fn(),
    }, new Set([hap.EventTriggerOption.MOTION]));
    const select = async (target: hap.RecordingManagement) => {
      await target.recordingManagementService.getCharacteristic(hap.Characteristic.SelectedCameraRecordingConfiguration)
        .handleSetRequest(selectedConfiguration(hap.AudioRecordingSamplerate.KHZ_16));
      await target.recordingManagementService.getCharacteristic(hap.Characteristic.Active).handleSetRequest(1);
      return target.serialize()!;
    };
    try {
      const savedLegacy = await select(legacy);
      const savedCurrent = await select(management(current));
      expect(savedCurrent.selectedConfiguration).toBe(savedLegacy.selectedConfiguration);
      expect(savedCurrent.configurationHash).not.toEqual(savedLegacy.configurationHash);

      management(restored).deserialize(globalThis.structuredClone(savedCurrent));
      expect(restored.handler.getNativeRecordingDelegate()!.policy.allowed).toBe(true);
      expect(management(restored).serialize()!.selectedConfiguration).toBe(savedCurrent.selectedConfiguration);

      management(upgraded).deserialize(globalThis.structuredClone(savedLegacy));
      expect(upgraded.handler.getNativeRecordingDelegate()!.policy).toMatchObject({ recordingActive: true, configured: false, allowed: false });
      expect(management(upgraded).serialize()!.selectedConfiguration).toBeUndefined();
      await select(management(upgraded));
      expect(upgraded.handler.getNativeRecordingDelegate()!.policy.allowed).toBe(true);

      rollback.deserialize(globalThis.structuredClone(savedCurrent));
      expect(rollback.serialize()).toMatchObject({ recordingActive: true, configurationHash: savedLegacy.configurationHash });
      expect(rollback.serialize()!.selectedConfiguration).toBeUndefined();
      expect(rollbackDelegate).not.toHaveBeenCalled();
      await select(rollback);
      expect(rollbackDelegate).toHaveBeenCalledTimes(1);
    } finally {
      legacy.destroy();
      rollback.destroy();
      await Promise.all([current, restored, upgraded].map(f => f.handler.shutdown()));
    }
  });

  it.each(['camera', 'doorbell', 'owl'] as const)('accepts every advertised %s video and audio combination through HAP', async kind => {
    const f = setup(true, true, kind), delegate = f.handler.getNativeRecordingDelegate()!;
    const management = f.accessory.getService(hap.Service.CameraRecordingManagement)!;
    const supported = (characteristic: typeof hap.Characteristic.SupportedVideoRecordingConfiguration) =>
      Buffer.from(management.getCharacteristic(characteristic).value as string, 'base64');
    const video = hap.decodeWithLists(hap.decode(supported(hap.Characteristic.SupportedVideoRecordingConfiguration))[1]);
    const parameters = hap.decode(video[2] as Buffer);
    const profiles = [...parameters[1]], levels = [...parameters[2]];
    const resolutions = (video[3] as Buffer[]).map(value => {
      const attributes = hap.decode(value);
      return [attributes[1].readUInt16LE(), attributes[2].readUInt16LE(), attributes[3][0]] as const;
    });
    const audio = hap.decode(hap.decode(supported(hap.Characteristic.SupportedAudioRecordingConfiguration))[1]);
    const rates = [...hap.decode(audio[2])[3]];
    const camera = hap.decode(supported(hap.Characteristic.SupportedCameraRecordingConfiguration));
    const selected = jest.spyOn(delegate, 'updateRecordingConfiguration');
    try {
      expect([profiles, levels]).toEqual([[0, 1, 2], [2]]);
      expect(resolutions).toEqual([[1920, 1080, 30], [1920, 1080, 15], [1280, 720, 30], [1280, 720, 15]]);
      expect(rates).toEqual([hap.AudioRecordingSamplerate.KHZ_16, hap.AudioRecordingSamplerate.KHZ_24]);
      expect(camera[2].readBigUInt64LE()).toBe(BigInt(hap.EventTriggerOption.MOTION));
      for (const profile of profiles) for (const level of levels) for (const resolution of resolutions) for (const rate of rates) {
        await management.getCharacteristic(hap.Characteristic.SelectedCameraRecordingConfiguration)
          .handleSetRequest(selectedConfiguration(rate, { profile, level, resolution }));
        const configuration = selected.mock.calls.at(-1)![0]!;
        expect(configuration.videoCodec).toMatchObject({ resolution, parameters: { profile, level } });
        expect(configuration.audioCodec.samplerate).toBe(rate);
        expect(() => snapshotNativeRecordingConfiguration(configuration)).not.toThrow();
        expect(delegate.policy.configured).toBe(true);
      }
      expect(selected).toHaveBeenCalledTimes(24);
    } finally { await f.handler.shutdown(); }
  });
});
