# How Blink becomes an Apple Home camera

[Documentation home](README.md) · [Illustrated setup](../output/articles/set-up-blink-cameras-in-apple-home/index.md) · [Recording checklist](configuration.md#recording-setup-checklist)

Reviewed for 2.1.1.

Homebridge connects your Blink account to Apple Home. This plugin discovers
devices, publishes HomeKit accessories, and translates controls and media.
Blink supplies camera feeds and native recordings. Apple Home controls its camera
permissions and recording history.

## Live viewing and recording take different paths

| Use | What starts it | Video source | What to expect |
| --- | --- | --- | --- |
| **Live viewing** | Open a camera in Home | An explicit Blink live feed, converted by externally installed FFmpeg | View the camera now. Opening a feed can wake the camera and use battery. |
| **HomeKit recording** | A motion push schedules work for a recording-enabled camera | Saved Blink clips from native USB storage or the experimental cloud route | Download, preparation, and Home delivery happen after capture. Discovery runs on demand. |

Recording is **off by default**. Enable it per camera in plugin settings, Save,
and restart the Blink child bridge. Then allow recording separately in Home.
Both paths use the camera's existing Home accessory; enabling recording does not
create a replay camera or replace live viewing.

Live viewing and recording require a separately installed **FFmpeg 6.1 or later**
with the [required media capabilities](streaming.md#packaged-codec-requirements).
The [included helper](streaming.md#what-the-included-helper-does) protects live
packets and starts FFmpeg under process limits. The plugin manages Blink
requests. Check the Homebridge service's PATH or configure `ffmpegPath` before
testing video.

The plugin's camera-audio setting affects both paths. Home also has a separate
recording-audio permission. Video-only recording is valid. Live output quality
presets do not set Home's recording format; explicit camera input quality changes
Blink's persistent quality setting too. See [quality settings](streaming.md#input-and-output-quality).

## Follow the video

```mermaid
flowchart TB
  subgraph live[Live viewing]
    direction LR
    H[Open camera in Home] --> L[Blink live feed]
    L --> W[External FFmpeg converts media]
    W --> S[Helper protects live packets]
    S --> V[Live video and audio in Home]
  end
  subgraph saved[Native recording]
    direction LR
    M[Blink motion push arrives] --> Q[Schedule native clip lookup]
    Q --> U[Eligible saved clips are found and downloaded]
    U --> P[External FFmpeg prepares clip]
    P --> O[Clip offered to Home hub]
    O --> C[Home hub may request the clip]
  end
```

The plugin owns its authenticated push receiver. You do not need a Firebase
console project or a phone's notification token. Public motion, doorbell press
alerts, and recording are independent and use the shared receiver.
The plugin sends a fresh authenticated Blink press to the existing
Doorbell service even when the public motion sensor is hidden. The press path
doesn't start clip discovery. Normal status polling runs independently.

For USB recording, confirm a fresh clip plays in Blink's **Local Storage** list
before testing Home delivery. Daily Cloud Clip Backup uses a separate storage
workflow. The plugin also has an experimental cloud route for
qualified motion notifications. Live Blink cloud compatibility has yet to be
demonstrated.

## Understand the delay

Each authenticated motion notification schedules a bounded check for its camera.
The first lookup is normally eligible after 60 seconds. The scan
collects unseen videos within **Clip lookback (seconds)** and the active
recording permission period. One scan can collect multiple saved videos,
including manually saved clips. A scan with no eligible clips or only older
video can schedule a single follow-up within the configured limits.
[Clip matching and scheduling](configuration.md#clip-matching-and-scheduling)

After preparation, the plugin offers a finite recording to Home. The hub decides
whether to request and retain it under your permissions. Its timeline can show
delivery time rather than the original capture time. This path does not establish
pre-event recording or arbitrary historical insertion.

## How recording queues handle overlapping motion

A scan includes eligible unseen clips from the current recording permission
period, including those captured before the alert.

![Corner queues C3 during its C1 transfer, sends C1, C2, and C3 in sequence, and overlaps with Entry’s E1 transfer.](assets/blink-homekit-clip-queues.png)

*Illustrative timeline for the per-camera catch-up design.*

Each motion alert wakes a check for that camera’s eligible, completed Blink
clips. A check can wait up to three extra seconds to include another alert
from the same camera. Cameras on the same Sync Module can share a catalog.
Live View takes priority over queued clip requests. An interrupted download
can restart from the beginning, so opening a live stream may delay a saved clip.
Corner can queue more clips during an active transfer, then send its oldest
ready clip when its HomeKit recording slot clears. Entry can transfer its own
clip concurrently. The visible motion timer runs independently of the recording
trigger.

## Check the three permission layers

| Layer | What you control | First verification |
| --- | --- | --- |
| **Blink** | System arming, camera motion and native storage | A fresh native clip plays in Blink. |
| **Plugin** | Camera inclusion, motion visibility, per-camera recording and shared audio | Save settings and restart the Blink child bridge. |
| **Apple Home** | Camera access, Home/Away recording modes, event filters and recording audio | Allow Stream & Allow Recording in each desired mode; use Any Motion first. |

Home's **When Home** and **When Away** choices are separate. Home determines the
active mode from household location information. **Stream** alone allows viewing;
notifications alone do not allow recording. Check **More Options**, Activity Zones
and **Record Audio** for each camera. Follow the [recording checklist](configuration.md#recording-setup-checklist).

## Read evidence at the right stage

A successful connection test establishes that Blink accepted the stored session
for that check. A motion event establishes an observation. A downloaded native
file establishes source availability. A preparation or transport receipt
establishes progress toward Home delivery.

Only opening the saved event and letting playback advance establishes that the
particular recording is present and playable in Home. A notification, thumbnail,
live-view label or transfer acknowledgement cannot establish that result.

The host keeps temporary working media for processing and delivery, then removes
it at a terminal result. It is not a recording backup. Original Blink clips
remain on Blink storage; keep important footage using the relevant export
controls. Recoverable faults may use bounded media repair, including disclosed
replacement silence when original audio cannot be recovered. Home's audio-off
permission remains respected.

If a fresh Blink clip never appears in Home, follow the
[acquisition and preparation checks](troubleshooting.md#motion-arrives-but-no-home-recording-appears)
to locate the last completed step.

## Know the current limits

- Two-way talk remains unavailable.
- During development, saved Local Storage clips played in Home on two test
  cameras using the external FFmpeg backend. The experimental cloud route has fixture coverage only.
- Blink capture gaps, unsupported catalog rows, expiry, resource limits, and
  Home's retention decisions can prevent a saved Home copy.
- Blink's private interfaces can change. Current live-account evidence is limited
  to an EU account; authentication and release qualification have their own gates.

Continue with [illustrated setup](../output/articles/set-up-blink-cameras-in-apple-home/index.md),
[configuration](configuration.md), [troubleshooting](troubleshooting.md), or the
[one-time migration guide](native-recording-config-migration.md). The
[release guide](RELEASE.md) defines release gates.
