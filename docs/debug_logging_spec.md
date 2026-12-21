# Blink Debug Logging Specification

Reviewed for 2.1.1.

This spec defines bounded operational diagnostics for authentication, HTTP, and streaming while protecting sensitive data.

## Logging Controls

- `debugAuth` (config): Enables bounded auth + HTTP diagnostics in `src/blink-api/auth.ts` and `src/blink-api/http.ts`.
- `mediaDebug` (config): Enables bounded, redacted streaming detail in `src/accessories/camera-source.ts`.
- `logger` (internal API): `BlinkLogger` interface used by auth + HTTP layers (defaults to no-op when absent); this is not a JSON configuration field.

## Required Log Levels

- **info**: High-level lifecycle events (login success, token refresh success, request start/end when `debugAuth` is enabled).
- **warn**: Non-fatal but actionable events (configuration warnings, degraded retries).
- **error**: Unexpected HTTP failures and camera/stream failures. HTTP diagnostics
  retain method, redacted URL, numeric status, and a bounded failure category.
- **debug**: Additional polling/transport diagnostics and bounded media detail when enabled. Debug output remains bounded and excludes state and payload dumps.

## Status polling and recovery

Read the Blink plugin entries in the existing Homebridge log. A change to
global logging is unnecessary for these messages.

| Message | Interpretation |
| --- | --- |
| `Blink network unavailable during startup` | The plugin retries discovery using the stored session. |
| `Blink polling degraded` | The first failed status check starts a count. The warning includes a redacted category such as `dns`, `timeout`, or `socket`. |
| `Blink outage confirmed` | Blink is unavailable in Home. Ordinary polling confirms a fault after three consecutive failures. Startup or an explicit retry can report a fault sooner. |
| `Blink outage recovered` | The connection recovered. The message includes elapsed time and a poll failure count, which can be zero after a startup fault. |

The words “recording outage start” in the polling warning mean the plugin is
saving the time of the first failure. They say nothing about camera recording.
A successful poll clears the count even when the outage never reached the
confirmation threshold. A category identifies the failed operation but cannot
pinpoint the router, ISP, or Blink service as the cause.

## Camera and HomeKit State

The plugin does not install characteristic read/write/change audit hooks or
emit blanket motion/ring characteristic audit records. Push motion and recording
handoffs have the operational receipts described below. Camera snapshots and stream
callbacks retain their ordinary bounded operational diagnostics; they do not
serialize camera, system, characteristic, or controller state.

## HTTP Diagnostics (debugAuth only)

- Log method + redacted URL for each request with a per-request correlation ID.
- Log response status + elapsed time and bounded retry outcomes (include correlation ID).
- Never log request headers, request bodies, or decoded provider-response payloads.
  Error response bodies are discarded rather than included in exception diagnostics.

## Authentication Diagnostics (debugAuth only)

- Log OAuth step, method, redacted URL, redirect policy, status, and elapsed time.
- Never log OAuth request headers or form bodies.
- Log token expiry transitions and refresh attempts; omit valid-token preflight chatter.
- On failure, emit bounded status, allowlisted error category, and update/2FA
  hints. Raw server messages and response bodies are not error diagnostics.
- Refresh transport/429/5xx failures are temporary; malformed responses and
  persistence failures have distinct safe categories. Only a rejected refresh
  grant or missing refresh credential requires hosted sign-in again.
- OAuth and REST requests have a 30-second request deadline. Token POSTs and
  REST requests reject redirects; legacy OAuth navigation handles redirects
  explicitly. Discarded REST and refresh-retry bodies are canceled.

## Redaction Rules (Required)

Always fully redact sensitive values in logs:

- `Authorization` (Bearer tokens)
- `TOKEN-AUTH`
- `refresh_token` / `access_token`
- `password`
- `hardware_id`
- `device_identifier`
- `2fa-code`
- username, email, and phone identifiers
- liveview tokens, server URLs, thumbnail URLs, and embedded IMMIS/RTSP capability
  paths and query parameters

Use the literal `<redacted>` marker. Stable identity values must not be partially
masked because even a prefix/suffix can correlate a Homebridge client or user
across diagnostic bundles.

## Error Logging Requirements

- HTTP errors retain method, redacted URL, numeric status, failure category,
  and the bounded network metadata described below. Untrusted status text,
  response-header names/values, and response bodies are discarded rather than
  copied into exception diagnostics.
- Auth errors retain numeric status, allowlisted error categories, and boolean
  update/2FA guidance. They discard untrusted headers and response bodies.
- Do not log raw tokens, credentials, verification values, or stable identity
  fields in error contexts.
- Network errors retain a bounded transport category, an allowlisted native
  error code when recognized, elapsed milliseconds, and the destination hostname.
  Classification inspects a bounded cause chain; raw native messages, causes,
  addresses, and request values are never copied into diagnostics. Unknown
  failures remain classified as network failures rather than guessed causes.
- Body-decoding errors discard native error messages and causes, which may
  contain response snippets or request values.
- Command-update and command-completion 404s are expected and do not emit error
  banners. Other failures remain visible.
- Hosted UI warnings/errors go to both the UI event stream and process console.

## Streaming Diagnostics

Use `mediaDebug` for a short [Live View test](troubleshooting.md#live-video-fails-stutters-or-stops).
Note when you opened the camera and whether the picture moved. Turn the setting
off after the test. Detailed messages have limits, so counting log lines can
underestimate attempts. A STOP callback alone does not tell you who closed the viewer.

- `mediaDebug` controls bounded parent diagnostic emission. Private worker stderr
  is drained and discarded; raw native/library errors never cross the public error surface.
- Each media child/proxy has finite detail and error allowances, bounded line
  lengths and suppression reporting. Operational failure receipts remain visible.
  Input-format observation continues after the detail allowance is exhausted.
- Streaming logs must not include raw stream tokens, liveview URLs, SRTP keys, or device serials unless redacted.
- Optional raw diagnostic file capture has been removed. `debugStreamPath` is
  retired and requires explicit configuration migration, even when blank.
  Runtime and migration leave existing captures untouched: no scanning, moving,
  deletion or permission changes. Live streaming and HomeKit recording remain
  separate media paths; `mediaDebug` emits bounded, redacted logs only.
- Camera and proxy failures use Homebridge's error level even when debug is off.
  Routine parent traces remain debug output; worker stderr is never logged.
- Authenticated thumbnails are restricted to HTTPS regional Blink REST hosts,
  without userinfo or nonstandard ports; redirects are rejected. Their transport
  and body failures use safe messages.

## EventStream Diagnostics (If Implemented)

- Log only queue size, batch sizes, and success/failure statuses.
- Do not log event payloads or identifiers without redaction.

## Implementation Pointers

- Camera delegate diagnostics: `src/accessories/camera-source.ts`.
- Canonical sensitive-key and URL/text redaction: `src/blink-api/redaction.ts`.
- HTTP outcomes and errors: `src/blink-api/http.ts`.
- Auth outcomes and URL redaction: `src/blink-api/auth.ts`, using shared `redactDiagnosticUrl`.
- Error formatting: `BlinkHttpError.toLogString`, `BlinkAuthenticationError.toLogString`.

## Push and HomeKit Secure Video lifecycle

Normal logs show push receipt and motion decoding, then either an explicit HSV
suppression reason or acquisition queue/attempt/outcome. Suppression reasons
include disabled HSV, inactive Home recording permission, non-local events,
missing storage module and stale events. No notification payload is logged.

Each real camera offers its saved Blink clip through its own HomeKit recording
delegate. Normal logs cover catalog requests, download, preparation, offer,
Home request, final fragment yield, acknowledgment, close, cancellation, and expiry.
Camera names are sanitized and bounded; opaque process-local flow labels connect
handoffs without exposing provider event identifiers. Logging failures cannot
change acquisition, persistence or delivery ownership.

Preparation warnings include a fixed stage (`admission`, `configuration`, `input`,
`output`, `closure`, or `validation`) and can include an allowlisted error code.
For example, `phase=configuration worker=EXTERNAL_FFMPEG` points to FFmpeg setup.
`phase=admission deadline=exceeded` means the clip exhausted its time waiting
for a conversion slot. Raw FFmpeg stderr and
arbitrary exception messages remain excluded. These codes distinguish local
conversion failures from missing clips and Home recording policy suppression.

An offer means a prepared clip is available. `home-transfer-finished` and
`final-fragment=true` mark the delegate's final fragment yield to HAP. HAP can
still be sending chunks. `home-transport-acknowledged` records the hub's
acknowledgment when received. A normal close can come before the final fragment,
and Home can save a clip without sending an acknowledgment. Confirm playback
and retention in Apple Home.
For example, `reason=no-ready-offer` explains a rejected request,
`reason=hap-close-cancelled` records a HAP close, and `reason=ack-wait-expired`
means the plugin's own fallback timer expired. Blink clips remain saved footage
with acquisition delay.

Routine credential persistence and cache maintenance remain debug diagnostics.
Footage, frames, native diagnostic text, recording initialization data,
fragments, capability URLs and HomeKit stream identifiers are never logged.
