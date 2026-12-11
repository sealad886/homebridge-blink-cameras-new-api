# Configuration reference

[Documentation home](README.md) · [How it works](how-it-works.md) · [Troubleshooting](troubleshooting.md)


Last reviewed: 23 November 2026.

The [UI schema](../config.schema.json) owns selectable settings and validation.
This guide owns operator explanations and examples; advanced runtime-only fields
are identified below. Return to the [user guide](../README.md).

## Via Homebridge UI

The plugin provides a configuration UI. Open your Homebridge UI in a browser
using its configured address, then navigate to `Plugins`
→ `Settings` for `@sealad886/homebridge-blink-cameras-new-api`.
Click Homebridge’s **Save** button after changing settings; selection alone updates
only the form draft. Apply runtime changes through your normal operator-owned
child-bridge restart workflow.

For sign-in and token-storage behavior, see [authentication](authentication.md).
Stored sign-in is tested once when the editor opens. A green check indicates a
verified connection; a red X indicates a failed test. Use **Test Connection** for
further checks. Testing does not save Homebridge configuration.

Information buttons beside field labels provide help on hover, keyboard focus
or touch; Escape dismisses it. Unsaved changes have a contrasting warning banner.
The local clip-cache control displays MiB; JSON retains integer bytes. The
HomeKit Secure Video setup notice links the recording checklist. **Dismiss**
hides it for the current settings window only.

The editor separates five tasks:

| Section | Use it for |
| --- | --- |
| Overview & connection | Sign in, inspect stored-session facts and test the Blink connection. |
| Cameras in Home | Choose systems/cameras, expose motion and temperature sensors, assign Home names and edit per-camera overrides. Inspect Sync Module associations and their optional live-view feed limits. Excluded cameras remain visible here so you can include them again. |
| HomeKit recording | Choose discovered cameras and review recording, motion and privacy prerequisites. |
| Live viewing & sound | Allow live viewing, choose a picture preset and allow shared HomeKit audio. |
| Advanced & troubleshooting | Polling, previews, exact tuning values, diagnostics and immediate account maintenance. |

Navigation retains incomplete edits. Invalid values or an unavailable validation
service keep Save disabled with a retryable explanation. Camera discovery failure
preserves existing selections and marks the last list stale; it does not turn
missing cameras into an empty successful result. Unresolved saved identifiers
remain visible until you explicitly remove them. New selections use qualified
identities such as `camera:123`, `owl:123` or `doorbell:123` so equal numeric IDs
across device types stay distinct.

Account actions are immediate and separate from settings Save. Save or discard
unsaved settings before changing the account, so an account action cannot save
unrelated edits. Settings stay unavailable throughout the account request and
its configuration save. Per-camera temperature offers **Use platform setting**, **Show**
and **Hide**. Blank per-camera motion duration inherits the platform duration.

## Live-view feed limits

HomeKit recording uses completed native clips as described
[below](#motion-and-homekit-recording). Explicit live viewing retains independent
upstream capacity limits. These limits do not schedule USB clip acquisition.

The global live-view upstream feed capacity is the known, included camera count;
an offline camera remains known. Each actual Sync Module defaults to the included camera count associated with its Blink
system. Set an optional positive whole-number limit in the module details;
**Use discovered default** removes that override. Blink may impose additional
limits regardless of local capacity.

A Blink system is not a Sync Module ID. The available inventory associates a
camera with a real module only when exactly one module belongs to its system;
this is not proof of the physical video path. Ambiguous associations and stale
explicit module limits receive validation errors. Remove an override or resolve
the inventory before saving; the editor never silently ignores it.

## Manual Configuration

Add a platform entry to your Homebridge `config.json`:

```json
{
  "platforms": [
    {
      "platform": "BlinkCameras",
      "name": "Blink",
      "deviceId": "homebridge-blink-01",
      "persistAuth": true,
      "trustDevice": true,
      "pollInterval": 60,
      "motionTimeout": 30,
      "exposeMotionDetected": true,
      "enableStreaming": true,
      "enableAudio": true
    }
  ]
}
```

## Configuration Options

| Option | Required | Default | Description |
| ------ | -------- | ------- | ----------- |
| `platform` | Yes | - | Must be `BlinkCameras` |
| `name` | Yes | `Blink` | Platform name shown in logs |
| `excludedNetworks` | No | `[]` | Network IDs (preferred) or exact network names to hide from this instance; restart the child bridge after saving |
| `deviceId` | No | `homebridge-blink` | Unique identifier sent to Blink (`hardware_id`) |
| `deviceName` | No | - | Friendly fallback name for this Homebridge instance |
| `persistAuth` | No | `true` | Persist auth tokens across restarts in Homebridge's `.blink-auth.json` file; hosted-UI completion forces `true`, and `false` is not supported for a completed hosted session |
| `trustDevice` | No | `true` | Trust this device during client verification |
| `authLocked` | No | `false` | Keep normal operation token-only; hosted sign-in sets this to `true` |
| `tier` | No | `prod` | Last Blink tier discovered from `v1/users/tier_info`; do not guess it from locale |
| `sharedTier` | No | - | Advanced manual override for shared REST routing; defaults to `tier` and is intentionally hidden from the UI schema |
| `debugAuth` | No | `false` | Enable bounded authentication diagnostics without HTTP/OAuth headers, bodies or provider-state dumps |
| `pollInterval` | No | `60` | Seconds between Blink status/settings refreshes (min 15); independent of saved-clip lookup retries |
| `motionTimeout` | No | `30` | Seconds motion stays active |
| `exposeMotionDetected` | No | `true` | Publish motion sensors from Blink push events; per-camera overrides apply |
| `earlyNotificationMode` | No | `unmanaged` | `on`, `off` or `unmanaged`: force Early Notification on/off or leave unchanged; module and camera overrides apply |
| `nativeRecording` | No | See below | Bounded timing, matching and local storage policy for optional HomeKit recording |
| `exposeTemperature` | No | `false` | Expose reported temperature for supported traditional cameras; see [camera temperature](#camera-temperature) |
| `enableStreaming` | No | `true` | Enable HomeKit live streaming using externally installed FFmpeg |
| `ffmpegPath` | No | `ffmpeg` | External FFmpeg executable name from the Homebridge service PATH or an absolute path. Applies to live viewing and HomeKit recording; see [requirements](streaming.md#packaged-codec-requirements). |
| `syncModuleFeedLimits` | No | `[]` | Optional live-view `{ syncModuleId, maxFeeds }` entries for actual discovered modules; positive whole numbers, bounded by associated included cameras. Omit an entry to use its discovered default. These do not govern native clip acquisition. |
| `syncModuleSettingOverrides` | No | `[]` | Optional `{ syncModuleId, earlyNotificationMode }` entries; omit the mode to inherit the plugin setting |
| `mediaDebug` | No | `false` | Enable bounded, redacted streaming diagnostics; packet/NAL traces are omitted |
| `maxStreams` | No | `1` | Max concurrent HomeKit streams per camera |
| `enableAudio` | No | `true` | Allow camera audio for live viewing and HSV; Home recording-audio permission must also allow it |
| `audioCodec` | No | `opus` | Preferred audio codec (`opus`, `pcma`, `pcmu`) |
| `audioBitrate` | No | `32` | Audio bitrate (kbps) |
| `outputQuality` | No | `auto` | System-wide output profile; see [quality profiles](streaming.md#input-and-output-quality) |
| `softwareEncodingPreset` | No | `veryfast` | Balanced or optional `ultrafast` software encoding |
| `videoBitrate` | No | - | Cap video bitrate (kbps) |
| `snapshotCacheTTL` | No | `60` | Snapshot cache duration (seconds); `0` requests fresh snapshots, subject to capture coalescing, failure backoff and provider busy fallback |
| `persistSnapshotCache` | No | `false` | Keep the last snapshot indefinitely and expose a per-camera `Refresh Snapshot` switch in Home |
| `excludeDevices` | No | - | Camera identities to hide; new editor selections use qualified type/ID values |
| `deviceNameOverrides` | No | - | Array of `{ deviceIdentifier, customName }` entries for custom HomeKit display names (legacy `deviceNames` is still accepted) |
| `deviceSettingOverrides` | No | - | Per-device `motionTimeout`, `inputQuality`, `exposeTemperature`, `exposeMotionDetected`, `homeKitSecureVideo` and `earlyNotificationMode`; see below and [input quality](streaming.md#input-and-output-quality) |

For an existing configuration, follow the [secure media migration](streaming.md#upgrade-configuration)
before restarting; retired CLI, raw capture (`debugStreamPath`, even when blank)
and AAC-ELD settings are rejected. Optional raw diagnostic file capture has been
removed. Existing captures are untouched; `mediaDebug` provides bounded, redacted
logs. Upgrading from
0.10.0 also requires reviewing the
[native recording migration](native-recording-config-migration.md). Both converter
entrypoints use the same combined conversion. Preview either against the explicit
complete Homebridge config path, review its report, then supply `--apply` when
ready; application creates a private exact-byte backup before replacement.
Windows uses the guide's manual conversion. Installation never runs conversion.
Neither tool contacts Blink, restarts Homebridge or accesses existing captures.

Use **Cameras in Home** to select systems this instance should expose. Save and
restart the Blink child bridge. Including a system restores it on discovery.
Missing/offline devices are not removed merely
because they are absent from one response. Network names are exact matches; IDs
remain stable if a network is renamed.

The old per-device `enableMotion` configuration control had no runtime effect and
has been removed from settings. Use each device's HomeKit Motion switch for cloud
motion control; per-device `motionTimeout` remains supported.

For stored-session validation, recovery and legacy credential migration, see
[authentication](authentication.md).

## Motion and HomeKit recording

Motion comes from the plugin's own push receiver. The previous cloud-media
polling path and `enableMotionPolling` setting are removed. Normal state polling
still uses `pollInterval`; it does not prepare USB catalogs. The push subscription
is active if any camera exposes motion or selects HomeKit recording. Hiding all
motion sensors does not disable a separately selected recording camera.

For example:

```json
{
  "exposeMotionDetected": true,
  "deviceSettingOverrides": [
    {
      "deviceIdentifier": "camera:123",
      "homeKitSecureVideo": true,
      "exposeMotionDetected": true
    }
  ],
  "nativeRecording": {
    "initialDelaySeconds": 60,
    "retryIntervalSeconds": 5,
    "maxRetries": 10,
    "catalogRefreshSeconds": 60
  }
}
```

Use the actual camera identifier, serial or exact Blink name. Qualified
`camera:123`, `owl:123` and `doorbell:123` identifiers disambiguate device types.
The public sensor is named `<camera display name> Motion Detected`, preserving
its existing HomeKit service identity. Public motion reports when the push arrives.
A separate internal recording trigger fires only after the finite local video is prepared,
so Home does not wait for the Blink download on an open recording connection.

`homeKitSecureVideo` defaults to `false`. It needs a supported camera with a
known Sync Module association and working **native Local Storage** clips. A USB
drive holding daily cloud backups does not establish this capability. Enable
recording in both the plugin and Apple Home using the checklist below. Changing
the plugin setting never arms Blink or enables camera motion as a side effect.

### Recording setup checklist

Completed Blink clips are offered through their respective existing Home camera
accessories after download and preparation. No replay accessory or live-feed
replacement is needed. Existing accessory identities and pairing are retained.

For a first recording test, start with one camera. The [`2.0.1-alpha.4` prerelease](https://github.com/sealad886/homebridge-blink-cameras-new-api/releases/tag/v2.0.1-alpha.4)
adds per-camera clip catch-up. If you upgrade from `2.0.0`, keep your
current configuration and pairing. The settings and defaults are the same.

1. In Blink, arm the system and enable motion detection for the camera. Trigger
   a new event and play the finished clip from **Local Storage** in the Blink app.
2. In **Homebridge → Plugins → Settings → HomeKit recording**, select that camera,
   click **Save**, and restart the Blink child bridge. The bridge needs a compatible
   [external FFmpeg installation](streaming.md#packaged-codec-requirements).
3. In Apple Home, open **⋯ → Home Settings → Home Hubs & Bridges** and confirm the
   home has an active [compatible hub](https://support.apple.com/en-us/102557).
   Check your [iCloud+ camera allowance](https://support.apple.com/en-ie/guide/icloud/mme054c72692/icloud)
   against the number of cameras that record in that home.
4. In Apple Home on iPhone, open the camera tile, tap the gear, then open
   **Recording Options**. Set **When Home** and **When Away** individually to
   **Stream & Allow Recording** wherever you want clips. **Stream** only allows
   live viewing. Home uses household members' locations to choose the active mode.
5. Under **More Options**, choose **Any Motion** for your first test. After a clip
   plays, you can choose specific motion types and add **Activity Zones** to limit
   which events Home keeps. Test again after changing a filter. If recordings stop,
   return to **Any Motion** and repeat the test. See [Apple's camera settings guide](https://support.apple.com/en-mide/guide/iphone/iph7bc5df9d9/27/ios/27).
6. Trigger fresh motion. Play the resulting Blink **Local Storage** clip, then
   open the saved event in the same camera's Home timeline and let the video
   advance. At default settings, the first ordinary lookup is eligible 60 seconds
   after motion. Check the timeline near delivery time as well as capture time. See the
   [missing-recording checks](troubleshooting.md#motion-arrives-but-no-home-recording-appears)
   if the saved video is missing or stalls.

**Audio.** Video-only recording works with **Record Audio** off. To include camera
sound, enable both **Camera audio in HomeKit** (`enableAudio`) under **Live viewing
& sound** in the plugin and **Record Audio** in Home.

**Alerts.** Use **Status and Notifications → Activity Notifications** on the
camera to manage alerts. The plugin's optional **Motion Detected** sensor is
independent of both Home's recording permission and its notification filters.
Verify each camera's recording and alert settings individually.

### Clip matching and scheduling

Starting in `2.0.1-alpha.4`, each authenticated native motion alert schedules a
check for that camera. The ordinary check picks up eligible, completed clips up
to the job age limit that were captured during the current recording permission
period. It downloads the oldest eligible clip first and can queue downloaded
clips during an active HomeKit transfer. The shared Blink command queue admits
one provider operation at a time. HomeKit feeds are sequential per camera and
can overlap across cameras.

Matching uses the actual catalog's network, native device name, and offset-bearing `created_at`
timestamp. A catalog name must exactly equal the camera's authoritative name or
its case-sensitive ASCII-alphanumeric compacted form, as observed in USB catalogs.
Overlapping raw/compacted names across any discovered cameras in the same
account/network/Sync Module are rejected, including cameras excluded from HSV.
Display aliases, partial names and invented URL filenames are not camera identity.
The first attempt normally occurs after 60 seconds. Ten retries means at most
11 ordinary attempts, subject to maximum job age and remote-command ownership.
Early Notification management can add one opportunistic early attempt.

### Early Notification and clip scheduling

Choose **Force on**, **Force off**, or **Leave unchanged**. The JSON setting
`earlyNotificationMode` accepts `on`, `off`, or `unmanaged` respectively.
Force on enables Blink's [Early Notification](https://support.blinkforhome.com/en_US/using-your-system/understanding-motion-detection),
so motion may arrive while recording is still in progress. Force off delays
notification until after recording; once confirmed off, new motion may make one
immediate clip lookup. Force on, unsupported cameras, unconfirmed changes and
older events use the normal `initialDelaySeconds`.

The most specific explicit camera, uniquely associated Sync Module, then global
mode wins. Omit an override to inherit. **Leave unchanged** explicitly masks an
inherited force mode and ends plugin management for that camera.

```json
{
  "earlyNotificationMode": "on",
  "syncModuleSettingOverrides": [
    { "syncModuleId": "100", "earlyNotificationMode": "unmanaged" }
  ],
  "deviceSettingOverrides": [
    { "deviceIdentifier": "camera:123", "earlyNotificationMode": "off" }
  ]
}
```

Before changing a camera, the plugin durably saves its original Boolean value.
Ending management restores that value only if Blink still has the plugin-applied
value. Manual changes are preserved. Switching force direction first reconciles
the saved original. Ordinary restarts keep management and its receipt; stopping
Homebridge does not toggle settings. Already-correct cameras need no change or
restoration record. Save and restart the child bridge to apply policy changes.

A completed preference command may take a short time to appear in Blink's config
metadata. Confirmation uses at most five reads, 500 ms apart, within the existing
request deadline. This never repeats the setting POST. A conflict is accepted
only when a fresh read confirms the desired compatible value. A newly captured
original is not retained as plugin ownership when another actor supplied that
value. Existing originals and uncertain command outcomes remain protected.
Unconfirmed settings retain ordinary clip delay; warnings identify the camera
and a bounded failure category without including provider payloads or credentials.

The explicit configuration converter maps old `disableEarlyNotification: true`
to `off`, explicit `false` to `unmanaged`, and missing overrides to inheritance,
then removes the legacy keys. Explicit canonical choices win. The conversion
backs up original bytes before replacement and is a no-op once complete; runtime
and settings code accept canonical values only. Opening the editor or testing
connections does not migrate, stage or save config. See [configuration migration](native-recording-config-migration.md)
for preview, apply and rollback instructions.

Immediate eligibility keeps the same FIFO, missing-clip retries, command admission
and module catalog cooldown. A notification does not identify a USB clip or prove
that camera-to-module transfer has completed. Download and replay still require a
matching catalog entry; no setting checks are added to each motion event. The
opportunistic early attempt requires an exact provider-timestamp match at the
head of the camera's queue. Otherwise, the job waits until its ordinary initial-delay time before using the
configured matching tolerance and availability retries. That fallback requires a
catalog prepared at or after the ordinary eligibility time, subject to module
cooldown. A clip captured at or after the alert, within the configured tolerance,
can satisfy its ordinary lookup. The check also recovers older eligible clips
while keeping the bounded lookup open for a clip from the new motion.

### Recoverable media and temporary storage

Recording preparation repairs recoverable source timing while preserving usable
video and audio. A classified media failure can enter one salvage conversion
within the same overall 120-second preparation deadline, including admission wait.
The deadline, memory budget and privacy checks are shared; recovery never resets
them. A silent AAC track may replace irreparable audio when Home has recording
audio enabled. This is reported as degraded delivery, not original sound. When
Home audio is off, recovery does not decode or add an audio track.

The local cache holds source clips during preparation and until delivery reaches
a terminal result. Original clips remain on Blink storage. The plugin can
retry a still-fresh clip once after a preparation timeout or an
offer that expires without a hub request. This requires `maxRetries` greater
than zero. The plugin records acknowledged, unsent, and uncertain transfers
separately. An uncertain transfer ends automatic delivery for that clip. A
runtime restart starts a new recording permission period and retires the old
period's temporary clips.

Source integrity/privacy violations, exhausted hard resources, media with no
usable video pictures and Home's refusal to retain a recording cannot be repaired
by endlessly retrying. Final failures are logged explicitly so subsequent clips
can continue. This pipeline does not guarantee that every Home offer is retained
in iCloud; verify actual saved playback during setup.

### Queue timing and storage

| `nativeRecording` field | Default | Allowed values / meaning |
| --- | --- | --- |
| `initialDelaySeconds` | `60` | Integer 0–3600; initial motion-to-acquisition delay, also the fallback delay for confirmed Early Notification management |
| `retryIntervalSeconds` | `5` | Integer 1–300; local missing-clip retry delay |
| `maxRetries` | `10` | Integer 0–100. Retries after the first ordinary attempt. Set to zero to disable reoffers after an unrequested timeout. |
| `matchToleranceSeconds` | `15` | Integer 0–300. How far past the alert an ordinary lookup can find its triggering clip. |
| `catalogRefreshSeconds` | `60` | Integer 0–3600. Minimum spacing between routine catalog preparations for one Sync Module. Use 0 to remove routine spacing. |
| `maxQueuedJobs` | `128` | Integer 1–1024; bounded event backlog |
| `maxJobAgeSeconds` | `900` | Integer 1–86400, greater than the initial delay. Expires jobs and limits the age of clips eligible for catch-up. |
| `maxCachedBytes` | `134217728` | Integer 33554432–1073741824; owned downloaded-file budget |

The 15-second matching tolerance is a conservative starting bound, not a measured
maximum for every Blink camera or Early Notification mode. A tested installation
had confirmed clip/notification differences of 18–19 seconds, beyond this default.
If acquisition repeatedly reports no matching clip, compare several isolated
motion events with their actual playable Blink clips before adjusting it. This
setting applies globally, so check every enabled camera and choose the smallest
measured window that fits the events you verified. A larger
window can select a neighboring recording from the same camera; the nearest
recording is not proof of the same event. Do not use clip duration as an assumed
timestamp offset. See [missing-recording checks](troubleshooting.md#motion-arrives-but-no-home-recording-appears).

Missing-clip retries can reuse a completed catalog or wait for routine spacing.
At zero, the missing-clip retry delay and Sync Module command ownership still
apply. After a provider refusal or a completed busy command, the cooldown starts
at the greater of 60 seconds or the configured refresh interval. Repeated busy
commands increase that delay up to four times the starting value. An uncertain
provider operation temporarily excludes replacement requests within a fixed local
lease of at most 120 seconds. Expiry abandons that old work locally and permits
fresh distinct actions; it does not prove the remote command ended or replay
its POST. Restart and retry do not renew the lease. Legacy owners without an
expiry retain uncertainty as evidence but cannot block Blink indefinitely.

This state migration runs when the corrected plugin loads existing ownership.
New native abandonment receipts require the corrected reader; older betas may
reject that phase during rollback. Keep a private pre-update state backup and
follow the release rollback procedure rather than deleting the runtime directory.

The receiver identity and command/job state live in Homebridge's private
`.blink-native-recording` directory. Keep that state with the auth cache across
ordinary restarts. It contains private receiver credentials and is not a UI
report. Logs describe transitions without requesting extra provider evidence.
The plugin does not upload video, thumbnails or other data files to Blink.

Recording/camera/audio policy changes cancel local work and fence late results.
Already accepted provider operations retain their uncertainty until terminal
proof is available, while their local exclusion lease remains finite. Cancelling
Home delivery does not cancel a remote command by guess.
Completed local recordings are finite fMP4 streams. The Home hub decides whether
to request or retain them. Delayed offers cannot establish pre-event recording,
historic timeline insertion or successful iCloud retention.

For earlier configuration, use the
[one-off configuration migration](native-recording-config-migration.md).
Installation leaves configuration untouched. Review the explicit preview and
backup procedure before applying the conversion yourself.

## Camera temperature

Set `exposeTemperature` to `true` to expose Blink's reported temperature for
traditional cameras that supply it. It is disabled by default. An optional
`exposeTemperature` boolean in `deviceSettingOverrides` overrides the global
setting for a matching camera serial, numeric ID or exact Blink name. Omit the
per-device field to inherit; explicit `false` disables it even when globally on.

```json
{
  "exposeTemperature": false,
  "deviceSettingOverrides": [
    { "deviceIdentifier": "CAMERA-SERIAL", "exposeTemperature": true }
  ]
}
```

Save and apply through the normal child-bridge restart workflow. Each enabled
traditional camera adds at most one bounded config metadata GET at discovery and
each normal state poll, with overlapping reads coalesced. HomeKit reads make no
cloud requests. This reads the camera's last reported measurement; it does not
wake the camera, force a new measurement or change its calibration. Frequent
state polling also increases these optional metadata requests.

Blink's camera config `signals.temp` is Fahrenheit; the plugin converts to
Celsius for HomeKit, which uses the Home app's preferred display units. A sensor
appears after the first valid sample. Missing/invalid data, a failed metadata
read or an offline camera/bridge makes an existing sensor unavailable with a
fault instead of reporting zero. A later valid sample restores it. Restored
sensors wait for fresh metadata; disabling the option removes them when the
camera is restored during discovery.

Owl/Mini and doorbell inventory are excluded from this implementation. It does
not assume that an unverified homescreen temperature field supplies a reading.
Real camera measurement accuracy and Home display require physical acceptance;
automated contract and lifecycle tests alone do not establish those outcomes.

## Snapshot cache

When `persistSnapshotCache` is enabled, `snapshotCacheTTL` is ignored after the first successful
snapshot fetch. Use the `Refresh Snapshot` switch in Home to request a fresh thumbnail capture.
The switch resets to Off after the attempt, including failure; its reset alone does not prove a fresh capture. A busy capture can return an existing thumbnail; see [snapshot diagnostics](troubleshooting.md#blink-connection-failure-in-homekit).

For native-recording cameras, automatic requests read the existing thumbnail
without a capture POST. The explicit refresh switch can still request a capture.
Concurrent capture requests share one capture and download; a manual request
arriving during a passive read waits and then performs its capture. For 15 seconds after
a failed attempt, fresh requests return that failure without contacting Blink
again. A later request can retry. Existing valid cached snapshots remain
available while the camera is online. A cached image does not confirm current
connectivity to Blink.
