# Troubleshooting

[Documentation home](README.md) · [How it works](how-it-works.md) · [Troubleshooting](troubleshooting.md)


Reviewed for 2.1.1.

Start with the checks below. For safe collection/redaction use the
[diagnostic specification](debug_logging_spec.md) and the
[trusted evidence reporter](../scripts/pi-evidence/README.md). Never attach token
files, raw provider bodies, callback addresses or media to an issue.

## Apple Home cannot find the Blink bridge

1. Check the configured **mDNS Advertiser** in Homebridge Settings. Restart
   Homebridge and read the startup logs for the bridge hosting Blink. An
   unavailable Avahi or systemd-resolved backend can trigger a fallback to Ciao,
   even while Settings still shows the selected backend. With HAP-NodeJS 2.4.0,
   `HAP-NodeJS:Advertiser` debug output identifies the attempted backend. Check
   for startup errors and verify discovery in step 3.
   [HAP-NodeJS 2.4.0 advertiser source](https://github.com/homebridge/HAP-NodeJS/blob/v2.4.0/src/lib/Advertiser.ts).
2. On Linux, check the selected daemon and D-Bus, then check the daemon's
   registration logs for the current bridge instance. For `resolved`, run
   `resolvectl mdns` to check multicast DNS and check the Homebridge service
   user's registration permissions. See
   [Homebridge’s mDNS Options guide](https://github.com/homebridge/homebridge/wiki/mDNS-Options).
3. Browse for the correct bridge's `_hap._tcp` service from a device on the Apple
   Home network, for example with `dns-sd -B _hap._tcp local.` on macOS. If the
   instance is absent, check interface selection and whether the network passes
   multicast DNS between the device and Homebridge. A browse result confirms
   discovery. Confirm the backend through logs or daemon registration, and check
   live view and recording playback separately in Apple Home.

## Blink connection failure in HomeKit

If startup authentication or device discovery fails, cached Blink accessories
remain in HomeKit so rooms, names, and automations are preserved, but their
services report a fault instead of appearing healthy.

During ordinary status polling, the **Blink Connection** contact sensor reports
an outage after three consecutive failures. Startup or a manual retry can
report a fault sooner. An open contact with a fault means Blink is unavailable. A
separate **Retry Blink Connection** switch triggers recovery using stored sign-in
state. Repeated requests join the same recovery attempt. Both accessories retain
their identities after recovery; no re-pairing is needed.

**If the router or Wi-Fi was offline**, first check the Homebridge host's
connection. The plugin retries discovery after a startup network failure.
During normal operation, a single `Blink polling degraded` warning marks the
first failed status check. A successful check clears the count. Only a
confirmed outage produces a recovery message. See [polling diagnostics](debug_logging_spec.md#status-polling-and-recovery)
for the category and what it can tell you.

**If motion stops**, check the push receiver separately. A successful status
poll does not test push delivery. Look for `push-ready` and a fresh motion
event. If the receiver stays faulted, try **Retry Blink Connection** once.
Sign in again only when the plugin requests it.

To receive Apple's supported connection alerts, open Home Settings, choose the
sensor accessory type, select **Blink Connection**, and enable Activity
Notifications on each Apple device. Remote alerts require a home hub. Apple Home
controls notification presentation: this plugin cannot add a custom Retry/Cancel
dialog. Dismiss an alert to leave automatic recovery running; use the Retry
switch to request an immediate check. Physical notification delivery must be
verified on your devices; a Homebridge log entry is not proof of delivery.
See [Apple's notification instructions](https://support.apple.com/en-ie/105042).

HomeKit writes and fresh snapshot responses have a 12-second response limit.
Started Blink commands may finish later; a timeout does not replay a mutation.
Queued mutations that expire before starting are not sent. Thumbnail captures
share durable ownership with mutations and storage work until command completion,
while reads and image downloads remain independent. Ordinary controls can
reconcile an explicit conflict against confirmed state within their bounds.
Native-storage refusals defer locally; an unknown accepted outcome remains owned
and does not authorize a replacement preparation.
When Blink has already confirmed command completion, a failed media transfer is
settled locally so later controls and recording jobs can proceed.
Startup and explicit connection retry reconcile known ordinary and native
command IDs within their existing bounds. Ordinary polling adds no ownership
probes, and unknown IDs remain fenced.

If Blink acknowledged closing an owned Live View but its status check was
interrupted, startup or an explicit connection retry checks that known command's
status within the existing bound. Recovery does not resend the close request.
Unknown command IDs and unacknowledged closes retain their ownership fences.
An explicit **Retry Blink Connection** also reopens a faulted motion receiver
using its saved identity and acknowledgments. Ordinary polling keeps its current
subscription.

Startup also retires verified downloaded clips and private generated media
remnants left by interrupted downloads before accounting for cache capacity.
It preserves remote operation receipts, unexpected files and `.DS_Store`.
Do not clear the private state directory to recover from a pending operation.

Persistent snapshots remain manual-refresh images. Their download/cache age and
last observed successful capture age are separate diagnostics. A busy capture
may return an existing thumbnail and is explicitly labelled as a fallback.
Automatic status recovery retries one transient homescreen GET failure within a
25-second budget, without automatically signing in again for network outages.
Confirmed outages log a bounded, unauthenticated DNS/connection diagnostic;
credentials, response bodies, and resolved IP addresses are excluded.

## Motion arrives but no Home recording appears

First complete the [recording setup checklist](configuration.md#recording-setup-checklist)
for the affected camera. In Home, open the camera's **Recording Options** and
check that the active **When Home** or **When Away** mode is set to **Stream &
Allow Recording**. If the camera recorded before you set a specific motion filter
or Activity Zone, switch to **Any Motion** and test a fresh event. Check
**Status and Notifications** separately if saved clips play but alerts are missing.

Use one fresh event and keep Live View closed during the test. Compare the
same camera and time at each step. Keep camera names, clip IDs, and footage
private when sharing results.

| Last thing you can verify | What to check next |
| --- | --- |
| Motion alert, no playable Blink clip | Check arming, camera motion detection, and the storage source in Blink. For USB, play a fresh native **Local Storage** clip on the associated Sync Module. Daily cloud backups are outside the USB recording route. |
| Clip plays in Blink | Find the motion event and `catalog-requested` or a reused catalog in the plugin log. Check the camera, timestamps, and permissions below. |
| `downloaded` | The source reached Homebridge. Check preparation and FFmpeg diagnostics. |
| `offered` | The plugin published the local clip. A hub request can start transport. If the offer expires or closes, the plugin advances the queue. |
| Final fragment logged or stream closed | Check the camera's timeline around both Blink capture time and Home delivery time. If a saved event appears, open it and let playback advance. If none appears, check the logs and recording options below. |

If no saved event appears, look for `home-*` entries for that clip in the
Homebridge log. Inspect the `reason=` value when present. For example,
`hap-close-cancelled` reports a cancelled stream, and `ack-wait-expired` means
the plugin stopped waiting for the hub's acknowledgment. These transport
outcomes leave retention unknown. Follow the
[recording lifecycle diagnostics](debug_logging_spec.md#push-and-homekit-secure-video-lifecycle),
check **Recording Options** for the active Home or Away mode, then test a
fresh motion event with **Any Motion**.

A scan with only pre-alert videos or no eligible videos
can schedule one follow-up within the configured limits. Keep the normal
catalog interval while investigating. The experimental cloud route requires
eligible `cloud_motion` notifications and scoped video metadata. If a cloud
listing lacks the required device, timestamp, or media path, the plugin skips
that row. It stays on the original route.

- `catalog-cloud-unavailable` means cloud discovery failed. `catalog-incomplete`
  means a listing contained malformed records or stopped before confirming the end of its results.

- Upgrading or rolling back across the change to H.264 Level 4.0 can clear a
  saved format selection while leaving recording enabled. The plugin waits
  for the home hub to select a compatible format before collecting clips.
  Pairing and Blink camera settings stay intact.

- `motion-suppressed-home-policy-inactive` means the camera's effective Home
  recording policy is unavailable or inactive. Check its Home recording mode,
  camera availability and connected home hub; the message alone does not identify
  which setting or readiness condition blocked it.
- When `catalog-no-eligible-clip` accompanies
  `acquisition-missing`, the catalog yielded no eligible row.
  `catalog-rows=0` means the response
  was empty. Otherwise, each row contributes to its first exclusion count for
  network, camera name, metadata, scan window, or prior consumption. This message
  uses the same temporary flow label as the surrounding events and omits the
  camera label and catalog values. An empty response alone cannot establish
  whether Blink recorded the event.
- Compare the clip capture time with the start of discovery and the current
  Home recording permission period. **Clip lookback (seconds)** measures back
  from scan start and inherits **Maximum Recording Job Age** when blank,
  normally 900 seconds. A short lookback may miss clips when notifications
  or listings arrive late. A longer window can collect more saved videos
  from the same camera. [Clip matching and scheduling](configuration.md#clip-matching-and-scheduling)
- A Home recording request can be rejected while no prepared clip exists. Check
  acquisition and preparation first; that rejection alone does not establish an
  encoder or Home transport failure.

The clip appears under its original camera, not a replay camera. Wait for Blink
to finish recording, then for download and local preparation. The default ordinary
lookup starts after 60 seconds; catalog cooldown and queue contention can add
delay. Home may place the entry at delivery time. `motionTimeout` only controls
the public motion indication; it does not set the saved clip length.

An H.264 decoder warning alone does not mean the clip failed. Check whether
the plugin prepared and offered the recording, then play it in Home.

Preparation first repairs recoverable timing. A classified media fault receives
one salvage pass within the original overall deadline. Normal logs identify
`recovery=audio-clock`, `audio-silence` or `fragments` when those actions
were actually used. Silence is a warning that the real video survived with degraded
audio. A terminal `recovery=exhausted` means the salvage attempt also failed; it is
not a reason to keep a failed recording permanently on the Pi. No backup/archive
mode or indefinite retry queue exists.

Preparation failures use fixed phase and error codes. `deadline=exceeded` with
`phase=admission` means the job ran out of time waiting for a local conversion
slot. The other phases identify FFmpeg setup, input inspection, conversion
output, result validation, or private file cleanup and handoff. Preserve the
phase, error code if present, plugin version and event time when reporting a
failure. Acquisition expiry alone leaves the cause open.

Successful download, preparation or a Home transport acknowledgment still needs
confirmation by playing the saved clip in Home. Apple's hub decides whether to
retain it under your recording policy. See [Apple's recording controls](https://support.apple.com/guide/home/hmeb54708fc8/mac).

## Live video fails, stutters or stops

If Home shows **No Response**, close the viewer and wait 30 seconds before
trying once more. After a failed start, the plugin can temporarily decline
new requests to give the camera time to recover. Repeatedly opening the tile
during that interval can generate more requests without reaching Blink.

`first-media-timeout` means the connection opened but video never arrived in
time. Live View can try one replacement connection if Blink confirms that the
previous command ended. If the problem persists, check the camera in Blink
with the Home viewer closed.

`Stream preparation rejected` identifies the first
blocking check. During startup or playback, `Private media transport failed` includes
a reason that helps distinguish a Blink command rejection, a TLS candidate
failure, a remote close, and a local media interruption. Compare its timestamp
with the authentication, first-media, and retirement events in the same stream.

- If Apple Home marks the camera inactive, check its settings for the current
  Home or Away mode.
- If Blink reports the camera offline, check its power and connectivity in the
  Blink app. The log uses Blink's last reported status.
- If the camera or media is unavailable, check Blink connectivity, camera
  status, and the media startup warnings below.
- If live viewing is disabled in the plugin, check **Allow live viewing in Home**.

First distinguish a current camera problem from a HomeKit conversion problem.
Check battery/power status, camera connectivity and live view in the official
Blink app with the Home viewer closed. A cached image or the Home “Live” label
alone is not proof of changing video or audible audio. Battery depletion and
provider outages need separate evidence; a disconnect message alone does not
identify their cause.

Check the external FFmpeg installation, service PATH or configured `ffmpegPath`,
and negotiated codec in bounded startup receipts. Install FFmpeg 6.1+ with the
required capabilities if the setup check reports it missing or incomplete.
If the error names the [native helper](streaming.md#what-the-included-helper-does),
check the OS and CPU architecture. On a supported host, reinstall the published
plugin version through Homebridge and restart its child bridge. Changing
`ffmpegPath` cannot restore a missing or modified helper.
See [media requirements](streaming.md#packaged-codec-requirements)
and the [upgrade migration](streaming.md#upgrade-configuration). AAC-ELD is no longer
offered; Home receives the supported codec update through normal HAP metadata.
Do not reset pairing or disable certificate verification to bypass a refused stream.

For stutter, compare the same camera and scene with the same network conditions.
The [quality guide](streaming.md#input-and-output-quality) describes lower output
profiles and the optional low-CPU preset. Change one setting at a time, save it,
apply it through your normal restart workflow, and verify the effective output
receipt. Collect matched CPU/memory and encoder progress before assigning a
cause to transcoding or Wi-Fi. Audio has its own negotiation and conversion;
changing video quality does not establish audio compatibility.

For STOP/reopen failures, retain timestamps for the explicit close, retirement
response or timeout, new stream start, first media and final cleanup. Bounded
reconnect exhaustion is a failure receipt, not proof of successful recovery.
HTTP 406 may be transient provider behavior; an eligible command GET has one
bounded retry, while liveview/completion POSTs are not ambiguously replayed.
Never include their capability URLs, command identifiers, process arguments or media in
an issue. Use the [diagnostic policy](debug_logging_spec.md) and
[release acceptance guidance](RELEASE.md) to record proof and limitations.

## Manual snapshot refresh

Enable the optional manual control through
[`persistSnapshotCache`](configuration.md#configuration-options). In Home,
select the camera's **Refresh Snapshot** control, not its Motion Detection or
network Security control. The refresh switch returns to Off after the attempt,
including an error; this is a momentary request, not a persistent mode.

A fresh-capture receipt and downloaded-image receipt distinguish a new snapshot
from a cached or provider-busy fallback. To verify freshness, close live viewers
and retry when the camera is idle. Concurrent requests coalesce, and failed
attempts have a 15-second retry backoff. Repeated rapid toggles do not guarantee
new images and can consume camera battery. Do not share the image itself in
public diagnostic reports.

## 401 Unauthorized / 403 Forbidden

- Keep `deviceId` stable and use **Test Connection** to retry with stored tokens.
- Change `deviceId` only when intentionally registering a new client; first use
  **Unlock & Re-authenticate**, then complete hosted sign-in and any verification
  again.
- Complete any client/account verification shown by the custom UI.
- If refresh has expired, use **Unlock & Re-authenticate** and start a fresh
  hosted sign-in.
- Do not manually choose a geographic tier; `tier_info` is authoritative.

## Rate Limits (429)

Eligible reads back off within their retry budget. Recording commands do not
replay an ambiguous POST. If rate limits recur:

- Increase `pollInterval` to reduce API calls
- Check whether a known remote operation is unresolved before retrying a control
- Hide unwanted motion sensors with `exposeMotionDetected`; if HSV remains
  selected, its push subscription stays active without idle storage requests

## Node.js Version

The declared Node.js ranges are 20.3+, 22, 24 or 26; see `package.json`. The push
receiver uses `AbortSignal.any`, which is unavailable in Node 20.0–20.2.
Check your version:

```bash
node --version
```

## Configuration migration required

For stable 0.10.0, follow the [combined one-time upgrade](native-recording-config-migration.md#upgrade-from-0100).
It handles retired media options and motion settings in one guarded replacement.
Intermediate beta users should also apply the legacy recording mappings. Both migration script names now default to preview; an explicit `--apply`
is required to replace the file with a private backup. Do not assume the old
secure-media command still writes when given only a path. Installation does not
run the migration, even with an installer storage path. Windows uses the guide’s manual conversion.
Neither path changes Blink settings or pairing. Existing `syncModuleFeedLimits`
live-view settings remain valid.

## Motion Not Detected

- Ensure global/per-camera `exposeMotionDetected` is enabled for the public sensor
- Check that the network is armed (motion events only trigger when armed)
- Check the local push receiver status; reducing `pollInterval` does not speed up push
- For HSV, check Home camera/recording permissions and whether native Blink Local
  Storage clips are being saved. A motion alert does not establish a saved clip
- If an accepted command is unresolved, preserve its private state and inspect
  the known operation. Do not clear ownership or submit a replacement by guess
