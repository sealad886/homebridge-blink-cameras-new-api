# Screenshot provenance and reproduction

These images use the production settings UI with synthetic cameras. Verify
recording and playback separately on your own Home setup.

SupportPages captured these 2960 × 1862 PNGs on December 21, 2026 for the
2.1.1 setup guide using the [local settings preview](../../../scripts/preview-plugin-ui.mjs).
The examples use simulated discovery data and do not demonstrate a live Blink connection.

| Image | Actual UI section | Illustrated controls |
| --- | --- | --- |
| [Camera selection](images/cameras-in-home.png) | Cameras in Home | Camera inclusion, naming, motion, and recording controls |
| [Live video and audio](images/live-viewing-sound.png) | Live viewing & sound | Viewing, picture quality and listening audio |
| [Recording setup](images/recording-setup.png) | HomeKit recording | Camera selection, prerequisites, and the collapsed clip timing and storage section |

## Reproduce

From a checkout of 2.1.1, use its supported Node.js runtime:

```sh
npm ci --ignore-scripts
npm run build
node scripts/preview-plugin-ui.mjs --check
node scripts/preview-plugin-ui.mjs 8891
```

Open the local preview in a desktop browser and capture the three sections
listed above. Save the images under their existing names in the images folder.
Stop the local preview when finished.

## Historical capture

The [recording activity screenshot](images/recording-activity.png) was captured
on November 16, 2026 with the synthetic `backlog` preset. It shows clip
preparation and queue pressure in the earlier HomeKit recording screen. The
current walkthrough uses the three captures listed above.
