![Blink for Homebridge — Outdoor 4, Video Doorbell and Mini cameras](../../../docs/assets/header-editorial-brand-wordmarks.png)

# Set up Blink cameras in Apple Home

[Documentation home](../../../docs/README.md) · [How it works](../../../docs/how-it-works.md) · [Troubleshooting](../../../docs/troubleshooting.md)

Connect Blink to Apple Home, verify live viewing, and test a native recording
in the camera's saved timeline.

**Last reviewed** 14 December 2026

This guide covers `2.1.0-rc.0`. Homebridge installs stable `2.0.1` by
default. To test the candidate, select `2.1.0-rc.0` in Homebridge when
available. If you are upgrading from `2.0.1`, keep your pairings and review the
[upgrade notes](../../../docs/native-recording-config-migration.md#upgrade-to-clip-lookback).
See the [changelog](../../../CHANGELOG.md) for version-specific changes.
The screenshots use synthetic camera data.

HomeKit recording is off by default. It offers completed native Blink USB
clips to Apple Home after download and preparation. Open and play the saved
event in Home to confirm recording. A fresh, authenticated Blink doorbell press
sends a single-press event to Apple Home even when public motion or recording
is disabled. Two-way talk remains unavailable.

## 1. Check your installation

Have these ready before you start.

- **Homebridge 1.11.1 or later**, with access to its web UI.
- **Node.js 20.3 or later within 20.x, or Node.js 22, 24 or 26**, including the
  runtime used by the Blink child bridge.
- A Blink account and desktop browser for hosted sign-in.
- For live video/audio and recording, separately installed **FFmpeg 6.1 or later**
  with the [required capabilities](../../../docs/streaming.md#packaged-codec-requirements),
  and a supported host for the protection and launch helper included with the
  plugin package.
- For recording, working native Blink **Local Storage** clips, a compatible Home
  hub and an eligible iCloud+ plan for your camera count.

In Homebridge UI, open **Plugins**, search for
`@sealad886/homebridge-blink-cameras-new-api`, and install your intended version.
Restart Homebridge and open settings. See [installation](../../../README.md#installation)
for command-line and prerelease selection.

**Upgrading?** Read the [one-time migration guide](../../../docs/native-recording-config-migration.md)
first if you are moving from 0.10.0 or an intermediate beta with legacy settings.
It covers previewing the converter, applying the changes, handling backups,
and converting settings manually on Windows.

Install FFmpeg on the Homebridge host before testing video. By default the
plugin finds `ffmpeg` through the Homebridge service's PATH. If necessary, set
**Advanced & troubleshooting → Media tools and tuning → FFmpeg executable**
to its absolute path. A desktop terminal may use a different PATH.

## 2. Connect your Blink account

Keep the Homebridge settings tab open while you sign in.

1. Choose **Sign in securely with Blink**. If the new tab is blocked, use
   **Open Blink Sign-In**.
2. Enter credentials and complete hosted MFA only on Blink's page.
3. At the desktop **Unsupported Browser** page, copy the entire address from the
   browser's address bar. It begins with
   `https://applinks.blink.com/signin/callback`.
4. Return to Homebridge and choose **Paste Blink Result and Finish**. If clipboard
   access is denied, reveal the manual field, paste the complete address, and
   choose **Finish with Pasted Address**.
5. Complete any separately labeled **client verification** or **account
   verification** requested after tokens exist. This code is distinct from hosted
   MFA.
6. Wait for stored-token connection verification before continuing.

Never put passwords or verification codes in plugin configuration. Treat the
callback address as sensitive. Clear the clipboard if automatic cleanup is denied.
A mobile device may open the Blink app instead of leaving a copyable callback.
Use the [authentication guide](../../../docs/authentication.md) for recovery and
its validation boundaries.

## 3. Choose the cameras you want in Home

| Section | Your task |
| --- | --- |
| **Overview & connection** | Inspect stored-session status and test the connection. |
| **Cameras in Home** | Include cameras, choose names, and configure motion, temperature, and camera overrides. |
| **HomeKit recording** | Select recording cameras and review prerequisites, timing, and storage limits. |
| **Live viewing & sound** | Allow live viewing and audio, and choose picture quality. |
| **Advanced & troubleshooting** | Adjust status polling, previews, and diagnostics, and manage the account. |

Start in **Cameras in Home** and choose from discovered devices. A per-camera
name override gives controls a consistent prefix. To rename the camera and its
related controls together, set the name in the plugin.

Click Homebridge's **Save**, then restart the Blink child bridge. Navigation keeps
drafts until you save or discard them. Do this before account-maintenance actions.

Add an unpaired child bridge through Homebridge's normal pairing flow. Keep
existing pairings so recordings appear under the camera you already use.

![Cameras in Home with the example Front door camera expanded to show selection and naming controls](images/cameras-in-home.png)

## 4. Verify live video, audio, and snapshots

Open **Live viewing & sound**. Live viewing and camera audio are enabled by
default. Keep **Automatic (Home chooses)** for your first check. Save and
restart after changes.

![Live viewing and sound settings with synthetic viewing, quality and audio choices](images/live-viewing-sound.png)

*For recording sound, also turn on **Record Audio** in Home.*

Check changing video and current sound in Home, then close and reopen the camera.
A cached picture or “Live” label does not prove sustained playback.

Snapshots normally use a 60-second cache. Persistent caching keeps the last
image until a refresh request. The **Refresh Snapshot** switch returns to Off
after each attempt. For native-recording cameras, automatic requests read the
existing thumbnail without requesting capture. The explicit refresh switch can
still request a new capture. Busy-camera fallback may return an existing image.

If video stutters, change one setting at a time. Lower live output profiles can
reduce encoding work. Home negotiates recording format separately. Explicit
per-camera input quality changes Blink's persistent camera quality too. Returning
to `auto` leaves the last quality set in Blink. See
[quality settings](../../../docs/streaming.md#input-and-output-quality).

## 5. Enable native clip recording

First confirm that a fresh motion clip plays in the Blink app's **Local Storage**
list for the camera's Sync Module. Daily Cloud Clip Backup, a connected drive, or
a cloud clip alone does not establish that source. Without a completed native
clip, the plugin has no recording to offer.

In **HomeKit recording**, select one camera, Save, and restart the child bridge.

![HomeKit recording with the setup checklist and camera selection checkboxes](images/recording-setup.png)

On a Blink motion alert, the plugin schedules a lookup for completed clips from
that camera. The first lookup is eligible 60 seconds after the alert by default.
Catalog spacing, queueing, and retries can add time. Allow more time for the
clip to download, prepare, and appear in Home.

Each scan can collect several eligible unseen clips during the current Home
recording permission period, including clips captured before the alert.
**Clip lookback (seconds)** defaults to the maximum job age, normally 900
seconds. Early and normal Blink alerts can both schedule a scan. The plugin
uses your current Blink notification preference. See the
[clip matching and scheduling reference](../../../docs/configuration.md#clip-matching-and-scheduling)
for the timing controls and retry limits.

## 6. Test one fresh recording

Follow the [recording checklist](../../../docs/configuration.md#recording-setup-checklist)
for the camera you selected. In Apple Home, set **Stream & Allow Recording** for
the Home or Away modes you want to test. Start with **Any Motion** and check the
active home hub, iCloud+ allowance, and audio setting before triggering motion.

Play the finished event in Blink **Local Storage** first. After download and
preparation, open the saved event under the same camera in Home. Play past the
thumbnail and check the beginning, middle, and end. Test again after enabling any
specific motion filters or Activity Zones.

## 7. Review and keep important footage

Look around delivery time as well as Blink capture time. Playback length comes
from the completed Blink clip.

Export important saved clips through Home. The plugin removes its temporary copy
after delivery or final failure. The original remains on Blink storage.
See [recoverable media and temporary storage](../../../docs/configuration.md#recoverable-media-and-temporary-storage)
for how the plugin handles preparation failures and replacement silence.

Verify saved playback and retention on your own cameras after setup or upgrade.

## If a step does not work

| What you see | Next check |
| --- | --- |
| Sign-in or verification stalls | Follow [account recovery](../../../docs/authentication.md) and distinguish hosted MFA from post-token verification. |
| Settings appear unapplied | Save, restart the Blink child bridge, then reopen settings. |
| No native clip in Blink | Resolve Blink capture and Local Storage first. |
| Motion arrives but Home has no recording | Check per-camera Home/Away permission, Any Motion, clip matching and preparation using [recording troubleshooting](../../../docs/troubleshooting.md#motion-arrives-but-no-home-recording-appears). |
| A Home offer has no playable saved event | Check near delivery time in the camera timeline and try to play the event. Keep sanitized timestamps for troubleshooting. |
| Live video fails or stutters | Close Home viewers, check the camera in Blink, then follow [streaming troubleshooting](../../../docs/troubleshooting.md#live-video-fails-stutters-or-stops). |

Use [bounded diagnostics](../../../docs/debug_logging_spec.md) for a report. Keep
tokens, callback addresses, private identifiers and footage out of public issues.
See [release acceptance](../../../docs/RELEASE.md) and the
[authentication boundaries](../../../docs/authentication.md#validation-boundary).
