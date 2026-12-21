![Blink for Homebridge — Outdoor 4, Video Doorbell and Mini cameras](../../../docs/assets/header-editorial-brand-wordmarks.png)

# How to set up Blink cameras in Apple Home

Connect Blink cameras to Apple Home with Homebridge Blink Cameras 2.1.1. Start with live viewing, then decide whether to send completed Blink clips to HomeKit Secure Video.

## Before you start

- [ ] Confirm that the cameras work in the Blink app. Use a desktop browser for sign-in.
- [ ] Check that Homebridge runs version 1.11.1 or later with Node.js 20.3 or later in the 20.x series, 22.x, 24.x, or 26.x.
- [ ] For video, snapshots, or recording, install FFmpeg 6.1 or later with libx264, libopus, and AAC on the Homebridge host. Check the [media requirements](../../../docs/streaming.md#packaged-codec-requirements) for your platform.

## 1. Install or update the plugin

In Homebridge, search Plugins for `@sealad886/homebridge-blink-cameras-new-api` and install it. Restart Homebridge if prompted and open the plugin settings. If you already use 2.1.0, back up Homebridge, update the plugin, restart the bridge running Blink, and keep your pairings.

For legacy settings, read the [migration guide](../../../docs/native-recording-config-migration.md) before updating.

## 2. Connect your Blink account

Keep Homebridge open and choose **Sign in securely with Blink**. Complete sign-in and two-factor authentication in the Blink tab. When Unsupported Browser appears, copy the entire address beginning with https://applinks.blink.com/signin/callback and keep it private.

## 3. Finish verification in Homebridge

Choose **Paste Blink Result and Finish**. If the browser blocks clipboard access, paste the full address in the manual field and choose **Finish with Pasted Address**. Complete any separate [account or client verification](../../../docs/authentication.md) that Homebridge requests.

## 4. Choose the cameras you want in Home

In **Cameras in Home**, select **Show this Blink system in Home** for each system you want. Expand a camera and check **Show this camera in Home**. Use **Custom Name** to give the camera and its controls a common name, as shown for the example Front door camera.

![Choose the cameras you want in Home](images/cameras-in-home.png)

## 5. Save and pair the bridge

Save your changes in Homebridge and restart the Blink child bridge, or restart Homebridge if Blink runs on the main bridge. For a new bridge, choose Add Accessory in Apple Home and scan the pairing code for the bridge running Blink. Keep an existing pairing when you update.

## 6. Verify live video, audio, and snapshots

Under **Live viewing & sound**, leave live video and camera audio enabled and start with **Automatic (Home chooses)**. Save and restart after changes. Open the camera in Home, check that the picture moves and sound plays, then close and reopen it.

![Verify live video, audio, and snapshots](images/live-viewing-sound.png)

## What to expect in Home

> **Tip:** Home can request 720p or 1080p at 15 fps. Try a lower live output setting if playback stutters. An explicit camera input setting also changes the quality stored by Blink. See [picture quality](../../../docs/streaming.md#input-and-output-quality).
>
> **Tip:** Snapshots can show a cached image. Use Refresh Snapshot to request a new capture. A busy camera may still return the previous image.
>
> **Tip:** A fresh authenticated doorbell press sends a single press to Home even if motion reporting or recording is disabled. You can listen to the camera, but two-way talk is unavailable.

## 7. Enable optional clip recording

Recording starts off and requires a compatible home hub and an eligible iCloud+ plan. Arm the Blink system, enable motion detection, and play a fresh clip from the Sync Module’s Local Storage in Blink. Daily cloud backups on USB cannot supply these clips.

Under **HomeKit recording**, select one camera, save your changes, and restart the bridge running Blink. The screenshot shows example cameras. Home receives completed clips after download and preparation, so there is no continuous recording.

![Enable optional clip recording](images/recording-setup.png)

## 8. Test one fresh recording

In the camera’s Recording Options in Apple Home, choose Stream & Allow Recording separately for When Home and When Away wherever you want recording. Start with Any Motion and enable Record Audio if needed. Follow the [recording checklist](../../../docs/configuration.md#recording-setup-checklist) and trigger new motion.

## 9. Confirm saved playback

Play the new clip in Blink, then look in the same camera’s Home timeline near both capture and delivery time. Play the saved event through to the end because a delivery acknowledgment alone cannot confirm retention. Export important recordings separately.

## If a step does not work

> **Tip:** If Blink Connection shows an open contact with a fault, restore network access and try Retry Blink Connection once. Sign in again only if prompted.
>
> **Tip:** If controls work but video fails, check the Homebridge startup log and set FFmpeg executable to its full path if necessary. Restart the bridge and try again.
>
> **Tip:** If motion arrives without a recording, confirm the source clip and the current Home recording permission. Close Live View during testing because it can interrupt and restart a download.
>
> **Tip:** A motion alert can retrieve several recent unseen clips, including manual saves. In 2.1.1 a zero initial delay means a wait of 60 seconds or half the maximum job age, whichever is shorter. See [clip timing](../../../docs/configuration.md#clip-matching-and-scheduling).
>
> **Tip:** Use the [troubleshooting guide](../../../docs/troubleshooting.md) for persistent issues. Remove credentials, callback addresses, identifiers, and footage before sharing diagnostics.
