![Blink for Homebridge — Outdoor 4, Video Doorbell and Mini cameras](https://raw.githubusercontent.com/sealad886/homebridge-blink-cameras-new-api/main/docs/assets/header-editorial-brand-wordmarks.png)

# Homebridge Blink Cameras

Watch live video, arm Blink systems, and receive motion alerts in Apple Home.
With a compatible Sync Module, you can also send saved Blink clips to HomeKit
Secure Video. Recording is optional and off by default.

![](https://raw.githubusercontent.com/sealad886/homebridge-blink-cameras-new-api/main/src/homebridge-ui/public/plugin-icon.png) `@sealad886/homebridge-blink-cameras-new-api` · Unofficial community plugin

[![npm](https://img.shields.io/npm/v/%40sealad886%2Fhomebridge-blink-cameras-new-api.svg)](https://www.npmjs.com/package/@sealad886/homebridge-blink-cameras-new-api)
[![License](https://img.shields.io/github/license/sealad886/homebridge-blink-cameras-new-api.svg)](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/LICENSE)
[![Test](https://github.com/sealad886/homebridge-blink-cameras-new-api/actions/workflows/test.yml/badge.svg)](https://github.com/sealad886/homebridge-blink-cameras-new-api/actions/workflows/test.yml)
[![codecov](https://codecov.io/gh/sealad886/homebridge-blink-cameras-new-api/branch/main/graph/badge.svg)](https://codecov.io/gh/sealad886/homebridge-blink-cameras-new-api)

**[Illustrated setup](https://sealad886.github.io/homebridge-blink-cameras-new-api/)**
· [How it works](https://sealad886.github.io/homebridge-blink-cameras-new-api/how-it-works/)
· [Configuration](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/)
· [Troubleshooting](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/)
· [Offline guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/offline.html)

**Already using Blink in Home?** [Update to 2.1.1](#updating-to-211) and keep your
existing pairings. For a new installation, start below.

## Installation

1. Check that your cameras work in the Blink app. You’ll need a Blink account,
   Homebridge 1.11.1 or later, and Node.js 20.3+ within 20.x, 22.x, 24.x, or 26.x.
2. For video, snapshots, or recording, install [FFmpeg 6.1 or later](https://ffmpeg.org/download.html)
   on the Homebridge host. Choose a build with libx264, libopus, and AAC.
   The plugin includes a media helper for Linux and macOS (x64 or arm64) and
   Windows (x64). See [full media requirements](https://sealad886.github.io/homebridge-blink-cameras-new-api/streaming/#packaged-codec-requirements).
3. In **Homebridge → Plugins**, search for
   `@sealad886/homebridge-blink-cameras-new-api` and click **Install**.
   Restart Homebridge if prompted, then open the plugin’s **Settings** on a computer.

## Sign-in and account verification

1. Choose **Sign in securely with Blink**. Keep Homebridge open and complete
   sign-in and any two-factor authentication in the Blink tab.
2. **“Unsupported Browser” is expected.** Copy the entire address from that
   page, starting with `https://applinks.blink.com/signin/callback`.
3. Return to Homebridge and choose **Paste Blink Result and Finish**. If the
   browser blocks clipboard access, paste the address in the manual field and
   choose **Finish with Pasted Address**. Keep that address private.
4. Complete any separate account verification Homebridge requests. Under
   **Cameras in Home**, select the systems and cameras you want. Click **Save**
   and restart the Blink child bridge or Homebridge if running on the main bridge.
5. If the bridge is new to Apple Home, choose **Add Accessory** in Home and scan
   the pairing QR code for the bridge running Blink. Open a camera tile and
   check that the live picture moves.

[Sign-in help](https://sealad886.github.io/homebridge-blink-cameras-new-api/authentication/)
· [Camera controls and settings](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/)

## Updating to 2.1.1

From 2.1.0, back up Homebridge, update the plugin under **Plugins**, and restart
the bridge running Blink. Keep your camera settings and pairings. Open a camera
in Home to test Live View. If recording is enabled, test a new motion event too.

- Live View takes priority over clip retrieval. A download may pause and restart.
- If you set **Initial Clip Discovery Delay (seconds)** to `0`, the plugin now
  waits 60 seconds or half the maximum recording job age, whichever is shorter.
  This gives Blink time to finish saving the clip.
- Live View now advertises both 720p and 1080p at 15 fps within HomeKit’s
  readable list. You can leave output quality on **Automatic (Home chooses)**.

For older versions, especially **0.10.0** or legacy recording configurations,
read the [migration guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/migration/)
before updating. See the [changelog](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/CHANGELOG.md)
for release details.

## HomeKit Secure Video

**Optional and off by default.** You can watch live video without enabling
recording. To save clips in Home, you need a compatible home hub, an eligible
iCloud+ plan, and a Sync Module that saves clips to Blink **Local Storage**.

1. In Blink, arm the system, enable motion detection, and play a new motion
   clip from **Local Storage**. Daily cloud backups on USB won’t work for this.
2. In plugin settings, enable **HomeKit recording** for that camera, click
   **Save**, and restart the bridge running Blink.
3. In Apple Home, open the camera’s **Settings → Recording Options**. Select
   **Stream & Allow Recording** separately for **When Home** and **When Away**
   wherever you want recording. For the first test, choose **Any Motion**.
4. Trigger fresh motion. Allow time for Blink to save the clip and Homebridge
   to download and prepare it. Play the saved event in the camera’s Home timeline.

A motion alert can bring in several recent unseen clips, including manual saves.
The home hub decides which clips to keep. Home may show the delivery time
instead of the capture time. Save important clips separately.

[Recording setup and audio permissions](https://sealad886.github.io/homebridge-blink-cameras-new-api/configuration/#recording-setup-checklist)
· [How clip delivery works](https://sealad886.github.io/homebridge-blink-cameras-new-api/how-it-works/)

## Troubleshooting

- **Home can’t find the bridge.** [Check network discovery](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/#apple-home-cannot-find-the-blink-bridge)
  before removing any pairings.
- **Controls work but video is unavailable.** Check the startup log. If
  Homebridge can’t find FFmpeg, set **FFmpeg executable** to its full path
  (for example, `/usr/bin/ffmpeg`) and restart the bridge.
  [Check live video and audio](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/#live-video-fails-stutters-or-stops).
  You can listen to the camera. Two-way talk is unavailable.
- **Motion arrives but no recording appears.** Check the source clip in Blink,
  then [review Home recording permissions](https://sealad886.github.io/homebridge-blink-cameras-new-api/troubleshooting/#motion-arrives-but-no-home-recording-appears).

Before sharing [diagnostics](https://sealad886.github.io/homebridge-blink-cameras-new-api/diagnostics/),
remove credentials, callback addresses, and private media.

## Project information

This community plugin uses private Blink interfaces that may change without
notice. Live sign-in has been tested with an EU account. Other regions have
only been tested with simulated responses.

[Contributing](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/CONTRIBUTING.md)
· [API contract](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/api-contract/README.md)
· [Documentation map](https://sealad886.github.io/homebridge-blink-cameras-new-api/documentation-map/)

## License

The JavaScript plugin uses the [MIT license](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/LICENSE). Native helper development
sources are GPL-3.0-or-later. See [native/COPYING](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/native/COPYING) and the pinned
dependency notices under [native/dependencies](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/native/dependencies/README.md).
Release packages include verified protection helpers and their corresponding
source under the native license and dependency notices. FFmpeg, x264 and Opus
libraries and source archives are not distributed in this package; the operator
provides the external FFmpeg installation.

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
of the applicable [license](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/LICENSE), including its warranty disclaimer.
