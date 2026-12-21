# Live streaming and quality

[Documentation home](README.md) · [How it works](how-it-works.md) · [Troubleshooting](troubleshooting.md)


Reviewed for 2.1.1. See the [release guide](RELEASE.md) for package
qualification and physical runtime acceptance.

Start with **Automatic (Home chooses)** for live output. Open one camera and check that the
picture moves. If startup fails, close the viewer and follow the
[Live View checks](troubleshooting.md#live-video-fails-stutters-or-stops).
See [configuration](configuration.md) for saving settings and
[diagnostics](debug_logging_spec.md) for the logging policy.

## Packaged codec requirements

Live viewing and HomeKit recording require an externally installed **FFmpeg 6.1
or later**, available through the Homebridge service's PATH or the `ffmpegPath`
setting. FFmpeg is not downloaded, installed or bundled by this plugin. Use a
build with libx264, libopus, AAC, PCMA and PCMU, MPEG-TS/MOV input, MP4/data/framecrc/
tee output, and the `pipe` and seekable `fd` protocols. Authenticated camera discovery checks executable availability, version and
capabilities once per Blink child-bridge start. Missing or unsupported FFmpeg
prints an actionable startup warning and disables live video, snapshots and
HomeKit recording before camera media requests. Arm/disarm, public motion and
settings continue to work. After installing a compatible build, update the
Homebridge service PATH or `ffmpegPath` and restart the Blink child bridge.
An unconfigured bridge skips this check. The plugin can reuse a successful
capability check while the FFmpeg executable is unchanged.

### What the included helper does

Install FFmpeg yourself. Homebridge gets the **native helper** with the plugin.
“Native” means the program is built for the host operating system and CPU.
The package includes builds for Linux and macOS on x64 and arm64, plus Windows
on x64. The plugin verifies the helper's hash before using it.

| Task | What runs on the Homebridge host |
| --- | --- |
| Protect a live stream | The helper uses libSRTP to encrypt and authenticate live audio, video, and control packets. The plugin sends them to Home. |
| Start a conversion | The same program launches external FFmpeg under process limits for live viewing or a downloaded recording. FFmpeg converts the media. |
| Find a saved clip | The plugin handles Blink push messages and Sync Module requests. The helper has no Blink session or network connection. |

A missing or modified helper can prevent video even when FFmpeg works.
Follow the [media checks](troubleshooting.md#live-video-fails-stutters-or-stops)
before changing your camera settings. The [release guide](RELEASE.md#native-artifact-preparation-and-qualification)
describes how each packaged build is tested.

FFmpeg receives validated media through private pipes or an already-open read-only
descriptor. Session URLs, credentials and SRTP keys are never its command-line
options or environment variables. The parent owns vendor TLS and HomeKit output
sockets; only the protection helper receives SRTP keys through private IPC. Child
diagnostics are bounded and never copied directly into user logs. Keys and media
still exist in process memory; this does not isolate a compromised Homebridge host.

### First live-view test

For a first live-view test, keep **Automatic (Home chooses)** and the
default Opus codec. Audio supports mono Opus at 16/24 kHz, PCMA and PCMU at 8 kHz.
Opus uses 10/20/40/60 ms packets and a 48 kHz RTP clock. AAC-ELD is removed from the offer;
a controller retaining an old selection is refused before vendor allocation.
The normal HAP configuration update advertises changed capabilities while
preserving accessory identities. Do not reset pairing to recover a refused codec.

### Upgrade configuration

Retired settings fail validation with migration guidance: `ffmpegDebug`,
`rtpSsrcMode`, `rtspTransport`, `verifyImmisTls`, `twoWayAudio`,
`videoEncoder`, `debugStreamPath`. The retired raw capture key is rejected even
when blank. `audioCodec: aac-eld` also needs migration.
The external backend uses software libx264; arbitrary hardware encoder selection
is not exposed. `ffmpegPath` is supported and preserved by migration. Use an
executable name from PATH or an absolute path; relative directory paths are rejected.

Use the [one-time upgrade procedure](native-recording-config-migration.md#upgrade-from-0100)
for stable 0.10.0 and the separate intermediate-beta mappings in the same guide.
Installation leaves Homebridge configuration untouched. For legacy settings,
preview the installed converter against an explicit complete Homebridge
configuration path, then apply after review:

```sh
node "/absolute/plugin/path/scripts/migrate-native-recording-config.cjs" "/absolute/homebridge/config.json"
node "/absolute/plugin/path/scripts/migrate-native-recording-config.cjs" "/absolute/homebridge/config.json" --apply
```

The historical secure-media script name delegates to this same converter and
also requires `--apply`; an explicit path alone is now read-only preview. One
private exact-byte backup covers all conversions. Replacement preserves config
mode, owner and group, other platforms and explicit canonical choices. Windows
uses the documented manual conversion; neither script contacts Blink or restarts
Homebridge. Preserve authentication/accessory state and existing pairing.

For saved recordings, follow the [per-camera recording setup](configuration.md#recording-setup-checklist).
Live viewing, Blink native clip availability and Apple Home recording permission
are separate controls. Saved USB clips use each camera’s existing Home accessory
after local preparation; they do not replace its live feed.

## Encoding and transport

Live streaming converts H.264/AAC or AAC-LATM in owned MPEG-TS input into negotiated
H.264 plus optional supported audio. Video preserves aspect ratio with black padding,
uses the negotiated profile/level and bitrate ceiling, and selects source frames at
no more than the output FPS. Slower sources are not duplicated.

IMMIS admits the checked public `immedia-semi.com` family or canonical public IPv4
on TLS port 443. The owned RTSPS broker admits the same family on port 332 and
requires the source-backed `blinkRTSP=true`/`1` TCP-interleaved MPEG-TS flow.
It refuses redirects, UDP transport, unapproved control/SDP authorities and other
RTSP flows. Every numeric connection candidate and reconnect receives fresh policy
checks; TLS verification retains the original server identity. The shared vendor
trust anchors apply only to these media transports. No setting bypasses TLS.
Provider endpoint completeness and physical playback remain operator acceptance;
synthetic protocol tests do not prove every live camera is supported.

Live View can use a shorter FFmpeg probe when the incoming MPEG-TS prefix
provides the required video and audio information. When the prefix is
insufficient, the standard probe still applies. If an authenticated IMMIS
session remains silent, Live View can request one replacement within its
startup deadline after retirement of the previous Blink command is confirmed.

After a startup failure, the camera can enter a 30-second cooldown. During
that period a new START waits up to two seconds within its startup deadline
before checking again. If the cooldown remains active, the plugin declines
the start without contacting Blink or launching FFmpeg. Closing the viewer
cancels the wait. Each viewer retains its own negotiated ports and keys.

Queues, input/output byte ceilings, bounded backpressure, independent STOP and
bounded cleanup remain enforced. A retiring generation keeps its ports reserved
until actual worker/socket closure. Command polling starts immediately and follows
the vendor interval independently of Continue timing.

`mediaDebug` enables bounded, redacted logs. Optional raw diagnostic file capture
has been removed; live streaming and HomeKit recording retain their normal media
paths. Remove any saved `debugStreamPath` key through the
[explicit migration](native-recording-config-migration.md#preview-and-apply-native-recording-settings)
before restart, including a blank value. Windows requires manual removal using
the guide's mapping. Installation does not migrate configuration. Neither runtime
nor migration scans, moves, deletes or changes permissions on existing captures;
their retention remains the operator's choice. See the
[logging specification](debug_logging_spec.md#streaming-diagnostics).

### Two-way talk status

Talkback remains disabled and the HomeKit microphone UI stays hidden. Removed
`twoWayAudio` settings need migration; the secure runtime does not implement uplink.

### Software encoding on smaller hosts

`softwareEncodingPreset` defaults to `veryfast` (Balanced). Optional `ultrafast`
(Low CPU) selects x264 ultrafast and Opus compression level 3. x264 enables
CABAC for negotiated Main and High profiles and the 8×8 transform for High.
Reduced compression work can reduce quality at the same bitrate. Compare actual
Home playback on the same host and settings after operator installation.
Automatic H.264 passthrough is not enabled. Resource and latency acceptance require matched measurements;
passing codec tests alone does not prove real-time performance.

Recording preparation selects its own x264 preset. It uses ultrafast for
Baseline and superfast for Main or High. The Live View software preset applies
only to Live View. The recording encoder uses corrected Blink picture timing
to preserve cadence, and the plugin paces fragments within Home's negotiated
budget.

Recording preparation can accept H.264 decoder diagnostics when FFmpeg exits
successfully and the prepared recording passes the existing media validation.
Unknown diagnostics, exceeded metadata error limits, and invalid or incomplete
output still cause preparation to fail. Live View drains FFmpeg diagnostics
throughout the session and stops parsing source details after measuring cadence.

When Live View and recording retrieval are waiting for Blink commands, Live View
goes ahead of queued recording lookups and downloads. An active clip preparation
command can finish. A media download can yield to Live View and restart from
the beginning using the same prepared clip. The plugin keeps the live session's reservation
current while the viewer is open. Recording retrieval then resumes subject to
its queue and retry limits.

### Input and output quality

Save settings through the [configuration workflow](configuration.md#via-homebridge-ui),
then check the output-profile and negotiated-format receipt after applying them.
Publication never changes a running host's settings.

`outputQuality` applies to every camera's HomeKit video output. Default `auto`
lets Home choose from 14 modes, including 720p and 1080p at both 15 and 30 fps.
To fit the list in the first 255 bytes Apple devices read, 480×360 is
advertised at 30 fps only. Cached 15 fps requests for that size still work.
Optional presets include `720p15`
(1280×720 with a 15-fps encoding ceiling), `360p15` (640×360 with a 15-fps
ceiling), and `1080p30` (1920×1080/30).
No preset advertises the Apple Watch 320×240/15 mode.
The low-frame-rate profiles also accept a 30-fps selection at their advertised
dimensions, while encoding at no more than 15 fps. This follows the maintained
[Homebridge camera-ffmpeg frame-rate limiting approach](https://github.com/homebridge-plugins/homebridge-camera-ffmpeg/blob/latest/src/streamingDelegate.ts).
Dimensions remain exactly selected; unsupported dimensions still fail before
vendor media work. Output receipts distinguish requested and effective FPS.
Lower resolution/frame rate reduces encoding work, but improved playback is
not established until measured on the installed release. 1080p/30 increases work.
For live viewing, `videoBitrate` caps the video rate requested by Home. Opus
uses Home's selected bitrate, packet duration, and sample rate. If Home supplies
no bitrate, `audioBitrate` supplies the Opus fallback (32 kbps by default, with
a range of 8–128 kbps). PCMA and PCMU use 8 kHz mono at a fixed 64 kbps.
HomeKit Secure Video uses Home's independent recording audio and video selections.

Input quality is **per camera only**, under `deviceSettingOverrides`:

```json
{
  "outputQuality": "720p15",
  "deviceSettingOverrides": [
    { "deviceIdentifier": "CAMERA_SERIAL", "inputQuality": "auto" }
  ]
}
```

`inputQuality: auto` preserves the camera's current Blink quality; it sends no
settings write. On first live startup, the plugin remembers the first parseable
vendor quality and actual input video dimensions/frame rate in Homebridge's
accessory cache. These observations are separate from configured policy and
model maximum capability. Missing metadata does not invent an input resolution
or prevent automatic streaming. Compressed input is demuxed at its real format.

Explicit `saver`, `standard` or `best` selects Blink's persistent camera setting
before liveview, with supported/restricted values checked and confirmed readback.
**This also changes recording quality in the Blink app.** Existing settings are
not restored when returning to `auto`; restore the desired quality explicitly in
the plugin or Blink app. Failed/unconfirmed changes prevent that stream start;
ambiguous writes are not replayed. Save settings and restart through Homebridge's
normal operator workflow; publication does not change the live host.

2K is model-dependent. [Mini 2K+](https://support.blinkforhome.com/en_US/faq-mini-2k/mini-2k-faq)
Best is 2560×1440/24; the [newer doorbells](https://support.blinkforhome.com/en_US/wired-doorbell-2k-plus-faq/blink-wired-doorbell-2k-faq)
use square video. The pipeline accepts actual 2560×1440 and 1920×1920 input and
converts to negotiated output while preserving aspect ratio with padding.
No universal 2K override or unsupported resolution request is sent. Camera model,
firmware and subscription may restrict upstream quality. Synthetic 2K conversion
and mocked config contracts do not establish physical 2K-camera acceptance.
