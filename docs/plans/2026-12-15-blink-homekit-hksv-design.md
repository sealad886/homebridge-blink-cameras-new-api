# Blink cameras in Apple Home and HomeKit Secure Video

**December 15, 2026 · Implemented in source · Local qualification**

## Implementation results

The five phases below ran in order against the `54f3624` baseline. The implementation keeps the existing receiver, storage owner, private cache, converter, and Homebridge recording delegate. It adds no runtime dependencies or background acceptance process.

- **Delivery** — Each prepared clip gets one offer. An early close, an expired offer, and an acknowledgment all release the camera for subsequent clips. A final packet or acknowledgment gives no evidence of Home retention.
- **Discovery** — Due cameras share a listing. USB names and ID conflicts are indexed once. The window includes both endpoints, defaults to 15 minutes, and stops at the permission boundary. One shared follow-up can run if nothing eligible appeared or all eligible clips predate the latest merged alert. Provider errors retain their own bounded handling. A push that arrives during listing keeps a later scan.
- **Cloud** — An authenticated cloud motion event selects the experimental cloud route. Local fixtures exercise scoped device filters, pagination, exact identities, plan refusal, and downloads. Only same-origin account MP4 paths supplied by Blink qualify. The historical route appears in [BlinkMonitorProtocol](https://github.com/MattTW/BlinkMonitorProtocol) and [Blink Web Service documentation](https://github.com/adrian-dobre/BlinkWebService/blob/master/BlinkForHomeApiDocumentation.md). Live entitlement, presigned downloads, and individual hardware or regional compatibility remain unverified.
- **Devices** — Camera, doorbell, and Mini fixtures passed all 24 advertised video and audio combinations on both HAP versions. Module fixtures distinguish XR, XR+, Core, and standalone operation by capability. Simulated legacy and newer cloud devices exercise role isolation. A real button press is separate from the motion trigger. Switching between the previous and revised H.264 advertisements can leave recording active without a selected format. The plugin waits for HAP to select again.

### Local media measurements

Paired warm runs on an Apple silicon Mac used synthetic 720p/30 media, H.264 Level 4.0, and FFmpeg 9.1. Times begin with local media available and exclude provider delay. Memory is sampled peak resident memory for the process group. These single pairs describe the fixtures and do not estimate Pi throughput.

| Input | Time to offer, baseline → revised | FFmpeg processes, baseline → revised | Peak MiB, baseline → revised |
| --- | --- | --- | --- |
| Three seconds with audio | 1.017 → 0.666 s | 4 → 3 | 238 → 142 |
| One minute with audio | 12.408 → 9.135 s | 4 → 3 | 406 → 173 |
| Three-camera burst | First 0.734 → 0.571 s, last 2.043 → 1.761 s | 12 → 9 | 226 → 149 |

The burst combined an intact clip, a clip with dropped frames, and a clip with both dropped frames and metadata-only samples. The first packet took under 1 ms after the local consumer requested an offer. The frame-loss and metadata cases retained picture timing and duration with the same process count as intact controls. The ordinary path skips one full output decode. Atypical mux timing retains the decoder fallback. Media qualification used FFmpeg 6.1.7 and 9.1.

## Recommendation

**Use a motion notification to choose the camera. Collect every unseen video for that camera within the configured window.** A push can yield zero, one, or several recordings. Two pushes can uncover the same video. The bridge never has to decide which alert caused a particular clip.

**Keep the live path short.** Share a catalog read, handle dropped frames during normal preparation, and offer each clip once. Start the first ready clip without waiting for the rest of the batch. The plugin's job ends with handling the request or expiry and releasing its resources. There is no separate acceptance process running alongside delivery.

Keep sign-in, discovery, controls, public motion, doorbell rings, snapshots, and Live View available wherever supported, even without a recording source. Preserve the customer's existing Home pairing and Blink preferences.

The recording path offers completed Blink clips through Homebridge's HomeKit Data Stream (HDS) recording delegate. **This is delayed delivery.** Homebridge expects a rolling prebuffer, with at least four seconds advertised. Blink's finished file may contain no footage before physical motion. Never relabel the first four seconds of motion as pre-event video. [Recording options](https://developers.homebridge.io/hap-nodejs/interfaces/CameraRecordingOptions.html) · [Recording delegate](https://developers.homebridge.io/hap-nodejs/interfaces/CameraRecordingDelegate.html)

**Acceptance ends inside the plugin, including in tests.** Use the state and callbacks Homebridge already provides. Apple controls grouping, storage, and playback. Those outcomes stay unknown to the plugin. Owner spot checks are optional. Never inspect Home, a hub, an export, or iCloud to decide whether to pass, retry, or proceed. Never start Live View to fill gaps.

## Performance and scope

| Where work belongs | Decision |
| --- | --- |
| On discovery or configuration change | Resolve camera identity, route, and recording format once. Invalidate stale work on change. Reuse the cached FFmpeg capability check. |
| On a notification | Use the existing receiver and scheduler. Raise public events promptly. For recording, merge due lookups and select every eligible clip using the existing clip index. No ranking or search for a matching alert. |
| On media preparation | Use the existing timestamps to handle missing frames in the normal encode. No additional probe, process, download, or retry for ordinary gaps. Keep bounded input handling and fragment parsing. Exercise full audio and video comparisons in tests. |
| On a stream request | Claim the ready clip in memory. Yield already prepared packets with cancellation and permission checks. No network lookup, disk read, conversion, diagnostic write, or extra timer per fragment. |
| At close or expiry | Stop once, release the clip, and advance eligible work. Reuse the existing delivery outcome. No watcher, verification queue, extra catalog read, repeat offer, or wait for evidence from Home. |

## Evidence and limits

| Source | What it establishes | Limits of that evidence |
| --- | --- | --- |
| [Blink storage options](https://support.blinkforhome.com/blink-storage-options), [device catalog](https://support.blinkforhome.com/), and [Sync Module requirements](https://support.blinkforhome.com/sync-module-reqs?kb_language=en_US) | Device families, storage entitlements, and module requirements the customer can observe. | Programmatic availability for a particular hardware, firmware, account, and region combination. |
| Android 61.0 decompiled `MediaApi` (lines 24–37 and 57–58), `ProcessNotification` (399–486), and `BlinkClipListRepository` (212–311), inspected in the local `logs/hsv-redesign-20261109/apk-analysis/jadx61-session` tree | The APK declares separate cloud and Local Storage operations. Early media notification, cloud motion, and native Sync Module motion have different meanings. The native list path obtains a command result before reading the catalog. | A declaration does not promise endpoint stability, clip availability, latency, completeness, or a working pathway for models released after the APK. The [61.0 trace](../audits/2026-11-09-blink61-recording-protocol.md) and [59.2 extracted contract](../api-contract/README.md) document their coverage. |
| Apple Developer MCP lookup of [`HMAccessory.uniqueIdentifier`](https://developer.apple.com/documentation/homekit/hmaccessory/uniqueidentifier) and [`HMCameraProfile`](https://developer.apple.com/documentation/homekit/hmcameraprofile) | Client-side accessory identity, live camera controls, and snapshots. | The public framework search yielded no accessory-side HDS recording contract. Use the Homebridge HAP implementation for that boundary. |
| [Homebridge recording delegate](https://developers.homebridge.io/hap-nodejs/interfaces/CameraRecordingDelegate.html), [Apple camera security](https://support.apple.com/en-sg/guide/security/sec525461d19/web), and [Apple's 2026 HKSV preview](https://developer.apple.com/download/files/HomeKit-Secure-Video-Open-Source-Compatibility-Guide.pdf) | How HDS callbacks work, the hub's role in selecting and saving events, and the scope of Apple's newer accessory path. | A callback cannot establish the reason for a hub decision, retention, or playback. None is required for acceptance. |

### Baseline before implementation

**Catalog behavior.** In an isolated copy of `54f3624`, I exercised the [runtime fixture](../../__tests__/native-recording-runtime.test.ts) with a 900-second age limit, zero tolerance, and one duplicated notification. A simulated module listed three distinct unseen videos aged 780, 70, and 70 seconds, plus a duplicate row, another camera, an older video, and a future row. The runtime downloaded exactly those three with one manifest and three clip preparations. It then emitted `acquisition-missing` and left the job queued. The baseline collected the expected clips in this case. A possible late file is the only reason to check a complete listing again in this example. This used simulated transport and local test files.

**Home negotiation.** The baseline [recording options](../../src/accessories/motion-base.ts) offered three H.264 profiles, three levels, and four resolution/rate combinations. The HAP fields list levels and resolutions separately. I exercised their cross product through HAP's selected-configuration characteristic, then passed the parsed choices through the [production validator](../../src/accessories/native-recording-preparation.ts). The input used motion, 4,000 ms prebuffer and fragments, 1,000 ms keyframe interval, 500 kb/s, and mono AAC at 16 kHz. Each library produced the same results.

| Isolated test | HAP 0.14.0 | HAP 2.3.0 |
| --- | --- | --- |
| Baseline advertisement, accepted by plugin | 24/36 | 24/36 |
| Level 4.0 with one audio rate, accepted by plugin | 12/12 | 12/12 |
| Restore unchanged advertisement | Selection restored | Selection restored |
| Restore with changed levels | Active, selection absent | Active, selection absent |

All 12 rejections combined 1080p at 15 or 30 fps with Level 3.1 or 3.2. The revised advertisement offers Level 4.0 across both resolutions and frame rates. If selection disappears, leave recording idle until HAP supplies a valid selection again. Never poll or reset a pairing to force it. [HAP video requirements](https://developers.homebridge.io/hap-nodejs/interfaces/VideoRecordingOptions.html) · [Homebridge example](https://github.com/homebridge/HAP-NodeJS/blob/latest/src/accessories/Camera_accessory.ts)

Reproduce with the [assembly fixture](../../__tests__/native-recording-assembly.test.ts). Decode `SupportedVideoRecordingConfiguration` as lists, iterate each advertised profile × level × video attribute, write the corresponding selected TLV, and inspect the delegate's actual configuration. Serialize an active valid selection, deserialize into identical and changed recording options, and check both active state and selection. Exercise both audio rates and the audio-disabled policy. The lockfile uses Homebridge 1.11.1/HAP 0.14.0. The reviewed local installation uses Homebridge 2.5.0/scoped HAP 2.3.0. Record the exact target versions separately.

### Why an acknowledgment is optional

A historical Pi sample had **93 opens**. Of those, 45 closed before the final fragment, 45 reached the final fragment without acknowledgment, and three were acknowledged. A separate November 2 prototype trial showed complete playback without an acknowledgment. Treat these as past observations only. An ACK describes transport. Its presence or absence never determines acceptance or starts more work.

## Device and storage coverage

Represent the camera's model and protocol kind separately. Use authenticated inventory, storage availability, and observations from normal plugin operations. The marketing name only selects a known profile. Unknown models get verified controls first. Track each feature as **qualified**, **candidate**, or **unavailable**. A qualified route describes the plugin's capability through its Homebridge interface.

| Family | Apple Home surface | Initial HKSV source and acceptance boundary |
| --- | --- | --- |
| XT, XT2, Indoor (1st Gen) | Camera, live view, snapshots, and supported motion or battery controls where qualified. | Cloud only, including a verified legacy allocation or subscription. Native removable storage is unavailable. XT2's ability to save a vendor Live View is a separate Blink capability. |
| Indoor/Outdoor (3rd Gen), Outdoor 4, Outdoor 4 with Floodlight Mount | Camera and relevant motion and battery services. A controllable light where the device exposes it. A mount is not a second camera. | Sync Module 2 USB first. Cloud when Blink stores events there. XR or XR+ microSD only after testing the remote catalog and clip path on that module and region. |
| Mini, Mini 2, Wired Floodlight | Camera on a standalone or module-backed Blink system. Light or siren only where supported. | Cloud on eligible standalone systems. Native storage when the device is on a qualified module with per-event Local Storage. A standalone camera without clip storage continues to support qualified Home controls and live video. |
| Video Doorbell (1st and 2nd Gen), Wired Doorbell 2K+, Battery Doorbell 2K+ | A single camera/doorbell accessory. A verified button event emits one HAP press. Motion stays independent. | Cloud or Local Storage per device, entitlement, and module. Qualify press-triggered recording independently of motion. First-generation Event Response limits on-demand view and thumbnails. Do not advertise always-available video or synthesize a ring when a saved clip arrives. |
| Outdoor 2K+, Mini 2K+, Outdoor 2K XR+, Frontier XR+, Mini 4K+, Mini Pan-Tilt 2K+, Spotlight 2K+ | Map to camera plus verified controls. Treat pan/tilt, light, and siren as separate opt-in capabilities. | Candidate for supported cloud and native storage routes. Qualify each new codec/profile and each storage combination the device supports. Advertise only resolutions and frame rates covered by plugin tests. A 4K Blink input is not a promise of 4K in Home. XR radio mode and the storage backend are separate dimensions. |
| Sync Modules, other non-camera devices, and unknown families | System arming/status or supported controls. Newly discovered camera-like devices remain unqualified until mapped. | No video from a module or non-camera device. A module may provide storage for its cameras. |

The catalog above covers the current [Blink device families](https://support.blinkforhome.com/) and the [module and wiring distinctions](https://support.blinkforhome.com/sync-module-reqs?kb_language=en_US). The [first-generation Event Response restrictions](https://support.blinkforhome.com/en_GB/using-blink-video-doorbell/event-response) are mode-dependent. Older APK traces cannot qualify the newer families.

The [Mini 4K+](https://support.blinkforhome.com/mini-4k-plus-faq/faq-mini-4k-plus) and [Mini Pan-Tilt 2K+](https://support.blinkforhome.com/en_US/faq-mini-pan-tilt-2k-plus) advertise native pre-roll. Describe only the lead-in demonstrable from a source fixture. Blink's [extended viewing option](https://support.blinkforhome.com/en_US/subscription-features/extended-live-view) has its own model and plan limits, and extended sessions cannot be saved as vendor clips.

Resolve storage per camera at runtime. A cloud entitlement can coexist with other cameras saving natively on the same account. **Clip Backup is a periodic copy of cloud footage**, with different access and timing. Keep it out of the event delivery path. Core and first-generation modules do not supply per-event Local Storage. A missing, full, or unsupported drive is an actionable block for cameras that rely on it. No clip source means no promise of HKSV recording. Do not turn on Blink recording, alter subscriptions, or delete footage to create a source. [Blink storage options](https://support.blinkforhome.com/blink-storage-options) · [Blink storage troubleshooting](https://support.blinkforhome.com/en_US/514890)

## Architecture and interfaces

Use one event receiver, one account scheduler, the existing temporary store, and one delivery delegate per camera. Supply a second source only when the cloud contract is proven. No extra service, background scanner, or vendor Live View for recording.

```mermaid
flowchart TD
  E[Owned Blink push] --> V[Verify device, age and duplicate status]
  V --> P[Independent public motion or real press]
  V --> A{Recording allowed and route verified?}
  A -->|No| S[Record reason and stop]
  A -->|Yes| Q[Bounded event queue]
  Q -->|Local route| L[USB or qualified microSD catalog]
  Q -->|Cloud route| C[Qualified cloud listing]
  L --> M[All unseen videos for this camera in range]
  C --> M
  M -->|Each eligible video| F[Private download and preparation with timing repair]
  M -->|If eligible, independent of delivery| W[At most one shared follow-up]
  W --> Q
  F --> R[One current offer on that camera]
  R --> T[Linked recording trigger]
  T --> H{HAP requests a stream?}
  H -->|Yes| D[Claim the ready clip]
  D --> FMP4[Yield fragments until final packet or cancellation]
  FMP4 --> X[Release resources and advance the queue]
  H -->|Offer expires| X
```

### Accessory identity and event ingestion

1. **Bind once, verify on discovery.** Resolve account, network, protocol target (`camera`, `owl`, or `doorbell`), and provider ID before looking up a cached accessory. The [platform](../../src/platform.ts) uses kind/ID for legacy lookups and associates a single module on the network. Neither proves physical identity or per-camera storage. Preserve verified UUIDs, service subtypes, links, and rooms. An account change, ambiguous match, reused ID, or module move invalidates pending work. Never attach new footage to a previous owner's camera. Validate renames and collisions against all discovered devices, including excluded ones.
2. **Keep public events independent.** Use the [existing receiver](../../src/blink-api/fcm/source.ts) and [message parser](../../src/blink-api/motion-events.ts). Verify authenticated scope, target, device, and offset-bearing time. Fence stale and future messages before any public edge. Test a previously unseen message replayed on reconnect. Keep public freshness separate from the longer clip retrieval deadline. Use existing motion exposure and reset settings. A storage failure cannot suppress otherwise valid public motion.
3. **Keep two independent deduplication rules.** The transport message ID suppresses repeat notifications. A scoped provider clip identity suppresses repeat downloads across alerts, manifests, and retries. No event-to-video join is required. Coalesce camera scans without coalescing real doorbell presses. For a nonrepeatable ring, save a bounded deduplication receipt before publishing. A crash in between can lose the ring. Do not replay an uncertain ring on restart. Receiver disconnects degrade event coverage and reconnect with bounded backoff.
4. **Qualify the doorbell in two steps.** The APK handles `media/button_press` separately (`ProcessNotification` 335–344, 489–515). The parser dispatches a verified press to the existing [ring method](../../src/accessories/doorbell.ts). Feed one valid press and a duplicate to the plugin and assert one switch event with no invented motion. Keep motion-only recording for the pilot. Moving to `DoorbellController` adds a [recording trigger](https://developers.homebridge.io/hap-nodejs/interfaces/CameraRecordingOptions.html). Cover a press-only recording fixture, selected trigger support, and a request arriving before the file is ready. Never ring again to deliver media.
5. **Preserve controls.** Use the existing command gate for deliberate Live View, snapshots requiring capture, and settings changes. Prefer passive thumbnails on recording cameras and obey Home's snapshot permissions. Confirm requested arm, motion-enable, and device-control changes from provider state. Leave Blink's notification timing and clip length alone. Some devices always notify early. [Blink motion settings](https://support.blinkforhome.com/en_US/understanding-motion-detection)

### Recording permission and lifetime

- Keep the existing per-camera opt-in, default off. Separate service exposure from temporary route health. Do not remove services, change snapshot mode, or clear pairing when a drive fills, push disconnects, or a token refreshes. No background media retrieval to test eligibility.
- Admit work only with an authenticated binding, enabled camera and recording, a valid HAP selection including the appropriate trigger, and a qualified source. Default to idle while selection is absent. Use fixtures for new routes. Production never downloads with recording disabled.
- Capture the camera, source, and permission generation at admission. Both event and capture must fall within the allowed period. Invalidate work on change. Check the in-memory generation and cancellation flag before side effects and packet yields. No repeated discovery, configuration parsing, or provider read. A format-only change invalidates pending preparation and offers. An active stream can finish its pinned format while permission remains valid.
- On revocation, abort pending work, clear the ready edge, terminate local conversion and affected streams, and retire owned media. Preserve unresolved provider commands. Yield nothing further after observing revocation. Packets already handed to HAP cannot be recalled. Re-enable starts a fresh period. A restart cannot replay the previous one.
- Audio requires both user and Home permission. Stop an audio-bearing stream on revocation. A video-only stream may stay video-only. Blink's source file may already contain audio. Disclose that temporary source storage, skip audio decoding and omit the output track when disabled. Never enable a microphone or change Blink recording preferences.

### Collect every unseen video from the notified camera

**The alert chooses a camera. The catalog supplies the videos.** Preserve the useful part of [today's behavior](../configuration.md#clip-matching-and-scheduling). The [runtime](../../src/native-recording-runtime.ts) already lists pending clips oldest first. Remove the separate decision about whether one clip satisfies one alert and ends retries. Multiple nearby videos are normal. Keep strict checks on camera identity, permission, video identity, and safe retrieval.

#### One user-facing time window

Use **Clip lookback (seconds)** in Recording settings. Optional key `nativeRecording.clipLookbackSeconds`, integer 1–86,400. When omitted, inherit the current `maxJobAgeSeconds` value (normally **900 seconds**). That preserves the existing collection horizon. Keep the two meanings separate. Lookback controls inclusion in a scan. Job age limits how long the bridge may spend on a notification. Retry settings only govern further attempts. A five-minute lookback must work even with a longer retry deadline. Leave the zero minimum on routine catalog spacing.

Use the instant a fresh listing starts, in UTC, as the end of the scan. This includes videos that started after an early alert and keeps the window fixed between pages. Take the same cutoff for every camera sharing that snapshot. The permission boundary always wins. In settings, warn when the lookback is shorter than the expected notification and listing delay. For example, a 30-second lookback can miss a clip that started 60 seconds before discovery. Never silently expand a user's limit.

```text
from = max(camera recording enabled since, scan start − lookback)
through = scan start
for each completed video in [from, through] for the notified camera, oldest first
    skip if this scoped clip is already claimed, downloaded, or retired
    claim and retrieve the clip when capacity and provider ownership allow
    commit a verified local asset before offering it to Home
```

For example, a 16:00 alert leads to a 16:01 scan. With a 15-minute lookback and permission since 15:30, include 15:46:00 through 16:01:00. If the camera has unseen videos at 15:48, 15:59:50, and 16:00:04, collect **all three**. Skip an already captured 15:53 video, another camera's 15:59 video, and anything before 15:46. If recording was re-enabled at 15:55, the 15:48 clip stays out. A video first listed at 16:02 with a 15:58 timestamp is still eligible even after newer clips were collected. A “last timestamp seen” cursor alone would lose it.

Include actual saved videos regardless of whether Blink labels them motion, press, or a manually saved Live View. Explain that broader scope at opt-in. Never initiate a Live View to obtain one. Ignore thumbnails, metadata-only events, missing media, and deleted entries. A recovered video never replays a public motion event or rings the doorbell. It can produce a delayed Home recording or Home notification. Home can group several clips together.

#### Bounded discovery and delivery

1. **Schedule by camera.** For each accepted notification, keep its earliest eligible scan and fixed expiry. Coalesce due work by account, route, and camera. Index the shared module catalog once for all due cameras on that module. A camera without a pending notification stays out of scope. A later push cannot postpone an earlier scan. A push received during a listing retains a later check. A cached listing may contribute unseen rows still within the new window. It cannot establish that a later notification was covered.
2. **Drain the listing.** Reuse [`findNativeClips`](../../src/blink-api/native-clip-matcher.ts) and the [coordinator](../../src/native-recording-coordinator.ts). Filter once per listing using the set of due cameras. Collect every distinct eligible row, including ties. Sort by time, then stable ID. Take one clip per turn so another ready camera and ordinary user commands can proceed. A bad row gets a reason and cannot starve the rest. Finish a listing without asking Blink to rebuild it for each row. When a listing is capped or a continuation is unproven, report incomplete coverage.
3. **Deliver immediately, even if more clips may arrive.** Keep the ceiling of one shared follow-up for late Blink clips, subject to the configured retry budget, delay, module spacing, cooldown, and original deadline. Reuse another due scan whenever possible. Zero retries means one scan. A follow-up cannot schedule another. Keep provider error recovery separate. Never delay delivery for a follow-up or use an HKSV outcome to schedule one.
4. **Make the work durable.** Use the existing serialized owner and index. The native identity includes account, network, module, clip ID, native camera name, and normalized capture time. Cloud uses verified scoped device and media IDs. Exclude temporary URLs, page cursors, manifest IDs, notification IDs, and Home stream IDs. Claim before dispatch. Atomically index the private verified download with its consumed identity. An in-flight claim suppresses parallel attempts. A definite unsent attempt can be retried. Uncertain provider work must reconcile before any new allocation. Reuse the existing per-asset receipt even when one alert yields several videos.
5. **Separate collection from delivery.** A downloaded clip stays collected if the hub declines it. Retry eligible local preparation from that file only. Use the existing maximum job age from durable download admission as the deadline to start delivery. A later scan cutoff cannot expire a queued file. Keep consumed IDs while clips are pending or still eligible under any active snapshot or lookback. Pause on capacity pressure and report expired work. Never evict an active deduplication record to make space. Restart retires old-period media and preserves unresolved command obligations.

**Choose the fewest scans that recover the footage.** Compare one scan with one shared follow-up using recorded catalog fixtures, including an older video already available while a newer one is still being written. Prefer a single scan if both collect the same set. A dedicated follow-up can double manifest requests. A clip appearing after the last scan needs a later alert while it remains in range. Honor the configured initial delay (60 seconds by default) and module spacing. Add no settling delay.

#### Source-specific rules

**Sync Module.** A catalog without a provider camera ID needs an exact native name or the verified case-sensitive ASCII-alphanumeric alias, unique across the full module inventory. Reject conflicting reuse of a clip ID or indistinguishable camera names. Keep [native storage](../../src/blink-api/native-storage.ts) responsible for one manifest POST → accepted parent status → valid first child catalog GET. Each chosen clip needs its own preparation POST → known command status → validated media GET. Require `complete=true` and numeric `status=0`. A missing child cannot be replaced with the parent ID. Use the catalog's offset-bearing `created_at` only where verified. No extra storage probes or generic completion POST.

**Cloud.** Reuse [`getMedia`](../../src/blink-api/client.ts) for the filtered account POST. The [response types](../../src/types/blink-api.ts) include scoped device identifiers and a pagination key. In the APK, `MediaPostBody.buildFilters` groups server IDs by camera type and omits unused filters. `MediaPageKt` carries a nullable pagination key. Use a frozen time range, bounded pages and bytes, exact ID handling, repeat-cursor detection, and deduplication across moving pages. Never infer a cursor from the purge ID. Revalidate device, network, and video status locally. Preserve valid large IDs without rounding or reject the response if exact parsing is unavailable.

**APK check.** The 61.0 base APK (29859371, SHA-256 `758085236e6bced77d5bc7f4c28651e66004043f4349ce4c2a0be9cf54d26615`) distinguishes creation time from clip start. In `com.immediasemi.blink.video.clip.media`, see `MediaPostBody` 412–478, `MediaPageKt.toMediaPage`, `BackendMedia$$serializer` 48–74, and `StandardMedia` 526–565. The app parses the optional `clip_start_millis` **string** as an offset date/time and distinguishes non-video event rows. Validate actual units, keys, and timestamps per route. Use verified clip start where available. Reject unknown timing at a permission boundary. An optional cloud push video ID is diagnostic only. See the [extracted contract](../api-contract/blink-59.2-29823413.md) and [APK audit](../audits/2026-11-09-blink61-recording-protocol.md).

**Source authority.** Bind the route at admission. Never switch sources on temporary error or combine backup and original. Re-evaluate changed entitlements for future scans. The APK's `MediaSourceResolver` 86–119 handles a presigned location separately. Qualify the permitted HTTPS origin, path, and authorization for each source. Never forward Blink authorization to another origin, follow arbitrary redirects, or give FFmpeg a remote URL. Do not mark clips viewed, favorite them, delete them, or alter Blink settings.

#### Request and resource limits

Keep [command recovery](../adr/003-blink-command-recovery.md) and [native recording ownership](../adr/007-event-driven-native-recording.md). Persist dispatch intent and a returned command ID. A timeout without an ID cannot authorize a replacement POST. Observe only known IDs within the original budget. A terminal refusal, a local no-send result, and an ambiguous POST need different handling. Count actual requests, including refusals and retries. With **M** successful native manifests and **N** distinct downloads, the ordinary path uses **M + N** preparation POSTs and **M + N** result/file GETs, plus status reads. One shared listing with three clips means four POSTs, four result/file GETs, and status reads. No event or outstanding obligation means zero recording-specific catalog, clip, or live-view requests.

Start with one account command owner, up to 30 status reads per native command at two-second spacing, and a maximum 120-second ownership lease bounded by the earlier deadline. Preserve the lease and consumed budget across recovery. Expiry records local abandonment. It cannot prove the module is idle. Defaults are 128 waiting/active jobs, 128 MiB of owned source cache, and one conversion at a time. Apply the existing 32 MiB source and output limits individually, 64 MiB of accounted media buffers, 90 seconds of media, and a 120-second preparation deadline. These are ceilings. Release capacity as soon as work ends. Measure resource use in the test harness.

### Local media and Home delivery

Use the [external FFmpeg path](../adr/008-external-ffmpeg.md) and [existing delegate](../../src/accessories/native-recording-delegate.ts). Acquisition can proceed while a prepared recording streams. Keep one ready or active recording per camera. A new alert never replaces an active file. Start work from the existing queue and callbacks. Avoid rescanning the queue every second while waiting for a known deadline or a stream to close.

#### Fast repair for dropped frames

**Keep the existing [recording converter](../../src/accessories/external-recording.ts) as the only repair path for both USB and cloud.** Use the picture times it already reads. An ordinary gap costs no extra FFmpeg invocation. Do all required work before raising the recording trigger. Never pause an open HDS stream to repair a clip.

1. **Preserve real gaps.** If one or several pictures are missing but the timestamps are sound, let the previous picture cover the gap until the next real picture. At 15 fps, a missing picture can leave about 133 ms between pictures. Keep that interval, the known source end, and the audio offset. Never compress the timeline, interpolate motion, or speed up subsequent frames.
2. **Correct only known Blink metadata.** The converter already recognizes specific H.264 metadata-only samples. Remove only their extra clock time. Preserve any real gap in the same clip. A decoder error alone cannot identify a metadata sample.
3. **Keep fragments usable.** Target fragments of up to one second to reduce each transfer burst. When a gap crosses a planned boundary, start a new fragment on an earlier real picture during the same encode. A single held picture can use the larger negotiated budget, which is the smaller of the selected fragment and keyframe intervals minus 200 ms. Keep the source audio when permitted. A video gap never triggers the audio repair retry.
4. **Bound the failure.** If no actual picture fits the timing budget, the timeline is ambiguous, or the video cannot be decoded safely, retire just that clip with the existing failure reason and advance the queue. No second video repair pass, redownload, or change to Blink settings. Missing images cannot be reconstructed from timing information.

**Local evidence at `54f3624`.** The existing [FFmpeg suite](../../__tests__/external-recording.test.ts) passed all 84 tests with FFmpeg 9.1. Its one-second fragment and keyframe settings allow 500 ms and 700 ms gaps and reject a one-second gap before encoding. That cutoff depends on the negotiated settings.

An isolated test added 24 synthetic cases. At 15 and 30 fps, with audio on and off, generate three seconds of 320×180 video. Compare intact video, four scattered drops, two three-frame bursts around seconds one and two, and both patterns together. Repeat the intact and combined cases with [metadata-only samples](../../.github/scripts/external-recording-check.mjs) inserted every five pictures. All cases kept the expected remaining pictures and three-second duration within 1 µs, used one video encode, and used the same number of FFmpeg processes as their respective controls. This measures handling of missing pictures with valid timestamps. It says nothing about the recovery of corrupted H.264 reference pictures or Pi throughput.

#### Delivery lifecycle

| State | Required behavior |
| --- | --- |
| Downloaded → prepared | Verify private source ownership and integrity during the existing read. Use the guarded local descriptor and the negotiated format. Reuse parsed fragment boundaries, continuity, keyframes, track counts, and size limits. Prepare once normally. Keep bounded recovery for a classified failure before publication. |
| Prepared → offered | Install the immutable, expiring offer before raising the linked recording trigger. Keep public motion separate. Expiry without a request releases the file immediately. No second offer. |
| Offered → requested | Claim the one valid offer in memory. Reject a missing, expired, busy, or revoked offer promptly. A request has no Blink clip ID. Never block a request on a download, a conversion, or a second check with Blink. |
| Requested → ended | Yield initialization and paced, ordered fMP4 fragments. Use monotonic time. Mark only the final packet. Check the in-memory permission and cancellation flags before yielding. Cancel pending waits immediately on close, abort, or revocation. |
| Ended → retired | Clear the trigger and release owned media as soon as the generator no longer needs it. On early close stop immediately. After a final yield retain only the stream state needed for HAP teardown. Advance once the slot is free. Use the existing bounded fallback if a callback never arrives. No additional grace period. |

**Preparation cost.** [Preparation](../../src/accessories/native-recording-preparation.ts) verifies the generated fragment layout and clocks while parsing. The [converter](../../src/accessories/external-recording.ts) retains a decoder fallback for layouts whose timing cannot be established this way. The normal path retains input checks, encoder errors, and source integrity checks. Tests decode the output for detailed comparison. A classified audio fault can still use the existing bounded silence repair.

**Opening cadence.** With a negotiated budget above one second, the delegate yields complete short fragments that fit within that initial video time immediately. It yields subsequent short fragments once their video end fits within elapsed time plus that budget. A fragment at or above the budget, or without a valid duration, keeps its start-based deadline. For a four-second selection, the budget is 3.8 seconds. Three one-second fragments can go immediately, and the fourth is due at 200 ms. The delegate yields one packet at a time. HAP 2.4.0-beta.23 waits when the socket is full. This changes packet timing while preserving the original media timestamps.

**Transport limits.** HAP can keep a camera busy after the final packet. The reviewed libraries can close the stream after 12 seconds. Do not start an overlapping stream or delay other cameras during teardown. Honor the existing close callback and optional abort signal. HAP can give the same callback for a timeout and a peer close. Leave the origin unknown. [Delegate behavior](https://developers.homebridge.io/hap-nodejs/interfaces/CameraRecordingDelegate.html)

### Apple transport decision

Use HDS for this design. Apple's [developer preview](https://developer.apple.com/download/files/HomeKit-Secure-Video-Open-Source-Compatibility-Guide.pdf) uses a separate event queue and timestamped buffer requests. A finished Blink file may lack the requested lead-in. Leave that transport and continuous buffering out of scope.

## Plugin acceptance contract

**Acceptance is a rule for tests and interpreting existing outcomes.** Production runs no validation job after delivery. Use only normal plugin state, HAP callbacks, and existing redacted events. A correct response to an early close is a passing behavior even though the transfer ended early.

| Observation | Expected plugin behavior |
| --- | --- |
| Recording disabled, configuration missing, or permission revoked | Stay idle or cancel affected work. No further media is sent after revocation. |
| Eligible clip ready | Offer once to the correct camera and raise its linked signal. A plugin failure to prepare or publish remains a failure. |
| No request by offer expiry | Clear the signal, retire as `not-requested`, and continue. |
| HAP requests the full stream | Supply initialization, ordered fragments, and exactly one final marker. An ACK is optional. |
| Close before final, including `NORMAL`, abort, or disconnect | Stop without a fake final packet. Record the observed outcome, free resources once, and allow the next offer. |
| Late, missing, or duplicate callback | Respect the bounded lifecycle of the original stream. Never touch a newer offer, wait for additional evidence, or replay media. |

The [runtime](../../src/native-recording-runtime.ts) logs `home-transfer-finished` when the delegate yields the final fragment to HAP. The legacy `final-fragment=true` field reflects that same boundary. HAP may still be sending chunks of that fragment. Only `home-transport-acknowledged` records an acknowledgment, and Apple Home playback or retention requires separate confirmation. Rejections and terminal outcomes log a bounded `reason` when available. For example, `hap-close-cancelled` records a HAP close with CANCELLED and `ack-wait-expired` records the plugin's own fallback timer. Use [count-hksv.py](../../scripts/count-hksv.py) to see final yields, acknowledgments, and each logged outcome. No minimum request, yield, ACK, or playback rate applies.

A wrong camera, a duplicate offer, leaked audio, a malformed stream, an unhandled error, a stalled queue, or excess provider requests are plugin defects. Never turn an external outcome into a diagnostic probe, alert, configuration change, or retry.

## Phased implementation and release gates

| Phase | Changes | Evidence from the plugin and its tests |
| --- | --- | --- |
| **0. Establish the baseline** | Pin the package and HAP versions. Use sanitized push, catalog, and local media fixtures. | Record the current request count, conversion passes, time to first offer, and peak memory on the same fixtures. Keep configured delays separate from processing time. |
| **1. Exercise the delegate** | Extend [assembly](../../__tests__/native-recording-assembly.test.ts) and [delegate](../../__tests__/native-recording-delegate.test.ts) tests. Remove post-publication retries. | Simulate each outcome above and prove the next clip can proceed. Verify independent public and recording signals, selection restore, and cancellation. No live hub or Blink traffic. |
| **2. Simplify USB collection and preparation** | Replace alert matching with bounded camera scans in the [runtime](../../src/native-recording-runtime.ts) and [coordinator](../../src/native-recording-coordinator.ts). Add a combined frame-drop and metadata case before streamlining [media preparation](../../src/accessories/native-recording-preparation.ts). Update its documented contract alongside the code. | Pass the catalog and media cases below. Offer the first clip while remaining work is queued. Ordinary frame loss must cost no extra encode, process, or retry. Healthy output requires no extra decode for acceptance. |
| **3. Add cloud independently** | Extend the [media decoder and types](../../src/types/blink-api.ts), [client](../../src/blink-api/client.ts), and event routing. Reuse the same queue, selection, preparation, and HDS path. | Cover scoped cloud responses, overlapping pages, expired links, plan changes, and incomplete catalogs. Zero USB commands for cloud. USB can ship independently. |
| **4. Expand coverage** | Exercise doorbell, standalone, legacy, XR/XR+, and newer device profiles separately. Include multi-camera bursts, reconnects, topology changes, and audio policy. | Verify generated HAP services, events, media, and cleanup with representative inputs. Report exactly which routes and profiles were exercised. Preserve other working controls. |

### Smallest implementation changes

1. **Reuse the bulk selector.** Keep its scope, name collision, and conflicting-ID checks. Remove clip-length guesses, `matched`, `ambiguousThrough`, and per-alert candidate history. Retire the single-match helper, unused clip-length accessors, and event-satisfaction callbacks once callers and exports are checked. Use existing scan outcomes for diagnostics. Zero new clips can be a successful scan.
2. **Keep the state writer.** Persist the scope, scan cutoff, remaining attempts, and original deadline, with the current owner and clip index. Preserve unresolved operations on migration. New permission periods retire previous work. Keep `consumed` separate from delivery outcomes. Use the larger required retention horizon for deduplication and reject capacity pressure explicitly. Include cached and in-flight identities. Test a crash after each durable write and before each external side effect.
3. **Keep one setting for clip age.** Update [configuration](../../src/native-recording-config.ts), [schema](../../config.schema.json), [settings UI](../../src/homebridge-ui/public/settings-ui.js), [validation](../../src/homebridge-ui/settings-validation.ts), [migration](../../scripts/migrate-native-recording-config.cjs), [schema tests](../../__tests__/native-recording-schema.test.ts), and [troubleshooting](../troubleshooting.md) together. Leave lookback unset in the schema so saving unrelated settings preserves an inherited custom job age. Retire `matchToleranceSeconds` from setup. Accept and ignore the old key with one migration notice. Do not turn a 15-second tolerance into a 15-second lookback. Preserve configured delays, retry ceilings, cache limits, and per-camera opt-in. Explain the new default and the possible inclusion of other saved videos before rollout. Compare old and new decisions offline without doubling Blink traffic.
4. **Reuse delivery state.** Remove the [runtime's retry after `not-requested`](../../src/native-recording-runtime.ts). Keep existing bounded handling of pre-publication faults and outstanding Blink commands. Reuse the current clip identity, stream state, and terminal receipt. Derive early versus final close from the existing final-packet flag. No new identifier scheme, per-fragment logs, persistent history, or extra writes for acceptance. Keep raw media, payloads, credentials, and URLs out of logs.

### Catalog acceptance examples

Use a frozen 16:01 scan with the 15-minute default and permission since 15:30, unless specified.

| Input | Expected result |
| --- | --- |
| One notification, three unseen clips including a time tie, one duplicate row, another camera, and a future row | Three unique downloads in deterministic order. A duplicate push causes zero duplicate downloads. Other camera untouched. |
| Two cameras on one module, both due | One prepared catalog, two independently filtered sets. Fair turns. One camera's busy Home stream cannot replace or cancel the other's clip. |
| 15:45:59.999, 15:46:00, and 16:01:00 | Exclude the first, include both endpoints. Re-enable at 15:55 cuts out the 15:46 clip. Reject unknown or inconsistent source time at a privacy boundary. |
| Early alert, older clips listed, delayed row on the next page, shared follow-up, or next notification | Collect older rows now and the late row once. No replay or repeated public event. An empty final scan ends cleanly. A page cap is reported as incomplete. |
| Identical IDs on separate scopes, name collision in excluded inventory, rotated URL, two rows sharing a timestamp | Keep scopes distinct, suppress the ambiguous camera, deduplicate the rotated link, and preserve both distinct same-time videos. |
| Empty catalog with and without a retry budget | At most one shared follow-up when allowed. Never repeat because of an HKSV outcome. |
| Busy or refused command, crash before response, invalid child, interrupted download, full disk, policy off during delivery | Reconcile only known commands, never duplicate uncertain work, emit a bounded reason, resume safely when possible, and yield nothing after revocation. |

### Focused tests and performance budget

Use the existing plugin tests with a fake clock, local files, simulated Blink responses, and a HAP consumer. The harness observes normal plugin behavior. It never opens Home, queries a hub, collects exports, or requires a person to check playback.

1. **Delivery.** Consume a full stream and then stop at different fragments, including before the first one. Simulate no request, early `NORMAL`, abort during pacing, ACK before generator cleanup, late or duplicate close, and missing callbacks. Check packet order, final markers, cleanup, and a second clip for the same camera. Advance the fake clock through expiry instead of sleeping.
2. **Media.** In the [FFmpeg tests](../../__tests__/external-recording.test.ts), compare a clean clip with a clip missing isolated pictures and a burst at a fragment boundary. Mix in metadata-only samples. Verify surviving timestamps, source end, audio alignment, disabled audio, and equal process counts. Keep the over-budget gap, corrupted video, approved silence repair, cancellation, and full-cache cases. Run exhaustive comparisons only in tests.
3. **Cost.** Compare the same short clip, one-minute clip, and multi-camera burst against the baseline. Count provider calls and FFmpeg processes and measure time from download to offer, request to first packet, and peak memory. Require zero extra provider calls, disk writes, full decodes, or timers for acceptance. Require zero recording traffic while idle without outstanding work. Verify that cancellation interrupts pacing and one busy camera cannot block the others. These measurements run in tests only.

## Risks, release, and rollback

| Risk | Mitigation |
| --- | --- |
| Blink reports busy, refuses commands, or delays controls | Coalesce scans and honor the existing command owner, limits, and cooldown. Handle only failures observed in normal work. Never poll to verify a save. |
| Broader collection includes old or unintended material | Display the window and scope at opt-in. Enforce camera and permission boundaries. No pre-enable footage or public replay. Keep the source on Blink untouched. |
| A burst overwhelms the Pi | Enforce capacity before acquiring more media. Serve ready clips promptly, share catalogs, and test queue fairness and memory limits offline. |
| Reduced media checking misses damage | Use the guarded converter and bounded fragment parser. Test known failures before shortening the production path. Keep the existing protection wherever a cheaper check misses a known failure. |
| A hub closes early, never requests, or drops a selection | Respect the callback or expiry and wait for normal selection updates if needed. Keep controls working. Never assume storage, force a reoffer, or reset the accessory. |

For a plugin regression, preserve pairing, current credentials, and pending command records. If rollback is needed, check state compatibility and use the approved registry release through Homebridge. A missing ACK or unobserved Home result alone never triggers rollback.

The contract above is the entire recording acceptance gate for this design. Historical playback observations in the [release guide](../RELEASE.md#homebridge-upgrade-and-acceptance) and [verification notes](../verification/README.md) do not add a Home app requirement. Keep package, CI, upgrade, authentication, and release-stage requirements separate. Release and deployment are separate steps.
