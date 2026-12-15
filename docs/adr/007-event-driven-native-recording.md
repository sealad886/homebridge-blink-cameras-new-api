# ADR-007: Event-driven native recordings for HomeKit Secure Video

Date: 9 November 2026

Updated 15 December 2026 for the saved-clip scanning pilot.

The original host tests and independent review passed. An owned receiver
received a fresh native motion event. The [original evidence ledger](../plans/event-driven-hsv-redesign.md)
records that checkpoint. For the current media backend see [ADR-008](008-external-ffmpeg.md).
The [release guide](../RELEASE.md) defines the current plugin test and release gates.
This supersedes the motion polling decision in [ADR-002](002-motion-detection.md).

## Problem and evidence

Native camera-to-Sync-Module recording is the primary service. The operator
reports normal recording after rolling Homebridge back to v0.10.0. The preserved
HSV source adds recurring native-storage preparation and can lose unfinished
command ownership. Three offline reproductions demonstrate twenty manifest
preparations in ten idle minutes and replacement preparations after pending or
lost-acknowledgement timeouts. They establish source defects, not the physical
cause of the persistent recording outage.

The new worktree starts from stable v0.10.0,
`fb42ef207077b06565cd024a6db86143d640a276`. The committed HSV reference
`c9228033747468f23d804ee6dfa789db8ec39b11` and its separately preserved dirty
files remain reference material. The discarded diagnostic branch has a private
recovery bundle. None is a runtime dependency of this design.

The tablet-installed Blink 61.0 APK, version code 29859371, was acquired with its
split artifacts and hashes. This establishes the installed tablet version,
not the newest release worldwide. The [APK protocol audit](../audits/2026-11-09-blink61-recording-protocol.md)
records the actual JADX/DEX evidence and limitations. REA's Android operation was
unavailable because the caller-supplied JADX MCP JAR was not configured; no
successful REA Android Evidence IDs are claimed.

The original beta used a bundled codec worker and was developed while the
test host ran 0.10.0. Its test results apply to that implementation. The 2.x
plugin uses external FFmpeg. Operational tests need their own scope and evidence.

## Decision and canonical owners

Use one platform-owned pipeline. Provider notifications report public motion
immediately and independently schedule native clip jobs. Completed downloads
leave provider ownership before local media preparation and Home delivery.

```mermaid
flowchart LR
  P[Own FCM receiver] --> V[Validate account and camera]
  V --> M[Public Motion Detected sensor]
  V --> Q[Ready FIFO]
  Q --> C[Shared account command admission]
  C --> B[Scoped USB or cloud listing and retrieval]
  B --> F[Private completed video]
  F --> W[External FFmpeg prepares the completed clip]
  W --> R[Internal recording trigger]
  W --> H[Camera recording delegate]
  R --> K[Home hub]
  H --> K
```

There is no edge from HomeKit motion, a recording request, a snapshot retry or a
local conversion callback into provider acquisition.

| Responsibility | Canonical implementation |
| --- | --- |
| Client-side push identity and verified Google transport | `src/blink-api/fcm/` |
| Payload time/device interpretation and USB clip selection | `motion-events.ts`, `native-clip-matcher.ts` |
| Scoped cloud listing and clip retrieval | Existing `BlinkApi` client |
| Event deduplication, delay, ready order and retry limits | `NativeRecordingCoordinator` |
| Exact preparation/status/result protocol and durable operation receipt | `NativeStorageOwner` |
| Account-wide admission for storage, controls and manual Live View | Existing `BlinkApi` command queue and combined remote-operation ownership |
| Scoped persistence and composition with discovered devices | `NativeRecordingRuntime`, using the existing owner-only JSON writer |
| Finite local conversion and Home transport lifecycle | `native-recording-preparation.ts`, external FFmpeg, `NativeRecordingDelegate` |
| Configured policy and HomeKit service assembly | `native-recording-config.ts`, platform and existing `MotionBase` |

These boundaries retain different necessary lifetimes: Google transport,
recording demand, accepted provider operations and local Home delivery. They do
not create a second Blink HTTP client, a continuous recording feed or another
account command queue.

## Own motion subscription without Firebase administration

The receiver uses public Firebase app/project parameters recovered from the
installed APK. It creates and privately retains its own Google identity and
receiver credentials; it needs no Firebase console account, service-account key,
privileged sender credential or copied phone/tablet token. The authenticated
Blink update is one JSON POST to the current client's regional
`/clients/{clientId}/update` route, using `app_version`, `os_version`,
`client_name` and `notification_key`. The client ID comes from the current auth
cache. Scope is checked again after asynchronous authentication and immediately
before dispatch. An unchanged token does not trigger another Blink update.

One account receiver serves exposed motion sensors, published doorbell presses,
and cameras configured for HomeKit recording. Recorder opt-in is independent of
public alert settings. These controls leave Blink arming, motion enablement,
and video quality unchanged.
The public sensor name is `<camera display name> Motion Detected`; the existing
MotionSensor service subtype and accessory identity are retained.

The pinned `@eneris/push-receiver` 4.4.0 supplies registration and protobuf/ECE
codecs. Its default unbounded retry/socket behavior is not used. A bounded Node
worker receives only Google configuration and its own credentials, performs
Google-only registration within a request/deadline budget, and connects to
`mtalk.google.com:5228` with hostname and certificate verification. Parent/worker
messages, protocol frames and pending notifications are bounded. Source stop,
disable, epoch changes and reconnect fence late callbacks and disabled-period
backlog. Google ACK follows durable downstream handoff and message-ID storage.

Web Push transport identity and Firebase project identity are separate. Decrypt
an encrypted message with the owned receiver keys, then require its inner FCM
envelope's `from` to match the configured Blink sender before extracting data.
Do not reject it because the outer MCS sender is a Web Push/VAPID transport
identity. Plaintext native data still requires an exact outer project sender.
Wrong or missing inner senders, invalid payloads and ciphertext/key mismatches
expose no application data. The scoped primary-source trace is recorded in the
[protocol audit](../audits/2026-11-09-blink61-recording-protocol.md#web-push-transport-and-project-identity).

The isolated worker sets IPv4-first DNS ordering before registration/connection,
retaining IPv6 and automatic family selection. Importing the worker does not
change the Homebridge process's DNS settings. This responds to observed
automatic-family timeouts where verified IPv4 connects succeeded; it introduces
no hardcoded address, certificate bypass, extra account request or UI flag.

The receiver component registered and connected; Blink acknowledged its own-client
binding with HTTP 200. The corrected decoder subsequently authenticated fourteen
real native-motion messages, including a fresh event durably accepted after its
activation boundary. The first qualification used an explicit IPv4 diagnostic
connection after automatic-family transport timeouts. The final production
worker then reconnected and durably accepted another fresh native motion event
with its isolated DNS policy and no socket/frame override. An installed full Pi
runtime remains a separate gate.
The [ledger](../plans/event-driven-hsv-redesign.md#provider-evidence) records the
exact scope and remaining physical gates.

An owned Android notification-listener relay remains a fallback design if direct
consumer delivery cannot be qualified. It would require explicit device access,
reliable notification identity/time semantics and authenticated local delivery.
No relay is installed, and no generic Blink SSE/webhook endpoint is claimed.

## Validate observations and select saved clips

Native USB notifications use `category=motion`, `event_type=cam2sm_motion` and
camera/target/network/`created_at` fields. USB jobs require an unambiguous
discovered Sync Module association. Qualified `cloud_motion` notifications
schedule the cloud route for discovered cameras, Minis, and doorbells. Bind
route and scope on admission. A temporary provider error keeps work on that
route. A notification supplies a camera and time to start discovery. Clip
availability comes from the listing.

The pilot schedules recording acquisition on motion. An authenticated
`button_press` for a discovered doorbell updates its existing HomeKit Doorbell
service independently of motion exposure. Public push alerts require a source
time at most 60 seconds old and at or before the current time. The runtime
persists the press checkpoint before ringing. Presses create no recording
acquisition job, and a recovered video creates no public alert.

Account/client/tier come from the authenticated receiver context. Optional wire
scope fields must agree when present. Resolve raw provider IDs and exact targets
`camera`, `owl` and `doorbell` against the existing inventory. Reject ambiguous,
foreign, malformed or unsupported observations rather than querying settings
for each event. Notification `created_at` is an offset-bearing instant; it is
not a measured physical PIR or completed-file timestamp.

The USB catalog exposes `network_id`, native `device_name`, clip ID, offset-bearing
`created_at`, and an opaque media URL. Compare exactly against the authoritative
native name or its nonempty, case-sensitive ASCII-alphanumeric compacted form.
Refuse overlapping names across the full scoped inventory, including excluded
cameras, and conflicting reuse of a clip ID. Keep scoped provider clip identities
for deduplication independently of changing manifest IDs.

The cloud path uses the filtered account media POST on the existing Blink
client. Qualify each row against the discovered device scope. Require an
offset-bearing `clip_start_millis` and an account-scoped MP4 path on the authenticated
Blink API origin. Reject uncertain device scope, missing capture time, and
unsupported media locations. Catalog discovery stays bounded, and each
download uses its validated same-origin path. A cloud job has no USB command fallback.
Current cloud evidence is limited to the source contract and offline tests.

Later homescreen discovery refreshes the complete native matching inventory,
including excluded cameras, and the eligible motion consumer bindings. Changes
to camera identities, native names, networks or Sync Module associations replace
the runtime after its pending local work drains. The handoff discards old media
and preserves the accessory's HomeKit configuration and privacy choices.
Ordering and ordinary status changes reuse the runtime. Unresolved remote
obligations retain their original finite local lease across handoff and restart.
Expiry records local abandonment, preserves uncertainty, and permits later
distinct work without declaring remote completion. New HomeKit accessories still follow the platform's existing
registration lifecycle and may require a child-bridge restart.

## Delayed jobs, fairness and bounded reuse

Each accepted motion notification schedules bounded camera work. Repeated
delivery of one event is deduplicated before acquisition. The first scan uses
the configured delay, normally 60 seconds. Scans can share discovery within
their source scope while keeping each camera's own permission boundary.

Use a bounded ready FIFO. Select the first currently eligible job in queue order
and persist it at the head before dispatch. A terminal missing result moves that
job to the tail with its next eligibility time. A camera waiting for its clip or
local capacity cannot block another ready camera. One active or unresolved
operation still blocks all provider dispatch; fairness never bypasses that fence.
Expire undispatched old jobs and report exhaustion/capacity rejection visibly.
A local expiry never completes an accepted remote operation.

For a fresh scan, the inclusive lower bound is the later of permission start
and scan start minus lookback. The upper bound is scan start. Drain unseen
scoped videos in capture order, including saved manual clips. A reusable
catalog can supply eligible backlog. A prior scan cannot close a later alert's
scan. Deduplication is per scoped video and preserves distinct videos sharing
the same capture time. Home transport does not affect clip identity.

A scan with no eligible clips or a backlog entirely before the alert can
schedule one shared follow-up. Honor retry budget, delay, source spacing,
provider cooldown, and the job deadline. Active Home transfers proceed
independently. Routine spacing is per USB module and shared across the account's
cloud route. Setting it to zero leaves refusal and busy
cooldowns in force. [Queue timing and storage](../configuration.md#queue-timing-and-storage)

Historical matching used a 15-second tolerance and the configured clip length
to identify a single candidate for an alert. One tested installation had
clip-to-notification differences of 18–19 seconds. The current pilot uses the
scan window, with an unset lookback inheriting the job age.

Local pressure defers new optional work. Source files are bounded individually
and in the owned cache; each camera has at most one prepared/active recording.
Cached control, Live View and storage ownership also defers queued jobs locally,
without consuming an attempt or issuing a provider probe. A definite admission
race requeues within the existing retry/age bound; strict no-send proof restores
the prior catalog cooldown, while a sent/refused POST retains its cooldown.
One shared conversion admission and an explicit retained-media budget prevent
unbounded concurrent local preparation. Bounds on owned buffers are not a claim
about total Homebridge or native-worker RSS.

## Preserve provider ownership and minimize requests

Storage, explicit settings/capture commands and manual Live View use the
canonical account admission. Persist intent before a new operation POST and
persist the accepted command identity before status reads. A local deadline,
cancellation, network error, malformed acknowledgement, restart, exhausted status
budget or failed GET cannot establish remote completion. Local exclusion is
bounded to 120 seconds or the earlier action/job deadline and is never renewed
by retries or restart. At expiry the uncertain job is abandoned, not retried;
new distinct work may proceed through normal provider conflict handling.
Per-module receipts survive shared account-state writes. Legacy receipts without
a lease are advisory rather than a permanent veto. Late results cannot revive
abandoned work or replace a newer owner.

A typed HTTP refusal of a new POST is different: a 4xx response other than 408,
before an accepted identity exists, does not create a new command owner. Retain
a durable refused receipt and count the wire attempt. A local no-send rejection
is recorded separately as `not-started`. This distinction preserves cooldowns.
A refused status GET is never proof that the preceding POST was refused.

| Workflow | Added Blink requests |
| --- | --- |
| No new motion or outstanding obligation | Zero HSV catalog, clip, live-view or thumbnail-capture requests |
| New/rotated owned push token | One current-client metadata POST; none for unchanged tokens |
| Catalog preparation | One empty POST, at most 30 total known-parent status GETs at two-second spacing, then one first-child catalog GET on success |
| Selected clip | One empty POST, at most 30 total known-command status GETs, then one validated provider-returned file GET on success |
| Cloud discovery and download | Up to eight filtered account media POST pages within the frozen scan window, then one same-origin media GET per selected clip |
| Ordinary accepted command | Its existing workflow, with a durable total status-read ceiling of 60; deadline expiry retains uncertainty without an indefinite local veto |
| Known-command recovery | At most one remaining-budget GET per known pending command; no replacement POST, catalog/file retrieval or guessed `/done` |
| Local conversion, HAP callbacks and cache expiry | No new acquisition requests |

Status success requires `complete=true` and numeric `status=0`; nonzero numeric
terminal status is failure. Parent, child, manifest and clip IDs are separate.
Follow the actual catalog `/local_storage/media/{firstChildId}` route and
validated selected media URL. Preserve opaque query data without forwarding
credentials to another origin or following redirects. No extra homescreen,
settings or USB-status preflight, post-download verification or storage `/done`
request is introduced. Ordinary explicit control workflows remain separate.

Automatic snapshots for native-recording cameras only download an existing
thumbnail on cache miss. An explicit manual refresh may still request a capture
through the same account owner. The native recording path uploads no video,
thumbnail or data file to Blink; documented control/workflow JSON POSTs remain
supported.

## Finite local media and Home privacy

Validate the completed private MP4 and pass an open, read-only descriptor
to external FFmpeg through the [guarded launcher](008-external-ffmpeg.md).
The plugin checks the finite fragmented MP4 output before offering it to Home.
The former bundled worker's protocol and qualification receipts apply only to
that historical implementation.

HAP's [0.14.0 recording delegate](https://github.com/homebridge/HAP-NodeJS/blob/v0.14.0/src/lib/controller/CameraController.ts#L200-L307)
accepts initialization and media packets, not a URL/file-import command. Announce
internal recording motion only after local preparation, then answer the Home
hub's request with paced finite packets and one final marker. Public motion
follows provider delivery independently of media preparation. A hub ACK records
transport acknowledgement. Expiry or closure after publication retires the
offer, and the next eligible clip can proceed without reoffering that clip or
asking Blink for more media.

Capture Home recording/camera/audio policy before acquisition and recheck it
through download, preparation, offer and stream. Revocation cancels local demand
and media, fences late completion and prevents disabled-period replay. Keep any
already accepted provider obligation for minimal safe reconciliation. Policy
changes do not clear remote owners. Home recording privacy choices do not change
Blink settings.

Scoped state and receiver credentials use one serialized durable writer under an
owned private directory with 0600 files. Composite state changes, including
recovery snapshots, are constructed inside the runtime's logical commit queue.
The physical file queue prevents overlapping replacements; it cannot make an
older payload current. Each native owner also serializes phase saves and retry
snapshots through its own write queue, capturing retry state at execution. The
coordinator uses one queue for ordinary saves and recovery, with every snapshot
captured when its queued write executes; a retry cannot overtake an older save.

Recovery keeps acquisition unready until SDK, native-owner and coordinator
persistence is current. Temporary storage unavailability before provider
invocation defers the accepted job without consuming an attempt; permission
revocation still cancels it. Camera permission is independent of storage health.
A rejected new catalog or clip intent save supplies call-local no-dispatch
proof; missing owner state does not. A verified terminal catalog does not make
a subsequent unsent clip stage uncertain. Deferred work waits the existing retry
interval, including when no readiness callback is present. This proof cannot
refund an unfinished dispatched or restored uncertain stage. Recovery reports
success only after every participant is saved.
Local delivery carries an ephemeral scope, permission-epoch and camera-generation
guard through preparation, a ready offer and every recording fragment. Revoked
scope or permission stops publication and disposes owned media. A same-scope
token refresh or unrelated journal fault does not revoke local media permission.
The existing readiness gate still prevents starting new delivery while faulted.
Dispatch/transition diagnostics are local; generating a diagnostic report must
not issue verification requests.
Push diagnostics retain only fixed event/reason/disposition labels and bounded
retry delay. Binding/readiness is informational, faults and required recovery
are warnings, and other transitions are debug detail.
Private provider URLs and credential-bearing state are not public logs or UI data.

## Plugin acceptance

Use fixtures to check fresh public alerts, scoped discovery, clip selection,
local preparation, scheduling, cancellation, and finite Home transport.
Unrequested and closed offers are terminal outcomes for their clips. Require
the queue to advance without another offer or provider discovery for that
outcome. The acceptance gate ends at plugin behavior exercised with simulated
Blink and HAP clients. Record the exact source, tests, and scenarios exercised.

The original ledger preserves historical observations under their tested
versions. The original USB lock's physical cause remains unresolved, and live
Blink cloud compatibility has yet to be demonstrated.

The app's native live-view shutdown bytes remain unresolved; this acquisition
design does not use continuous Live View. A failed manual view retirement remains
owned until supported terminal evidence is available. Private protocol changes
and unmeasured motion-to-file timing limit what can be inferred from the
plugin's results.
