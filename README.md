![Blink for Homebridge — Outdoor 4, Video Doorbell and Mini cameras](https://raw.githubusercontent.com/sealad886/homebridge-blink-cameras-new-api/main/docs/assets/header-editorial-brand-wordmarks.png)

# <img src="https://raw.githubusercontent.com/sealad886/homebridge-blink-cameras-new-api/main/src/homebridge-ui/public/plugin-icon.png" alt="" width="40" height="40"> Homebridge Blink Cameras

Watch live video, arm Blink systems, and receive motion alerts in Apple Home.
With a compatible Sync Module, you can also send saved Blink clips to HomeKit
Secure Video. Recording is optional and off by default.

`@sealad886/homebridge-blink-cameras-new-api` · Unofficial community plugin

[![npm](https://img.shields.io/npm/v/%40sealad886%2Fhomebridge-blink-cameras-new-api.svg)](https://www.npmjs.com/package/@sealad886/homebridge-blink-cameras-new-api)
[![License](https://img.shields.io/github/license/sealad886/homebridge-blink-cameras-new-api.svg)](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/LICENSE)
[![Test](https://github.com/sealad886/homebridge-blink-cameras-new-api/actions/workflows/test.yml/badge.svg)](https://github.com/sealad886/homebridge-blink-cameras-new-api/actions/workflows/test.yml)
[![codecov](https://codecov.io/gh/sealad886/homebridge-blink-cameras-new-api/branch/main/graph/badge.svg)](https://codecov.io/gh/sealad886/homebridge-blink-cameras-new-api)

**[Illustrated setup](https://sealad886.github.io/homebridge-blink-cameras-new-api/)**
· [How it works](https://sealad886.github.io/homebridge-blink-cameras-new-api/how-it-works/)
· [Configuration](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/)
· [Troubleshooting](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/)
· [Offline guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/offline.html)

## Get started

1. Install the plugin in **Homebridge → Plugins**. For video, install
   [FFmpeg 6.1 or later](#requirements) on the same host.
2. Open **Settings** in a desktop browser and [sign in with Blink](#sign-in-and-account-verification).
3. Choose your cameras, click **Save**, and restart the Blink child bridge.
   Open a camera in Apple Home to check live video and sound.
4. For [HomeKit Secure Video](#homekit-secure-video), first play a new clip
   from **Local Storage** in Blink. Enable recording for that camera in both
   the plugin and Apple Home, then test a new event.

**Stable release** · **2.1.0** collects eligible unseen Blink clips on each camera's
motion-triggered scan, corrects gray HomeKit recording playback caused by
encoder timing, and retries discovery after startup network failures. For
upgrade details, see the [changelog](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/CHANGELOG.md).

This plugin uses private Blink interfaces. Live sign-in has been verified with
an EU account. Other regions have routing tests and Android app evidence only.
The production OAuth host is shared across regions. Blink selects the REST
tier after sign-in.

The current static API catalog is recovered from Blink Android 59.2
(`versionCode` 29823413), with Android 57.1 retained as the comparison and
bounded live-evidence baseline. See the [API contract](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/api-contract/README.md). Blink can
change these private interfaces without notice.

## Contents

- [Features and supported devices](#features-and-supported-devices)
- [Requirements](#requirements)
- [Installation](#installation)
- [Sign-in and account verification](#sign-in-and-account-verification)
- [Configuration](#configuration)
- [Using the plugin in Apple Home](#using-the-plugin-in-apple-home)
- [Live streaming and quality](#live-streaming-and-quality)
- [HomeKit Secure Video](#homekit-secure-video)
- [Troubleshooting](#troubleshooting)
- [Documentation and development](#documentation-and-development)
- [Disclaimer and trademarks](#disclaimer-and-trademarks)

## Features and supported devices

The plugin uses Blink push messages for motion and polls for device status.
It refreshes the stored session, reports connection faults, and exposes a
**Retry Blink Connection** switch. Cameras support live video, listening audio,
snapshots, and an optional manual snapshot refresh. Two-way talk remains
unavailable.

### Supported devices

| Blink Device | HomeKit Service | Features |
| ------------ | --------------- | -------- |
| **Network** | SecuritySystem | Arm/disarm all cameras in network |
| **Camera** | Switch + MotionSensor + optional TemperatureSensor | Enable/disable motion, motion events, reported temperature where available |
| **Doorbell** | Doorbell + Switch + MotionSensor | Enable/disable motion, motion events, and supported Blink press notifications |
| **Owl (Mini)** | Switch + MotionSensor | Enable/disable motion, motion events |

The plugin sends a fresh authenticated Blink doorbell press to the
existing HomeKit Doorbell service. Press alerts work with motion exposure off
and expire after 60 seconds. Motion notifications start clip scans.

Temperature sensing uses Blink's cached camera configuration metadata and does
not force a new physical measurement. Enabling it adds one bounded metadata read
per camera per normal state poll. Missing/offline readings produce a sensor fault;
Owl/Mini and doorbell temperature are not supported. See
[temperature configuration](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/#camera-temperature)
for global/per-device controls and sampling limitations.

#### SecuritySystem modes

The HomeKit SecuritySystem exposes standard modes:

- **Away Arm** → Network is armed
- **Stay Arm** → Network is armed (same as Away)
- **Night Arm** → Network is armed (same as Away)
- **Disarm** → Network is disarmed

Note: Blink only has armed/disarmed states, so all "armed" modes map to Blink's armed state.

## Requirements

- Homebridge 1.11.1 or later
- Node.js 20.3 or later within 20.x, or Node.js 22, 24, or 26 (see [package engines](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/package.json))
- A Blink account
- For live streaming and HomeKit recording, a separately installed **FFmpeg 6.1 or later** with H.264, Opus and AAC support. The plugin does not bundle FFmpeg. See [media requirements](https://sealad886.github.io/homebridge-blink-cameras-new-api/streaming/#packaged-codec-requirements).
- For [HomeKit Secure Video](https://support.apple.com/en-ie/guide/icloud/mme054c72692/icloud) (saving clips to HomeKit), an active iCloud+ plan is also required (sold by Apple)
- See also: [Setup HomeKit Secure Video on all your devices](https://support.apple.com/en-ie/guide/icloud/mm7c90d21583/icloud) (Apple Support article)

Install FFmpeg on the Homebridge host using your platform's package manager or a
build linked from [FFmpeg's download page](https://ffmpeg.org/download.html).
The default `ffmpegPath: "ffmpeg"` searches the Homebridge service's PATH. If the
service cannot find it, set **Advanced & troubleshooting → Media tools and tuning
→ FFmpeg executable** to its absolute path, such as `/usr/bin/ffmpeg` or
`/opt/homebrew/bin/ffmpeg`. A desktop terminal's PATH may differ from the service.
After authenticated discovery, the plugin checks the version and required
capabilities once at startup. Missing or unsupported FFmpeg produces a startup
warning and disables live video, snapshots and HomeKit recording. Installation,
arm/disarm, motion and other settings continue to work. Install or repair FFmpeg,
update the service PATH or `ffmpegPath`, then restart the Blink child bridge to
restore media. Authentication and pairing do not need to be removed.

## Installation

Homebridge advertises the Blink bridge to Apple Home using mDNS. In Homebridge
Settings, keep the working **mDNS Advertiser** or choose one supported by your
host. The setting belongs to Homebridge (`bridge.advertiser` in `config.json`).

| Setting | Host requirements |
| --- | --- |
| `ciao` | Homebridge's built-in mDNS option. On hosts with multiple interfaces, check that it advertises on the interface Apple Home can reach. |
| `bonjour-hap` | Homebridge's legacy mDNS option. Check that the host's primary interface reaches the Apple Home network. |
| `avahi` | Linux with `avahi-daemon` and D-Bus running and reachable by the Homebridge service. |
| `resolved` | Linux with `systemd-resolved` and D-Bus running, multicast DNS enabled, and DNS-SD registration permissions for the Homebridge service user. Homebridge marks this option experimental. |

Container setup and permission instructions are in
[Homebridge’s mDNS Options guide](https://github.com/homebridge/homebridge/wiki/mDNS-Options).
After changing the setting, restart Homebridge and
[verify the active advertiser](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/#apple-home-cannot-find-the-blink-bridge).

### Via Homebridge UI (Recommended)

1. Open the Homebridge UI
2. Navigate to Plugins
3. Search for "@sealad886/homebridge-blink-cameras-new-api"
4. Click Install

### Via npm

```bash
npm install -g @sealad886/homebridge-blink-cameras-new-api
```

Restart Homebridge after installing.

To upgrade from **0.10.0**, read the [one-time upgrade procedure](https://sealad886.github.io/homebridge-blink-cameras-new-api/migration/#upgrade-from-0100)
before installation. It preserves other plugins and creates a private backup when
conversion is needed. Existing camera identities and pairing are retained.

Use Homebridge UI for routine upgrades. Keep your existing camera
pairings and per-camera settings. See the
[upgrade and rollback notes](https://sealad886.github.io/homebridge-blink-cameras-new-api/migration/).
You can also update with the Homebridge service command:

```sh
hb-service add @sealad886/homebridge-blink-cameras-new-api
```

To install stable version `2.1.0` explicitly, use the exact registry version:

```sh
hb-service add @sealad886/homebridge-blink-cameras-new-api@2.1.0
```

An unversioned install selects stable.

Use the [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md)
for backup, child-bridge restart, verification, and rollback.


## Sign-in and account verification

Use a desktop browser to open the plugin settings in Homebridge UI and choose **Sign in securely with
Blink**. Enter credentials and hosted MFA only on Blink’s page, then return the
complete callback address through **Paste Blink Result and Finish**. Complete
any distinct post-token verification requested by Homebridge.

Follow the [sign-in and recovery guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/authentication/) for the full
procedure, clipboard fallback, session storage and known validation boundaries.
Never put passwords or verification codes into plugin settings.

## Configuration

Plugin settings have five sections: **Overview & connection**, **Cameras in
Home**, **HomeKit recording**, **Live viewing & sound**, and **Advanced &
troubleshooting**. Choose cameras from discovery rather than entering IDs.
Account maintenance and diagnostic logging are under Advanced.

Edits remain a draft until you click Homebridge’s **Save**. Save closes settings
and offers the normal restart workflow; restart the Blink child bridge to apply
changes. Camera selections or a successful connection check do not establish
that Apple Home has allowed recording or saved a clip.

The [configuration reference](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/) owns defaults, manual
JSON examples, exclusions, naming overrides and snapshot settings. The
[UI schema](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/config.schema.json) defines selectable fields and validation.

## Using the plugin in Apple Home

### Identifying camera controls

Each camera, doorbell and Mini/Owl control starts with the device name assigned
in the plugin (including a configured device-name override):

| Home service | Example |
| --- | --- |
| Enable or disable motion detection | Test Camera Motion Detection |
| Read-only motion sensor | Test Camera Motion Detected |
| Request a snapshot, then automatically return Off | Test Camera Refresh Snapshot |
| Doorbell service | Test Doorbell Doorbell |
| Network arm/disarm | Example Network Security |

The camera tile retains its assigned device name. Long names reserve space for
the control's purpose within HomeKit's name limit. Existing service identities
remain unchanged, preserving pairings and automations. The plugin updates both
Name and generated Configured Name on its controls when loading existing accessories,
while preserving a different Home-assigned Configured Name;
Home may retain a separate user-assigned name or cached tile label. Those labels
can be edited in Home without removing or pairing the accessory again. A name
chosen only in Home is not available to the plugin as a prefix for other services;
set a device-name override in the plugin for a consistent prefix throughout.

## Live streaming and quality

Live video and audio use the externally installed FFmpeg executable. Output quality is system-wide; input quality
is per camera. The default preserves automatic selection. Optional 720p/15 and
640×360/15 profiles reduce encoding work; 1080p/30 increases it. Smoothness depends
on the installed host and source; synthetic tests do not establish playback.

See [streaming and quality](https://sealad886.github.io/homebridge-blink-cameras-new-api/streaming/) for codec requirements, profiles,
2K input, software encoding, transport guards and known security limitations.

### What the included helper does

The package includes a small program for your operating system. It protects
live video and audio packets on their way to Apple Home. The plugin also uses
it to start your installed FFmpeg with limits on the process. FFmpeg converts
the media. The helper never polls Blink or asks the Sync Module for clips.

See [supported hosts and how the helper works](https://sealad886.github.io/homebridge-blink-cameras-new-api/streaming/#what-the-included-helper-does).

### Two-way talk status

Talkback remains disabled. See the [talkback guard](https://sealad886.github.io/homebridge-blink-cameras-new-api/streaming/#two-way-talk-status).

## HomeKit Secure Video

Recording is disabled by default. The plugin downloads and prepares saved Blink
clips for the same camera's Home timeline. The documented setup uses
**native Local Storage** on a compatible Sync Module. An experimental Blink
cloud route has fixture coverage only. Live viewing runs independently.

Homebridge keeps only temporary working copies. Save important clips separately.
Preparation repairs recoverable timing problems automatically. If normal conversion
fails, one salvage pass uses the remaining preparation budget. When audio cannot
be recovered, usable video can be delivered with an AAC silence track; the normal
log identifies the degraded audio. Home's audio-off permission still produces no
audio track. The source working copy is removed after processing reaches its
terminal result; the plugin does not maintain an archive of failed clips.

Set up each camera in both Blink and Apple Home:

1. In Blink, arm the system, enable that camera's motion detection and confirm a
   new motion clip plays from **Local Storage** on its associated Sync Module.
   A USB drive containing daily cloud backups does not establish this capability.
2. In plugin settings, enable **HomeKit recording** for that camera, Save and
   restart the Blink child bridge.
3. In Apple Home, open the camera tile, then **Settings → Recording Options**.
   Set **When Home** and **When Away** separately to **Stream & Allow Recording**
   for each mode in which you want recordings. Setting only When Away will not
   allow recording while Home considers someone at home; **Stream** alone does
   not allow recording.
4. Review **More Options** for each recording mode. For the first test, choose
   **Any Motion**; specific event types and Activity Zones can exclude your test
   event. Choose the desired **Record Audio** permission separately.
5. Have a compatible, connected home hub and an iCloud+ plan that supports your
   camera count. Trigger new motion, allow the native clip to finish, then verify
   playback in that camera's Home timeline. Open the saved entry and let playback
   advance; a thumbnail, motion alert or live view alone does not prove recording.

Home chooses its Home/Away mode from household location information. Its
notification settings and the plugin's **Motion Detected** sensor visibility are
separate from recording permission. See [Apple's camera recording instructions](https://support.apple.com/guide/home/hmeb54708fc8/mac)
and the [recording setup checklist](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/#recording-setup-checklist).

```json
{
  "exposeMotionDetected": true,
  "deviceSettingOverrides": [
    { "deviceIdentifier": "camera:123", "homeKitSecureVideo": true }
  ],
  "nativeRecording": {
    "initialDelaySeconds": 60,
    "retryIntervalSeconds": 5,
    "maxRetries": 10
  }
}
```

Use the actual discovered camera identity. The plugin owns a push receiver and
registers its delivery token against its existing authenticated Blink client.
Firebase console access and phone/tablet notification tokens are not required.
A public sensor named `<camera name> Motion Detected` reports motion promptly;
its existing service identity is preserved. Motion exposure, doorbell press
alerts, and recording use the shared receiver and remain independent.

The plugin uses your camera's current Blink notification setting. Both early
and normal alerts can start recording discovery. A motion notification schedules
a camera scan, normally after 60 seconds. The scan collects eligible unseen
videos from the current Home recording permission period and includes both ends
of the **Clip lookback (seconds)** window, measured back from the scan start.
This can include several saved clips, including manually saved videos. Leave the
lookback blank to inherit the maximum job age, normally 900 seconds. Devices on
the same Sync Module can share its catalog. A scan with only pre-alert clips or
no eligible clips can schedule one follow-up if the retry settings allow it.
See [clip matching and scheduling](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/#clip-matching-and-scheduling).

The completed video is downloaded before a finite local recording is offered to
HomeKit. Recording uses the externally installed FFmpeg; ordinary live viewing remains
a separate, explicit operation. The public motion indication is separate from
the internal recording trigger, which fires after local media is ready. Home's
camera, recording and audio permissions fence delayed and active work.

This delayed offer does not establish pre-event recording or insert a clip at an
arbitrary historical point in Home's timeline. The home hub decides whether to
request and retain it. Apple requires a compatible home hub and an eligible
iCloud+ plan; see [Apple's HomeKit Secure Video guide](https://support.apple.com/en-ie/guide/icloud/mme054c72692/icloud).
During development, Apple Home listed saved Local Storage recordings for two
test cameras using the external FFmpeg backend. Verify playback on your own cameras after updating.
Unsupported or malformed clips can fail preparation. Playback duration follows
the completed Blink clip. Home's timeline can show delivery time instead of
Blink's capture time.

The [recording configuration guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/#motion-and-homekit-recording)
owns timing and resource settings. Before upgrading an older HSV configuration,
preview the [one-off migration](https://sealad886.github.io/homebridge-blink-cameras-new-api/migration/).
It creates a private original-byte backup before an explicitly requested change.

## Troubleshooting

- **No clip in Blink** — Check the camera's motion setting, arming, and
  Local Storage first. Homebridge needs a playable source clip.
- **Clip in Blink but missing in Home** — Compare the motion, download, and
  Home delivery logs with the camera's [recording permissions](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/#motion-arrives-but-no-home-recording-appears).
- **Connection warning** — Check [which recovery step applies](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/#blink-connection-failure-in-homekit)
  before signing in again.
- **Live video fails** — Verify FFmpeg and the [included helper](#what-the-included-helper-does)
  separately. Keep tokens, callback addresses, and clips out of shared
  [diagnostics](https://sealad886.github.io/homebridge-blink-cameras-new-api/diagnostics/).

## Documentation and development

The [documentation map](https://sealad886.github.io/homebridge-blink-cameras-new-api/documentation-map/) identifies the canonical owner for
each topic and separates current guidance from historical evidence.

- [Contributing and local testing](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/CONTRIBUTING.md)
- [Vendor API contract and generation](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/api-contract/README.md)
- [Architecture decisions](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/adr/README.md)
- [Release, installation, rollback and acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md)
- [Security findings and delivery ledger](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/plans/security-hardening.md)

## Changelog

See [CHANGELOG.md](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/CHANGELOG.md) for current release notes and migration history.

## License

The JavaScript plugin uses the [MIT license](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/LICENSE). Native helper development
sources are GPL-3.0-or-later; see [native/COPYING](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/native/COPYING) and the pinned
dependency notices under [native/dependencies](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/native/dependencies/README.md).
Release packages include verified protection helpers and their corresponding
source under the native license and dependency notices. FFmpeg, x264 and Opus
libraries and source archives are not distributed in this package; the operator
provides the external FFmpeg installation.

## Credits

- API documentation derived from reverse engineering the Blink Android app
- Homebridge platform plugin architecture
- EU-region hosted, Android-refresh, REST-bootstrap, and restart evidence;
  non-EU accounts are not live-validated and remain APK-derived plus
  mocked/parameterized pending authorized validation

## Disclaimer and trademarks

This is an independent, unofficial community project. Neither the developer nor
this project is affiliated with, endorsed by, sponsored by, or otherwise
associated with Immedia Semiconductor, LLC or any of its affiliates, Amazon.com,
Inc. or any of its affiliates, or the Homebridge project and its contributors.

Blink, Amazon, Homebridge, Apple, HomeKit, and other product names, trademarks,
and logos mentioned in this documentation belong to their respective owners.
Their use is solely to identify products, services, and compatibility; it does
not imply endorsement or an official relationship.

This plugin uses privately documented interfaces that may change or become
unavailable without notice. Compatibility and continued access are not
guaranteed. The plugin is not a substitute for the official Blink app or a
professionally monitored security system. Software is provided under the terms
of the applicable [license](LICENSE), including its warranty disclaimer.
