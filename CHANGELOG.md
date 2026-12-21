# Changelog

All notable changes to this project will be documented in this file.

Acceptance notes describe evidence available when each version was prepared,
not current installation instructions. The [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md)
owns current promotion requirements. The [hardening ledger](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/plans/security-hardening.md)
tracks subsequent acceptance and finding dispositions.

## [Unreleased]

## [2.1.1] - 2026-12-21

### Changes since 2.1.0

- Auto now advertises 14 Live View modes so Apple devices can read both
  720p and 1080p at 15 fps. Live View no longer offers 320×240 at 15 fps.
  This may affect Apple Watch playback. Recording resolutions are unchanged.
- Start Live View faster when the incoming stream allows a shorter FFmpeg
  probe. Pace retries after a failure and attempt one replacement for a
  silent authenticated stream when Blink confirms the previous command ended.
- Give Live View priority over clip retrieval. Interrupted downloads can
  restart from the beginning within their original retry limits.
- Combine nearby motion alerts where possible and keep usable recordings
  when FFmpeg reports recoverable H.264 errors.
- Refresh setup and troubleshooting instructions and add the plugin icon
  to settings and documentation.

### Upgrade notes

- Existing 2.1.0 settings remain valid. A recording delay of zero now means
  60 seconds or half the maximum job age, whichever is shorter. Positive
  delays and already scheduled jobs keep their previous timing.
- Live View can still time out if Blink authenticates but sends no video.

## [2.1.1-alpha.3] - 2026-12-21

### Changed

- Show the icon submitted for Homebridge verification in plugin settings and the README.
  Homebridge manages the catalog icon separately. No configuration changes are required.

## [2.1.1-alpha.2] - 2026-12-21

### Changed

- Use a shorter FFmpeg probe when the incoming stream provides enough information
  to start safely. Other streams keep the standard probe.
- Let Live View interrupt a recording download. The download can restart from
  the beginning using the same prepared clip within its original retry limits.
- Pace repeated Live View starts during the 30-second cooldown after a failure.
  A viewer can cancel the wait immediately.

### Fixed

- Allow one replacement for a silent, authenticated IMMIS session after Blink
  confirms retirement of the previous command.
- Reuse pending cleanup when a viewer disconnects during setup or recovery.

### Upgrade notes

- Existing settings remain valid. Live View can still time out when Blink
  authenticates a session but sends no video.

## [2.1.1-alpha.1] - 2026-12-21

### Changed

- Give Live View priority over waiting recording lookups and downloads. Renew
  the live session reservation while the viewer remains open.
- Batch nearby alerts for the same camera into one catalog lookup where possible
  and increase the delay between repeated remote misses within existing limits.

### Fixed

- Identify the first condition blocking stream preparation, including offline
  cameras, and report a reason when an active media transport fails.

### Upgrade notes

- A saved recording `initialDelaySeconds` of `0` now selects an automatic delay
  of 60 seconds or half the maximum job age, whichever is shorter. Positive
  values retain their explicit delay. Already queued jobs keep saved eligibility.

## [2.1.1-alpha.0] - 2026-12-20

### Fixed

- Prepare HomeKit Secure Video recordings when FFmpeg reports H.264 decoder
  diagnostics but completes successfully and the output passes media validation.
- Stop parsing Live View source diagnostics once cadence has been measured.

## [2.1.0] - 2026-12-16

The changes below are relative to 2.0.1.

### Changed

- Each motion-triggered HomeKit Secure Video scan collects all eligible unseen
  saved clips for that camera, including manually saved clips. The scan includes
  both ends of its configurable lookback window and respects the current Home
  recording permission period. Cameras on the same Sync Module can share a
  catalog lookup. A delayed listing can get one follow-up within the retry limits.
- The plugin leaves Blink's early and normal notification settings alone.
  Public motion and doorbell alerts are independent of the prepared-clip
  recording trigger.
- Use faster H.264 presets for recording preparation. Live View still defaults
  to **Balanced**, and **Low CPU** now preserves negotiated Main and High H.264
  profiles. Logs distinguish the final recording fragment from a hub acknowledgment.

### Fixed

- Correct gray HomeKit recordings caused by incorrect encoder timing, preserve
  the Blink clip's picture cadence, and pace delivery within the fragment budget
  negotiated with Home.
- Apply the configurable live audio bitrate only as an Opus fallback. PCMA and
  PCMU keep their fixed 64 kbps at 8 kHz. The quality settings identify which
  controls apply to live viewing and which Home negotiates for recording.
- Retry camera discovery automatically after startup network failures. Report
  polling degradation once per outage with a redacted failure category.
- Update development dependencies to address Jest glob advisories.

### Upgrade notes

Keep existing pairings and per-camera settings when upgrading from 2.0.1.
Recording still requires external FFmpeg 6.1 or later with the documented
codecs. **Clip lookback (seconds)** inherits the maximum job age when left
blank (900 seconds by default). Older notification timing overrides and
`nativeRecording.matchToleranceSeconds` are ignored. See the
[migration guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/migration/)
before rolling back or upgrading from a legacy configuration.

### Known limitations

The documented recording setup uses per-event **Local Storage** on a compatible
Sync Module. The experimental Blink cloud route has fixture coverage; live
compatibility is unverified. Apple Home controls whether it saves each offer.
Check that a saved clip plays in the camera's timeline after upgrading.

## [2.1.0-rc.0] - 2026-12-16

Release candidate for 2.1.0. The changes below are relative to stable 2.0.1.

### Changed

- Each motion-triggered HomeKit Secure Video scan collects all eligible unseen
  saved clips for that camera, including manually saved clips. The scan includes
  both ends of its configurable lookback window and respects the current Home
  recording permission period. Cameras on the same Sync Module can share a
  catalog lookup. A delayed listing can get one follow-up within the retry limits.
- The plugin leaves Blink's early and normal notification settings alone.
  Public motion and doorbell alerts are independent of the prepared-clip
  recording trigger.
- Use faster H.264 presets for recording preparation. Live View still defaults
  to **Balanced**, and **Low CPU** now preserves negotiated Main and High H.264
  profiles. Logs distinguish the final recording fragment from a hub acknowledgment.

### Fixed

- Correct gray HomeKit recordings caused by incorrect encoder timing, preserve
  the Blink clip's picture cadence, and pace delivery within the fragment budget
  negotiated with Home.
- Apply the configurable live audio bitrate only as an Opus fallback. PCMA and
  PCMU keep their fixed 64 kbps at 8 kHz. The quality settings identify which
  controls apply to live viewing and which Home negotiates for recording.
- Retry camera discovery automatically after startup network failures. Report
  polling degradation once per outage with a redacted failure category.
- Update development dependencies to address Jest glob advisories.

### Upgrade notes

Keep existing pairings and per-camera settings when upgrading from 2.0.1.
Recording still requires external FFmpeg 6.1 or later with the documented
codecs. **Clip lookback (seconds)** inherits the maximum job age when left
blank (900 seconds by default). Older notification timing overrides and
`nativeRecording.matchToleranceSeconds` are ignored. See the
[migration guide](https://sealad886.github.io/homebridge-blink-cameras-new-api/migration/)
before rolling back or upgrading from a legacy configuration.

### Known limitations

The documented recording setup uses per-event **Local Storage** on a compatible
Sync Module. The experimental Blink cloud route has fixture coverage; live
compatibility is unverified. Apple Home controls whether it saves each offer.
Check that a saved clip plays in the camera's timeline after upgrading.

## [2.0.2-beta.3] - 2026-12-14

### Documentation

- Refresh the illustrated setup, package description, and offline guide.
  Explain which video tasks use the included helper and which require FFmpeg.
- Distinguish stable and beta recording settings. Follow a motion event from
  Blink Local Storage to saved Home playback and interpret connection warnings.
- Plugin behavior, settings, and retry limits are unchanged from 2.0.2-beta.2.
  No migration or re-pairing is required for this update.

## [2.0.2-beta.2] - 2026-12-14

### Fixed

- Stop repeated Sync Module catalog requests after downloading a matching
  recording that started before a delayed motion alert. Separate alerts can
  still find later clips, and missing clips retain their bounded retries.

### Changed

- Match recordings using clip and alert timestamps with the same scheduling
  rules for every camera. Removed the plugin controls for Blink's notification
  timing. Existing overrides have no effect. The plugin leaves each camera's
  current Blink setting unchanged. No configuration migration is required
  when upgrading from 2.0.2-beta.1.

### Known limitations

- Motion alerts lack a reliable USB clip ID. Shortened or overlapping recordings
  may still require retries. The cause of the original recording gap remains
  unconfirmed.

## [2.0.2-beta.1] - 2026-12-13

### Changed

- Include a redacted failure category, such as DNS or timeout, in the existing
  warning when Blink polling first degrades. Polling and retries behave as before.

## [2.0.2-beta.0] - 2026-12-11

### Fixed

- Retry Blink camera discovery automatically after a startup network failure.
  Report one warning while startup waits for connectivity.
- Report transient polling failures once per outage. Restore normal status after
  a successful poll and keep sign-in guidance for authentication failures.

### Changed

- Accept catalog refresh intervals below 60 seconds. Zero removes routine
  catalog spacing. Sync Module busy responses still use bounded backoff.

Install the exact beta through Homebridge package management. Physical HomeKit
recovery and the beta observation period are pending.

## [2.0.1] - 2026-12-02

### Fixed

- Retry confirmed Blink Live View and Local Storage command conflicts with
  bounded backoff. Resume clip retrieval after a confirmed Live View close
  when Blink reports that the command is already gone.
- Recover interrupted clip indexing and cleanup. Preserve delivery outcomes
  across journal write failures so a camera can deliver its next clip.
- Improve HomeKit recording preparation for source audio timing and oversized
  video packets. Report preparation failures without logging clip contents.

### Changed

- Check each motion event for eligible pending clips from its camera. Send them
  in capture order and allow different cameras to transfer concurrently.
- Allow one retry after a preparation timeout or an offer the home hub never
  requested, within the configured retry limits.

Upgrade the existing Blink child bridge using Homebridge package management
and an external FFmpeg 6.1+ installation with the required codecs. Catch-up
covers clips captured during the current recording permission period.

## [2.0.1-alpha.4] - 2026-11-29

### Changed

- Check for eligible saved clips from the same camera on each native motion
  alert. Download older pending clips first, even during a HomeKit transfer.
- Send one clip at a time per camera while allowing different cameras to
  transfer concurrently. Record each clip's transfer outcome and allow one
  retry after a preparation timeout or an offer the home hub never requested.
- Show overlapping camera transfers in the recording guide.

Catch-up covers clips captured during the current recording permission period.
Physical acceptance still requires back-to-back and overlapping saved-clip
playback in Apple Home.

## [2.0.1-alpha.3] - 2026-11-26

### Fixed
- Resume clip retrieval after an IMMIS Live View confirms termination and
  Blink's matching HTTP close reports that the command is already gone.

## [2.0.1-alpha.2] - 2026-11-25

### Fixed
- Reject oversized video packets promptly during HomeKit recording preparation.
- Return HomeKit Data Stream denial reasons when a recording request arrives
  without an available recording or while access is denied.

### Changed
- Report why FFmpeg conversion rejected a clip using fixed diagnostic labels.
  These labels keep raw FFmpeg output and clip contents out of the log.

## [2.0.1-alpha.1] - 2026-11-23

### Fixed
- Retry a refused Live View start with bounded backoff. Closing the viewer
  cancels pending retries and leaves any in-flight start available for cleanup.
- Back off Local Storage catalog and clip acquisition after a confirmed
  conflict. Keep accepted commands fenced until their outcome is known or
  their existing lease expires.
- Recognize completed system-busy and camera-busy commands. Keep thumbnail
  fallback limited to a refused capture rather than a failed status read.

Upgrade the existing child bridge using the exact registry version. This alpha
retains its configuration and receipt format. Physical acceptance still needs a
fresh Local Storage clip and HomeKit playback across a Live View session.

## [2.0.1-alpha.0] - 2026-11-22

### Fixed
- Report why a Blink catalog check could not select a recording. The new
  catalog-count message omits camera names, media locations, and clip contents.
  Preparation deadline messages now identify the phase that ran out of time.
- Resume recording after a restart with a lower acquisition queue limit and
  safely retire old temporary files. Preserve finished download receipts through
  timeouts and reconcile interrupted clip indexing before offering or removing
  files.
- Keep source audio timing explicit throughout HomeKit recording preparation,
  including when source audio is missing or generated silence is used.
- Reuse completed FFmpeg capability checks for unchanged tools while keeping
  requests independently cancellable.

### Changed
- Verify and retain the pinned libSRTP source archive between CI runs. Every
  target still builds and qualifies its helper from source.
- Allow more time for npm registry visibility and preserve readback-only recovery
  after a publication attempt.
- Update TypeScript ESLint to remove its affected minimatch dependency path.

This prerelease is for evaluating HomeKit recording behavior. The cause of
previous acquisition expiries still requires runtime evidence.

## [2.0.0] - 2026-11-17

### Changed
- Use separately installed FFmpeg 6.1+ for live video/audio, snapshots and HomeKit
  recording. Find it on the Homebridge service PATH or use `ffmpegPath` to select
  an executable. Check required codecs and capabilities as well as its version.
  The plugin no longer bundles FFmpeg, x264 or Opus; it retains its packaged
  media protection helper and corresponding source.
- Keep arm/disarm, motion and settings available when FFmpeg is missing or
  unsupported. Warn during authenticated camera startup, explain recovery, and
  disable media operations until FFmpeg is corrected and the Blink child bridge
  restarts.
- Keep installation free of automatic configuration changes. Older settings and
  the retired `debugStreamPath` key require the documented explicit migration;
  already-canonical 1.1.0 settings need no conversion for unbundling. Existing
  diagnostic captures remain untouched.

### Fixed
- Keep unconfigured bridges idle until sign-in, and require the Homebridge UI's
  absolute storage directory before authentication.

## [2.0.0-alpha.1] - 2026-11-17

### Fixed
- Keep a platform without credentials or stored authentication idle until sign-in.
  Report authentication requirements without connectivity probes or polling;
  preserve stored-token startup and resume polling after a successful retry.
- Require the Homebridge UI's absolute storage directory before authentication.
  Return a contained storage error instead of using the working directory when
  the host does not supply it.
- Remove optional raw diagnostic file capture and retire `debugStreamPath`.
  Existing configurations containing this key, including a blank value, require
  the explicit preview/`--apply` migration before restart (manual conversion on
  Windows). Installation does not edit configuration. Existing capture files are
  untouched; live streaming, HomeKit recording and bounded, redacted `mediaDebug`
  logs remain available.

This prerelease continues the external FFmpeg 6.1+ requirement. Stable promotion
and Homebridge verification remain subject to the release guide's acceptance gates.

## [2.0.0-alpha.0] - 2026-11-16

First alpha for 2.0.0. Version 1.1.0 remains immutable. The new
external FFmpeg installation prerequisite makes this a major release; complete
candidate, installed-package and physical acceptance before stable promotion.

### Changed
- Require a separately installed FFmpeg 6.1+ executable for live video/audio and
  HomeKit recording. Resolve it from the Homebridge service PATH or `ffmpegPath`;
  preserve that setting during upgrade conversion. Missing versions or required
  capabilities produce setup errors without clearing authentication or pairing.
- Remove bundled FFmpeg, x264 and Opus codec libraries and source archives. Keep
  the smaller libSRTP protection/launch helper and its corresponding source.
  Vendor transport and HomeKit output remain owned by the plugin; no provider
  URL or SRTP key is passed to the external executable.
- Require fresh installed-artifact, media and physical acceptance for this
  backend. Earlier RC codec qualification does not qualify this implementation.
- Remove the npm `postinstall` configuration writer and declare `supports-hap`.
  Installation leaves Homebridge configuration untouched. For legacy settings,
  preview the explicit migration command and use `--apply` after review; retain
  its guarded replacement, private exact-byte backup and unchanged-file behavior.
  Already-canonical 1.1.0 configurations need no conversion for unbundling.
- Preserve the 1.1.0 removal of the unsupported uninstall hook and unused
  dependencies. Update the maintained guides and documentation site for the
  external backend and explicit migration. Verification remains pending the
  corrected published stable package and its acceptance evidence.

## [1.1.0] - 2026-11-16

### HomeKit recording and settings
- Add opt-in HomeKit Secure Video from completed Blink native USB Local Storage
  motion clips, delivered through each camera's existing Home accessory. A shared
  plugin-owned push receiver supplies motion events and bounded clip retrieval;
  recording does not continuously capture a live feed. Recording remains off by
  default, and live viewing stays independent.
- Add a per-camera setup checklist and temporary settings notice covering playable
  Blink Local Storage clips, plugin recording enablement, a connected home hub,
  eligible iCloud+, and separate When Home/When Away recording and audio choices.
  Notice dismissal affects only the current editor; removal is scheduled for the
  first maintenance release after 1.1.0.
- Organize settings by task, with discovered camera and Sync Module selections,
  inherited overrides, connection feedback and precise numeric controls. Opening
  settings or testing the connection does not stage an unchanged configuration.
- Add optional HomeKit temperature sensors for traditional cameras reporting
  temperature, using bounded metadata reads during normal status polling.
  Temperature exposure remains off by default.

### Media preparation and recovery
- Replace external FFmpeg command-line media handling with verified packaged
  native workers, parent-owned TLS and protected RTP transport. Require matching
  worker hashes, private protocol 5 and corresponding source for all five packaged
  targets. Live audio offers Opus, PCMA and PCMU instead of AAC-ELD.
- Preserve source-time keyframes, selected-picture duration and A/V timing when
  preparing low-frame-rate and metadata-bearing Blink clips. Assembly-enabled
  codec builds retain the existing encoding presets, codec pins and resource
  limits.
- Repair recoverable finite audio timing and allow one salvage conversion within
  the same 120-second preparation deadline and memory budget. Preserve usable
  video and recoverable original sound; explicitly warn when irreparable audio
  is replaced by an AAC silence track. Home's audio-off permission omits audio.
- Keep downloaded media as a private transient working copy. Remove the source
  after preparation succeeds or finally fails; retain prepared output only for
  its bounded Home delivery lifetime. No failed-media archive, indefinite retry
  queue or duplicate Home offer is introduced. Account, camera identity, source
  integrity and Home privacy checks remain authoritative.

### Upgrade from 0.10.0
- Back up Homebridge configuration, authentication and accessory persistence,
  close settings/JSON editors, and use the exact registry version through normal
  Homebridge package management. Restart the Blink child bridge after installation;
  retain existing HomeKit pairings and camera identities.
- Convert retired secure-media, motion and recording settings together through
  the [one-time migration](docs/native-recording-config-migration.md#upgrade-from-0100).
  The guarded atomic converter preserves explicit canonical values, other plugins,
  config ownership and permissions, with a private exact-byte backup. Supported
  POSIX installation applies it only with the installer's explicit storage path;
  otherwise preview and use `--apply`. Both script entrypoints preview by default.
  Windows requires the documented manual conversion. Already-canonical files stay
  unchanged without another backup; runtime and editor accept canonical keys only.
- Retain existing numerical defaults and media bounds. Maximum job age must exceed
  the initial acquisition delay. The default 15-second clip-matching tolerance is
  a conservative starting point: calibrate isolated events when measured offsets
  exceed it, and verify every enabled camera before widening the shared window.

### Maintenance
- Remove unused runtime and development dependencies while retaining the Jest
  utilities still required transitively. Keep all remaining dependency versions
  and native codec pins unchanged.
- Retire the old Travis configuration, machine-specific Pi deployment helper,
  dormant ESLint configuration and unsupported npm uninstall hook. Normal
  installation and configuration migration preserve authentication and accessory
  persistence; the release guide owns the registry installation workflow.
- Update development instructions for Node 26 and watch the current UI source
  path. Publish the maintained documentation through its canonical site workflow.

### Qualification and limits
- Retain the accepted RC camera and media runtime alongside package metadata,
  documentation and maintenance cleanup. The RC passed all five installed-target
  qualifications;
  actual saved Home timeline playback advanced on both tested camera accessories
  on 16 November. Stable artifact verification, installation and observation are
  recorded separately under the [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md).
- Completed transfer and transport acknowledgement do not establish saved Home
  retention. Recovery cannot invent missing video, override privacy, exceed hard
  resource limits or guarantee that Home/iCloud retains every offer. Verify saved
  playback during setup. Talkback and automatic doorbell-ring delivery remain
  unavailable.

## [1.1.0-rc.0] - 2026-11-15

### HomeKit Secure Video setup
- Deliver completed native Blink USB clips through each camera's existing Home
  accessory. Actual saved playback is confirmed for both tested cameras on beta.7;
  this changed candidate still requires its own physical qualification.
- Add a temporary settings notice and a complete per-camera setup checklist:
  playable Blink Local Storage clips, plugin recording enabled, connected Apple
  home hub and eligible iCloud+, and separate When Home/When Away recording
  permission. Use Any Motion for the first recording test and review Record Audio.
- Explain delayed delivery, Home timeline timestamps, independent live viewing,
  and checking playback rather than relying on thumbnails or transport logs.

### Fixed
- Schedule recording keyframes by source time and preserve finite picture duration
  when source frame rate differs from the negotiated rate. Valid low-frame-rate
  clips no longer fail fragment bounds or the demonstrated audio-tail check.
  Preserve actual selected-picture intervals when downsampling and reserve AAC
  headroom before short-fragment boundaries. Existing media guards and preparation
  deadlines remain enforced.
- Reject a maximum recording-job age equal to its initial discovery delay, which
  otherwise expires before its first ordinary attempt. Existing defaults remain
  unchanged. Document the conservative matching tolerance and its measured limits.
- Convert actual 0.10.0 retired media and motion settings together during supported
  installation, preserving explicit canonical values, other plugins, ownership and
  config access mode, with a private exact-byte backup. No ongoing legacy setting
  interpretation is added to the runtime or editor.

### Recovery-first delivery
- Repair finite audio timing and allow one salvage conversion within the same
  preparation deadline and resource budget. Preserve usable video and original
  audio where recoverable; explicitly warn when an AAC silence track replaces
  irreparable sound. Home audio-off permission remains authoritative.
- Keep source media only as a transient processing copy. No failed-media archive,
  persistent retry queue or repeated Home offer is introduced. Terminal failure
  is explicit and does not renew the deadline.
- Rebuild all native targets for private protocol version 5, with strict recovery
  result validation and installed-package coverage required before promotion.

### Upgrade and qualification
- Close settings/config editors before upgrading. POSIX automatic migration needs
  the installer's explicit storage path; otherwise preview the installed converter
  and apply with `--apply`. Windows users follow the manual conversion guide.
  Both migration entrypoints now preview by default, including the historical
  secure-media script. Existing pairing and camera identities are preserved.
- Settings notice dismissal changes only the current editor, never configuration.
  Remove the temporary notice in the first maintenance release after 1.1.0.
- Earlier intermittent Pi preparation failures remain under investigation; the
  local low-frame-rate reproduction does not establish their individual causes.
  Stable promotion requires exact candidate artifacts and physical acceptance,
  critical paths and natural token refreshes under the release guide.

## [1.1.0-beta.7] - 2026-11-15

### Fixed
- Build native codec libraries with their architecture-specific assembly
  optimizations. Earlier candidates inherited a prototype build flag disabling
  these paths; physical beta.6 checks on the Pi downloaded clips but reached the
  two-minute preparation deadline before offering them to Home.
- Reject release candidates and installed packages whose dependency receipts do
  not prove assembly-enabled builds. Check generated codec configuration and
  provide the required x86 assembler in native CI.

### Qualification and acceptance
- Preserve codec source pins, encoding policy, resource limits and the finite
  preparation deadline. Optimized builds still require all five installed-package
  qualifications and measured Pi conversion; they do not establish saved Home
  playback by themselves. Issue #109 remains open until that physical check passes.
- No configuration or persistent-state migration is introduced in this correction.
  Install the exact registry version through Homebridge and restart the Blink
  child bridge.

## [1.1.0-beta.6] - 2026-11-15

### Fixed
- Prepare saved Blink MP4 clips containing standalone recovery-point metadata
  without treating those samples as failed pictures. Preserve their metadata
  with the next picture and remove validated metadata-only clock slots so video
  remains aligned with audio. Malformed pictures and ambiguous timing still fail.
- Include bounded preparation stages and allowlisted native error codes in
  ordinary failure warnings, without logging raw FFmpeg output or camera media.

### Setup and qualification
- Document per-camera Home Recording Options, separate When Home/When Away
  recording permissions, motion filters, and Blink Local Storage prerequisites
  in the README and end-user setup and troubleshooting guides.
- Require the metadata-only regression in all five installed-package native
  qualifications, preserving existing codec and recording checks.
- Local reproduction fails with the shipped beta.5 worker and passes with the
  corrected worker, including independently decoded pictures and audio timing.
  Actual Pi conversion and saved Home timeline playback remain physical
  acceptance checks after the registry upgrade; issue #109 remains open.
- No new configuration, persistent-state migration, dependency or native-pin
  change. Live viewing and per-camera Home recording accessories retain their
  existing paths. Update through Homebridge and restart the Blink child bridge.

## [1.1.0-beta.5] - 2026-11-15

### Fixed
- Match saved Blink USB clips whose catalog camera names use the observed
  compacted full-name representation, so they can reach their respective existing
  Home camera accessories' HomeKit Secure Video recording delegates.
- Reject ambiguous raw/compacted name mappings across all discovered cameras in
  the same account/network/Sync Module, including cameras excluded from HSV.
  Preserve exact-name behavior, timestamp limits and consumed-clip safeguards.

### Acceptance notes
- Local tests verify two distinct clips through their own camera recording
  delegates, including final packets and acknowledgements. Provider downloads
  and media preparation in those regressions are synthetic; physical Home/iCloud
  saved-timeline acceptance remains a separate check after installation.
- This release adds no replay camera, configuration key, state migration or
  dependency/native-pin change. Enable the camera's existing HSV policy in the
  plugin and Stream & Allow Recording in Apple Home for recording delivery.

## [1.1.0-beta.4] - 2026-11-13

### Fixed
- Require manual review of unresolved camera aliases before automatic migration
  changes configuration, preserving overrides and recording intent.
- Keep refused and unconfirmed Early Notification writes out of automatic
  restoration, including after failed cleanup and restart.
- Opening settings, connection tests and discovery no longer stage unchanged
  configuration or show a false unsaved-changes alert. Real edits, reverts and
  authentication recovery retain their existing save behavior.
- Confirm Early Notification changes with bounded GET readback under the existing
  deadline. Resolve conflicts only when a fresh read confirms the desired value;
  never replay the setting POST. Preserve original-preference ownership and
  identify failures with sanitized camera context and bounded reason categories.
- Preserve configuration access permissions and ownership during migration while
  keeping exact-byte backups private, including group-readable Homebridge configs.

### Changed
- Persist pending versus confirmed-owned Early Notification changes explicitly.
  Only a confirmed-owned change can authorize automatic restoration.
- Migrate legacy settings once during supported POSIX installation: convert and
  remove legacy keys in the saved config using the guarded, atomic converter.
  Already-canonical files remain unchanged without another backup.
- Remove in-memory legacy interpretation and editor migration compatibility paths.
  Runtime and settings now accept canonical values only. Opening settings is read-only.

### Upgrade notes
- The private Early Notification journal upgrades once to version 3 at the first
  account-scoped startup, retaining a private backup. Legacy originals are kept
  as unverified pending entries and require manual review before that camera's
  preference is managed again. Other Blink work remains available; see the
  journal review and recovery procedure in the migration guide.
- Close settings editors before installation. Install this exact registry version,
  restart the Blink child bridge, then reopen settings. The installer uses the
  explicit `UIX_STORAGE_PATH` supplied by the installer; without it, migration
  requires the documented explicit command. It does not infer storage from package
  locations, scan other storage locations or contact Blink. Source checkout
  dependency installs skip migration even when a storage-path environment is inherited.
- If lifecycle scripts are disabled or storage cannot be identified, run the
  documented explicit preview/apply migration before starting with legacy keys.
  Windows keeps config untouched and requires manual canonical JSON conversion;
  the guarded file converter uses POSIX ownership and file semantics.
- See [configuration migration](docs/native-recording-config-migration.md) for
  conversion, backup and rollback instructions. Physical upgrade and Home/iCloud
  acceptance remain separate from source and installed-package qualification.

## [1.1.0-beta.3] - 2026-11-13

### Changed
- Log push receipts, decoded motion and explicit HomeKit Secure Video suppression
  reasons by default, followed by camera-scoped acquisition and delivery handoffs.
- Distinguish prepared clip offers, Home requests, finite transfer completion and
  transport acknowledgement. Clips use each real camera's recording delegate;
  these receipts do not prove iCloud retention or convert saved footage to live video.
- Remove repetitive snapshot/cache messages, valid-token preflight chatter,
  duplicate OAuth receipts and small authentication-file scan progress reports.

### Fixed
- Redact contiguous and hyphenated camera serial tokens from new lifecycle logs,
  remove control characters and bound camera labels without logging push payloads.
- Keep snapshot callbacks and recording ownership unaffected by logging failures;
  report motion-publication failures as warnings.
- Reuse canonical OAuth URL redaction and preserve actionable authentication,
  media and persistence errors without restoring full Blink state dumps.

### Upgrade notes
- Install this exact beta through Homebridge package management and restart the
  Blink child bridge. No configuration migration is required for these changes.
- A retained standalone "Blink Clip Replay Test" accessory is outside the plugin;
  remove its old pairing in Home. The plugin exposes recordings on real cameras.
- Registry publication does not establish physical Home delivery or iCloud
  retention. The maintainer performs Pi installation and acceptance separately.

## [1.1.0-beta.2] - 2026-11-13

### Changed
- Test stored Blink sign-in once when settings opens; show a green check or red X,
  retain manual retries, and bound concurrent connection tests without saving config.
- Coalesce pending connection tests across UI retries and provide a precise JSON
  Config repair path for malformed saved settings without changing their values.
- Keep sign-in and verification available for migration-only drafts when saved
  feed limits require authenticated discovery; unrelated unsaved edits still block
  account actions.
- Replace lengthy field descriptions with accessible information help; highlight
  unsaved changes, group temperature with motion sensors, clarify status refresh
  versus saved-clip retries, and display clip-cache limits in MiB while retaining bytes.
- Replace the negative Early Notification control with Force on, Force off and
  Leave unchanged, including inherited module/camera choices. Migrate old values
  without changing their meaning; preserve original preferences in a versioned
  private journal and respect manual Blink changes during restoration.

### Removed
- Ongoing HomeKit characteristic/event audit tracing and HTTP/OAuth header,
  body and provider-response dumps. Actionable errors and bounded diagnostics remain.

### Upgrade notes
- Review and Save the migrated settings, then restart the Blink child bridge.
  Snapshot expiry remains disabled while persistent snapshot caching is enabled.
- Before downgrading, reconcile managed camera preferences and preserve private
  backups; older betas cannot interpret the new mode key or version 2 originals.
  See [migration and rollback](docs/native-recording-config-migration.md).
- Registry publication does not establish Pi installation or physical HomeKit
  acceptance; the maintainer performs those checks separately.

## [1.1.0-beta.1] - 2026-11-12

### Changed
- Add inherited plugin, Sync Module and camera Early Notification controls,
  including unset/inherit and explicit false overrides. Preserve original Blink
  preferences and restore them when management ends while respecting manual changes.
- Permit one immediate exact-timestamp clip lookup after Early Notification is
  confirmed off, retaining ordinary delayed fallback and its retry budget.
- Replace indefinite local operation vetoes with fixed leases of at most two
  minutes. Retain expired outcomes as uncertain history, allow fresh distinct
  actions, and prevent late callbacks from replacing newer ownership.
- Keep arm/disarm and other controls available with warned in-memory ownership
  during recording-journal faults. Classify proven connection-establishment
  failures as unstarted rather than leaving a permanent Live View reservation.
- Publish refreshed tokens and account identity only after their save succeeds,
  preventing failed auth persistence from cancelling valid recording work.
  Keep request IDs and regional routing consistent with committed auth, and
  reject outdated account-discovery responses.
- Fence local recording offers and streams against account-scope changes during
  preparation or playback, preserving permission through unrelated storage faults.
- Restore valid push-receiver identities whose P-256 private key omits leading
  zero padding, avoiding intermittent rejection of generated cached credentials.
- Show canonical validation paths and blocking status in the settings editor.

### Upgrade and limits
- Back up private Homebridge configuration, auth and recording state before
  updating. Legacy owners without deadlines become advisory automatically;
  no manual state deletion or standalone Blink diagnostic helper is needed.
- New native abandonment receipts require this corrected reader. Older betas
  may reject them; retain the pre-update state backup for a reviewed rollback.
- Local abandonment does not prove a remote operation ended. Blink may still
  refuse a fresh request while remote work remains active. Recording degrades
  during genuine storage faults; unpersisted control history can be lost if
  the process exits during such a fault.
- Publish on the beta channel without moving stable latest. Pi installation,
  live preference mutation and retained Home playback remain operator validation.

## [1.1.0-beta.0] - 2026-11-09

### Changed
- Replace continuous HomeKit recording capture and cloud-media motion polling
  with a plugin-owned push receiver and delayed retrieval of completed native
  Blink USB motion clips. Motion exposure and per-camera HomeKit recording each
  activate the shared subscription; idle recording prepares no USB catalogs.
- Name public motion sensors `<camera name> Motion Detected` while preserving
  their HomeKit service identity. Public motion reports independently from the
  internal recording trigger, which is raised after finite local media is ready.
- Schedule independent ready FIFO jobs with configurable delay, missing-clip
  retries, catalog cooldown and bounded local resources. Match canonical camera
  identities and offset-bearing capture timestamps rather than guessing URL
  filenames. Preserve unresolved remote ownership through timeout and restart.
- Prepare completed private MP4 files with the packaged codec worker and offer
  finite fMP4 recordings under plugin audio and Home camera/recording/audio
  permissions. Explicit live viewing retains the existing secure transport
  and capacity controls.
- Automatic snapshots for recording cameras read existing thumbnails; explicit
  manual refresh can request a capture. No video, image or other data file is
  uploaded to Blink. Normal control and workflow metadata POSTs remain supported.

### Upgrade
- Use global/per-camera `exposeMotionDetected`, per-camera `homeKitSecureVideo`
  and `nativeRecording` timing/resource settings. Preview the explicit one-off
  native-recording configuration migration; application preserves exact original
  bytes in a private backup. The live-view `syncModuleFeedLimits` setting remains
  valid and is preserved.
- Retain the current settings editor, temperature sensors, arm/disarm intent
  handling, verified native packaging, destination checks and hosted sign-in.
  A valid existing Blink session can register the new receiver without signing
  in again. Firebase administration and copied phone/tablet tokens are not needed.
- Require Node.js 20.3+ in the 20.x line; support 22, 24 and 26. Native protocol 4
  packages require newly built, hash-bound workers and corresponding source for
  every supported target; previous native artifacts are refused.

### Beta evidence and limits
- Publish this prerelease on the `beta` channel, preserving stable `latest`.
  Registry publication does not install it on Homebridge; installation remains
  operator-owned.
- An owned receiver received authenticated real native motion events using one
  Blink registration POST and no camera/Sync Module commands. Source tests and
  component delivery do not establish a saved native USB clip or Home retention.
- Full installed Pi operation, continued native recording, Home-hub requests,
  retained playback and policy/recovery acceptance remain unverified. This beta
  uses a delayed offer; it does not claim pre-event capture or arbitrary historic
  insertion into Home's recording timeline. The original persistent USB recording
  lock's cause remains unproven.

## [1.0.0-beta3] - 2026-11-02

### Fixed
- Ignore missing, nonstring or blank camera identifiers when resolving camera
  selections and settings overrides. An orphaned settings row can no longer
  override inherited settings for a camera without a serial number.
- Preserve existing saved rows and valid camera identifiers. Invalid rows still
  need to be removed or completed before Homebridge can save the configuration;
  they do not define plugin or Sync Module defaults.

## [1.0.0-beta2] - 2026-11-02

### Changed
- Replace the stacked account and settings forms with five task sections:
  Overview & connection, Cameras in Home, HomeKit recording, Live viewing &
  sound, and Advanced & troubleshooting.
- Choose discovered cameras and Blink systems, edit per-camera names and
  inherited settings, and retain selections and incomplete edits across
  navigation or discovery failures. Keep one validated draft until Homebridge
  Save; precise numeric settings use exact inputs.
- Remove the four-camera HomeKit recording selection limit. Derive global
  upstream feed capacity from the known, included camera count, and expose
  independent feed limits for actual Sync Modules under Cameras in Home.
  Live viewing and recording share one upstream feed per camera; pending and
  retiring feeds retain their capacity until owned cleanup completes.

### Fixed
- Reserve a captured configuration throughout immediate account actions so
  asynchronous sign-in, lock or unlock operations cannot save unrelated edits.
- Match qualified camera identities exclusively across recording, exclusions
  and overrides, including devices or systems whose names resemble another
  camera's identifier. Preserve and expose unavailable saved system exclusions.
- Separate initialization, connection and discovery failures, preserve saved
  choices on discovery failure, and explain which controls govern Blink clip
  polling, live viewing, background buffering, audio and Home recording.

### Upgrade and beta acceptance
- Install the exact registry beta through Homebridge package management. Keep
  HomeKit pairing and accessory persistence. Existing settings remain available;
  Save and restart the Blink child bridge to apply changes.
- A Sync Module limit uses its discovered Blink-system association, not proof
  of a physical video path. Ambiguous associations require resolution before an
  explicit limit can be saved. Blink can impose lower limits than local capacity.
  The separate per-camera HomeKit viewer limit and fixed recording-memory and
  worker-resource bounds remain in place.
- Recording stays opt-in. Continuous capture increases battery and network use;
  provider interruptions can leave gaps. Synthetic and local browser checks do
  not establish physical all-camera concurrency or saved iCloud clips. Apple
  Home recording permission, motion-to-recording and playback remain operator
  acceptance steps after installation; publication does not install on the Pi.

## [1.0.0-beta1] - 2026-11-01

### Added
- Opt-in HomeKit Secure Video recording with a four-second, memory-only prebuffer,
  H.264 video and optional AAC-LC audio. Select cameras with `hksvCameras`, then
  enable recording in Apple Home after installation.
- Share one Blink feed per camera between HomeKit live viewers and recording.
  Retain complete recording fragments with explicit per-camera and shared memory
  limits; report discontinuities and overflow instead of silently losing footage.
- Detect motion from the recording worker's decoded video while its prebuffer is
  ready. Respect confirmed Blink arming and camera motion settings, with bounded
  scene analysis that rejects uniform exposure changes and isolated noise.
  HSV motion does not require delayed Blink cloud-clip polling.
- Respect HomeKit camera, recording and audio permissions. Revocation, camera
  unavailability and shutdown stop capture and erase retained recording buffers.
- Add privacy-preserving HomeKit request and state audit logging, including
  motion, doorbell, snapshot and streaming outcomes without media capabilities,
  pairing identifiers or footage in logs.

### Native media and release
- Add private worker protocol 3 for complete fragmented MP4 initialization and
  media segments. Reject incompatible worker manifests before launch and require
  newly built, hash-bound native artifacts for every supported target.
- Validate recording timestamp continuity, keyframe boundaries and audio
  coverage. Withhold incomplete fragments and fail explicitly on source resets,
  missing audio, stalled consumers or resource exhaustion.
- Publish the exact `1.0.0-beta1` version on the `beta` dist-tag. The stable
  `latest` channel remains unchanged.

### Beta acceptance and installation
- Recording remains off by default. Continuous Blink capture increases battery,
  network and encoding load, and provider session endings can leave gaps while
  the buffer warms again. Buffering cannot restore media never sent by Blink.
- Local native decoding, HAP negotiation, permission, buffering and ownership
  tests provide development evidence. Physical motion-to-Home-hub-to-iCloud
  recording and playback remain operator acceptance steps after installation.
- Install the exact registry beta through Homebridge package management. Existing
  HomeKit pairing and accessory persistence must be retained. Follow
  `docs/RELEASE.md` and the HomeKit Secure Video section of the README; no Pi
  installation or configuration change is included in publication.

## [0.11.0-beta.0] - 2026-10-25

### Added
- Expose optional HomeKit temperature sensors for traditional Blink cameras that report temperature. The global `exposeTemperature` setting defaults to false; existing per-device overrides can enable or disable it for individual cameras.
- Read the camera's cached configuration temperature in Fahrenheit and convert it to Celsius for HomeKit. Enabled cameras add at most one bounded metadata read per normal state poll; HomeKit reads do not contact Blink or wake/calibrate the camera.
- Keep temperature faults local, wait for valid metadata before adding a sensor, reuse restored sensors, and report missing, invalid or offline readings as unavailable rather than inventing a value. Owl/Mini and doorbell temperature are not supported.

### Fixed
- Preserve the latest unresolved network arm/disarm target on HomeKit reads through older command completion and queue expiration. Current security state and motion reads still report confirmed device state; reconciliation or an explicit already-confirmed replacement resolves the intent without replaying a command. This prepares the source correction for issue #48; immutable registry delivery remains pending.

### Secure media implementation
- Replace the media CLI with a pinned private-pipe codec worker, parent-owned TLS and separate generation-owned SRTP sockets. Bound codec input/output, preserve shared A/V timing, and retain reservations until actual closure.
- Admit only verified IMMIS and the source-backed RTSPS TCP-interleaved subset; reject redirects, secondary authorities and UDP transport.
- Supply an explicit configuration migrator that backs up locally before removing retired CLI controls and mapping AAC-ELD to Opus.

### Development tooling
- Validate complete pull-request and push commit ranges with pinned commitlint 20.5.3. Generated dependency-update messages with long URLs now pass the upstream URL exception; malformed subjects and oversized non-URL prose remain rejected.
- Update the pinned Python setup action to 7.1.0 for native prototype validation.
- Update the development-only URI parser to fast-uri 3.1.9, addressing its URI parsing and normalization advisories.

### Beta scope and acceptance
- Publication is blocked by the maintainer's 25 October decision until F05 and F06 are both fixed and their closure criteria verified. The prepared version and passing source tests do not authorize publication while this hold remains active.
- This minor beta includes the reviewed runtime changes in PR #86 and supersedes the unpublished 0.10.1-beta.0 preparation. Temperature sensing is opt-in. Secure media replaces the external FFmpeg executable and requires explicit migration of retired settings; see the [upgrade guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/streaming.md#upgrade-configuration).
- F05/F06 closure remains gated on the final native distribution, integrated secret/connection checks and independent review. The private worker removes media CLI arguments, and the parent enforces the admitted RTSPS subset without a fallback. Opus, PCMA and PCMU replace the former AAC-ELD offer; hardware encoder selection is removed. Talkback remains disabled. The 0.10.0 stable-specific risk disposition does not apply to this beta.
- Follow the [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) for exact-registry installation and beta acceptance. Local and hosted tests cover target-state regressions, metadata conversion, sensor lifecycle and fault isolation; they do not establish physical temperature accuracy, Home display, hosted sign-in, offline/recovery behavior or natural token-refresh acceptance for this beta. No Homebridge installation, restart or pairing is included in publication.

## [0.10.0] - 2026-10-23

### Added
- Device-prefixed accessory names that preserve distinct Home-assigned labels.
- System-wide automatic, 720p/15, 640×360/15 and 1080p/30 output profiles; per-camera input quality and observed source metadata; optional lower-CPU software encoding.
- Connection status/retry accessories, bounded diagnostics and an interface that follows the parent Homebridge theme.

### Fixed
- Harden vendor response consumption, identifiers, IMMIS framing/private transport, session generation ownership, cancellation, bounded cleanup and trusted diagnostic reproduction.
- Correct IMMIS vendor TLS trust, command polling/retirement and STOP/reopen behavior while retaining certificate, destination and resource checks.
- Match HomeKit audio offers to actual executable capabilities, invalidate stale offers and preserve negotiated codec packaging. Format RTP SSRC arguments for signed/unsigned muxers without losing identity bits.
- Save configuration through the current Homebridge configuration owner and reduce repetitive debug output.

### Upgrade and acceptance
- Promote the accepted RC.19 runtime without implementation or dependency changes. Installed acceptance established smooth live video/audio on two cameras, STOP/reopen, fresh snapshots with automatic reset, unsigned SSRC operation and six natural refreshes. This is bounded evidence, not universal device or performance certification.
- Use the Homebridge-native registry upgrade workflow. Keep the selected FFmpeg executable and settings; installation and configuration remain operator-owned.
- Documentation is centralized, uses generic examples and corrects the limitation that automatic doorbell-ring ingestion is not implemented. The Doorbell service alone does not establish ring delivery.

### Known security limitations
- F05/F06 remain open: FFmpeg process arguments can contain media secrets, and complete RTSP secondary/control/redirect destination enforcement is unproved. The disclosed residual risks are accepted specifically for stable 0.10.0; retained TLS/destination/resource/diagnostic controls remain mandatory.
- The native worker is a development prototype, not enabled in the npm runtime. No complete security-hardening, OS sandbox or five-target native-distribution claim is made. Talkback remains disabled.
- See the [streaming guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/streaming.md), [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) and [finding ledger](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/plans/security-hardening.md) for acceptance and remaining work.

## [0.10.0-rc.19] - 2026-10-22

### Fixed
- Match video and audio SSRC arguments to the selected FFmpeg executable's actual signed/unsigned RTP option, preserving the complete 32-bit stream identifier. Prevent negative-SSRC startup failures with the selected Homebrew binary without breaking the bundled signed muxer.
- Extend existing startup capability checks, including manual video encoders. Use bounded help output instead of a version guess; leave core discovery/accessories available while disabling live streaming for an unverified RTP contract. No new saved setting or binary replacement is required.

### Acceptance and limitations
- Boundary regressions and real synthetic RTP packet checks pass with signed/unsigned local binaries and the unchanged Pi Homebrew binary, including the observed failing identifiers. These do not prove physical Home playback, smoothness or CPU savings.
- Subsequent installed-RC acceptance confirmed smooth live video and audible audio on two test cameras, STOP/reopen, fresh snapshots with automatic switch reset, and six natural token refreshes on the unchanged runtime. High-bit video/audio SSRC values were accepted by the selected FFmpeg binary. See the [hardening ledger](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/plans/security-hardening.md) for the dated acceptance disposition; this does not establish universal device compatibility or CPU savings.
- F05/F06 remain open under the disclosed stable-release residual-risk disposition. This entry does not claim stable publication, secure native-worker integration or comprehensive security closure. Host configuration and installation remain operator-owned.

## [0.10.0-rc.18] - 2026-10-22

### Fixed
- Notify HomeKit through HAP's normal configuration-update mechanism when a camera's advertised audio capabilities change, including AAC-ELD to Opus after an operator changes FFmpeg. Fingerprint the actual audio offer in public characteristic metadata because HAP excludes characteristic values from its configuration hash.
- Preserve accessory, stream and pairing identities; unchanged offers do not cause repeated configuration updates. Unsupported AAC-ELD requests still fail before vendor media allocation rather than receiving substituted Opus payloads.

### Acceptance and limitations
- Real-HAP restoration and post-publication advertisement regressions pass, including the Pi's installed HAP version in an isolated in-memory probe. This corrects a reproduced invalidation defect; it does not prove that controller caching caused every physical startup failure.
- Keep the operator-managed Homebrew FFmpeg binary and configuration. Operator installation and fresh live video/audio, STOP/reopen and snapshot/reset acceptance remain required. Issue #52 and F05/F06 remain open; no Pi configuration, installation or pairing changes are included.

## [0.10.0-rc.17] - 2026-10-20

### Fixed
- Follow Homebridge's configured light/dark theme and accent in the custom configuration UI. Use the injected host styles for controls, panels and alerts instead of Bootstrap's default palette variables; keep helper text and debug output readable in dark mode.
- Authentication, settings handlers and control identities are unchanged. No streaming runtime or quality changes are included.

### Acceptance and limitations
- Isolated Brave previews use the actual Homebridge stylesheet and synthetic account data, checked in light/dark orange and teal themes. Installed UI acceptance still requires operator upgrade. RC.16 streaming acceptance and issue #52 remain pending; F05/F06 remain open. No Pi configuration or installation changes are performed.

## [0.10.0-rc.16] - 2026-10-20

### Fixed
- Reduce video to the effective output frame rate before scaling and padding, avoiding unnecessary conversion work for 15-fps profiles. Keep current quality defaults, negotiated geometry, bitrate limits and audio packaging.
- Cooperatively retire authenticated IMMIS sessions with the official client termination exchange before closing transport. Wait at most one second for a termination response, then force bounded local teardown; retain port/session ownership until actual closure. Fatal failures still stop immediately.
- Do not send experimental talkback controls when stopping one-way video/audio streams. Emit bounded, secret-free transport-retirement outcomes alongside the existing remote-command receipts.

### Development tooling
- Initialize the operator-approved A Team project roster using pinned official definitions and compiler, preserving existing instructions and hooks. Tooling files are excluded from the npm package.

### Acceptance and limitations
- The early filter only drops excess frames; slower or variable-rate sources are not duplicated before scaling. Synthetic count/timing tests do not establish Pi CPU savings or smoothness. The official native client proves the termination protocol mismatch, but the exact provider-side reason for the RC.15 disconnects is not observable from retained logs.
- Operator installation and fresh physical live video/audio, smoothness, STOP/reopen, snapshot and runtime-observation acceptance remain required. Issue #52 and F05/F06 remain open. No Pi configuration, installation or restart changes are included.

## [0.10.0-rc.15] - 2026-10-19

### Fixed
- Wait for previous command retirement and cancelled in-flight allocations, including late cleanup, before reopening the same camera. Cancel or fail startup after a bounded four-second wait rather than overlap an outstanding cleanup; local STOP and independent five-second remote cleanup remain bounded.
- Accept bodyless successful command-completion responses as declared by Blink's Android API, retain response byte limits, and disable ambiguous server-error replay for completion POSTs.
- Retry transient HTTP 406 once for read-only GET requests, with cancellation and caller deadlines retained. Never replay live-view POSTs on 406 or ambiguous server errors; existing failure cooldown remains.
- Emit a finite budget of secret-free command-retirement outcomes, distinguishing acknowledgement, missing command and failed cleanup.

### Acceptance and limitations
- A STOP/reopen race and bodyless-response failure are reproduced locally. Actual read-only command probes alternated between HTTP 200 JSON and HTTP 406 HTML with unchanged routing/authentication; the provider's internal reason is unavailable. These changes do not claim elimination of all provider refusals.
- Operator installation and new physical STOP/reopen, video/audio, snapshot and runtime-observation acceptance remain required. One test device was unavailable because of depleted batteries. Issue #52 and F05/F06 remain open. No Pi configuration or installation changes are performed.

## [0.10.0-rc.14] - 2026-10-18

### Fixed
- Identify camera, doorbell and Mini/Owl motion controls, motion sensors and snapshot-refresh switches by their assigned device name and purpose, including configured name overrides. Give network security controls a purpose-labelled name.
- Update existing service labels and Configured Name without changing accessory identities or service subtypes. Reserve space for the purpose when names reach HomeKit's length limit and register configured labels without HAP warnings.

### Acceptance and limitations
- Home may retain user-assigned or cached labels independently. No pairing reset is required. Names assigned only in Home are not available as prefixes for the plugin's other services; use plugin device-name overrides for consistent prefixes.
- RC.14 requires operator installation and physical Home acceptance. A battery-powered test device had unresolved media startup after replacement; depleted-battery evidence alone does not establish a plugin regression. Issue #52 and F05/F06 remain open. No Pi configuration or installation changes are included.

## [0.10.0-rc.13] - 2026-10-12

### Fixed
- Accept same-resolution 30-fps selections for the optional 720p/15 and 360p/15 profiles, while keeping their actual encoding ceiling at 15 fps. Preserve selected dimensions and reject unknown formats before vendor media work.
- Distinguish requested and effective frame rates and bound repeated preparation/rejection diagnostics. Retain existing session ownership, audio packaging, TLS and transport limits.

### Acceptance and limitations
- RC.12's saved 720p/15 setting and exact installed artifact were verified, but live playback failed with repeated PREPARE receipts and no accepted output/encoder evidence. Strict frame-rate rejection is reproduced locally; the original selected request is absent from historical logs, so that historical cause remains qualified.
- Both RC.12 manual snapshots and automatic switch resets passed. RC.13 still requires operator installation, live video/audio and smoothness, STOP/reopen, snapshots and a fresh observation window. Issue #52 and F05/F06 remain open. No Pi configuration or installation changes are performed.

## [0.10.0-rc.12] - 2026-10-12

### Fixed
- Preserve newer schema-form quality edits when an asynchronous authentication or settings action receives an older configuration snapshot. Keep other settings and configuration blocks intact, and expose per-camera input quality in the form layout.
- Clarify that Homebridge's Save button persists form edits. The exact cause of RC.11's missing saved output setting cannot be established from logs; a delayed-read overwrite is now reproduced and guarded.
- Bound FFmpeg/IMMIS diagnostics, omit packet/NAL traces, retain reserved error reporting and suppression receipts, and continue source-video observation independently of log limits.

### Acceptance and limitations
- RC.11's captured output was 30 fps, not the reported 720p/15 profile. One interruption overlapped a host reboot; another device’s manual snapshot failed a provider network request. These observations do not establish a new codec or Wi-Fi root cause.
- Operator installation and configuration, physical video/audio/smoothness, snapshots, STOP/reopen and [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) remain required. Issue #52 and F05/F06 remain open. No live Pi configuration or installation is performed by this release.

## [0.10.0-rc.11] - 2026-10-12

### Added
- System-wide optional 720p/15, 640×360/15 and 1080p/30 HomeKit output profiles; preserve current quality by default. Retain mandatory low-resolution fallback and honor negotiated format exactly.
- Per-camera Automatic/Saver/Standard/Best input quality. Automatic preserves current Blink settings and remembers first observed source quality and actual dimensions/frame rate in accessory cache. Explicit changes are confirmed before streaming and also affect Blink recordings.
- Conventional and square 2K input conversion with aspect-preserving scaling/padding; audio conversion and negotiated RTP/SRTP packaging remain independent of video quality.

### Acceptance and limitations
- Actual FFmpeg tests cover both 2K input shapes through all three output profiles with Opus/AAC-ELD. Configuration, no-replay, cancellation, cache persistence and HAP advertisement regressions pass. Synthetic evidence does not prove Pi CPU savings or physical 2K-camera/provider acceptance.
- Installed RC.10 video/audio works but the operator reports stutter. This release requires operator installation, fresh physical quality testing and a new observation window. No live host configuration is changed by publication. Issue #52 and F05/F06 remain open.

## [0.10.0-rc.10] - 2026-10-12

### Fixed
- Bound IMMIS MPEG-TS input analysis to one second of media timestamps so short multi-audio bursts can start video/audio before the producer closes. Preserve retained keyframes and existing byte/drain limits.
- Reset the manual snapshot switch after HomeKit commits its write, preventing successful refreshes from leaving the switch On. Capture deadlines, coalescing and failure reporting remain unchanged.

### Acceptance and limitations
- Open-pipe synthetic startup tests exercise short three-stream bursts and fragmented delivery; installed HAP tests exercise the actual write commit. These do not establish physical playback.
- Operator installation, fresh Home video/audio, STOP/reopen, automatic snapshot reset and [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) remain required. Issue #52 and F05/F06 remain open.

## [0.10.0-rc.9] - 2026-10-12

### Fixed
- Pause IMMIS input when the private FFmpeg child applies backpressure, then drain retained frames in order before resuming. Existing byte ceilings and the two-second stalled-consumer deadline remain enforced.
- Send the initial vendor keep-alive immediately after verified authentication, and stop sending fabricated zero presentation statistics.
- Poll liveview command status immediately, then use the provider polling interval rather than its Continue-button timer. Polling remains serialized and generation-owned.
- Add bounded authentication-accepted and first-media receipts to distinguish transport startup from actual source media.

### Acceptance and limitations
- Real-provider metadata probes demonstrate sustained source media; local regressions cover pacing, stalled children, replacement and STOP. These do not establish Home video/audio or Pi CPU savings.
- Installation remains operator-owned. A fresh RC observation window and physical Home acceptance are required. Issue #52 and security findings F05/F06 remain open.

## [0.10.0-rc.8] - 2026-10-11

### Fixed

- Authenticate IMMIS servers using the official Blink app's vendor certificate anchors, scoped to IMMIS alongside Node bundled public roots. The provider's self-signed certificate was rejected by default trust. Certificate/hostname verification, public destination admission and bounded connection/cleanup controls remain mandatory.
- Report bounded TLS rejection reasons without exposing endpoint addresses, raw errors or session credentials.

### Acceptance

- A current strict provider handshake verifies the peer with the source-backed anchors. This proves TLS authentication, not Home video/audio playback. Fresh installed Home video/audio, STOP/reopen, manual snapshots and [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) remain required.
- No Pi installation, restart, configuration or global trust changes. F05/F06 remain open; no comprehensive security-resolution claim.

## [0.10.0-rc.7] - 2026-10-11

### Fixed

- Set AAC-ELD global codec headers in both capability probes and live RTP output. Probe a bounded dummy tone at 16/24 kHz; short silence did not reliably flush RTP packets.
- Offer AAC-ELD and Opus together only after verified AAC-ELD RTP output, preserving configured preference. Reject unsupported audio selections before remote liveview allocation, without substituting another codec into the negotiated payload.

### Installation and acceptance

- Retain the operator-managed FFmpeg executable and configuration. The pinned Homebridge FFmpeg package is development/CI test tooling only; this plugin does not install a runtime encoder or change host settings.
- Flush AAC access units individually rather than batching about 384 ms of audio. Synthetic tests authenticate/decrypt dummy SRTP and verify single-AU framing at both advertised sample rates.
- Actual Pi video/audio, STOP/reopen, manual snapshots and [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) remain required. Synthetic AAC-ELD/Opus RTP tests do not establish physical playback or Pi CPU savings. F05/F06 remain open; no comprehensive security-resolution claim.

## [0.10.0-rc.6] - 2026-10-10

### Added

- Optional Low CPU software encoding preset (`softwareEncodingPreset: ultrafast`); retain the existing balanced `veryfast` default. The tradeoff is lower compression efficiency and potentially reduced picture quality at the same bitrate.

### Fixed

- Start IMMIS media from the liveview response rather than waiting for terminal command completion; keep command monitoring serialized and independent of media connection startup.
- Preserve the initial MPEG-TS video keyframe instead of discarding probed frames; enforce video VBV maximum bitrate.
- Honor negotiated Opus packet duration and use lower Opus complexity with Low CPU. Advertise AAC-ELD only after successful encoding/RTP capability checks; otherwise advertise Opus.
- Suppress FFmpeg option-parsing diagnostics that contain SRTP key parameters, including fragmented and final-buffer records.

### Acceptance

- The known startup gate and diagnostic exposure have regression coverage. Physical live video/audio, STOP/reopen and manual snapshot acceptance remain required on the installed candidate.
- F05/F06 remain open. This release does not remove secret-bearing FFmpeg argv or establish complete RTSP destination enforcement. Operator installation starts a fresh observation window.

## [0.10.0-rc.5] - 2026-10-08

### Fixed

- Support provider IMMIS public IPv4 destinations on port 443 with the official
  vendor TLS identity. Certificate verification and private-address refusal remain
  mandatory; IPv6 literal destinations remain unavailable pending contract proof.
- Bound repeated failed streaming starts with a 30-second per-camera backoff,
  preventing immediate Home retries from flooding liveview requests.
- Log secret-free token-refresh completion after successful token capture and
  storage, distinguishing expiry/proactive refresh from requested refresh.
- Correct the host placeholder in the Homebridge HTTP example.

### Acceptance and remaining gates

- Corrects the destination-admission failure reproduced during RC.4 Home tests.
  Current provider TLS, live video/audio, STOP/reopen and manual refresh require
  verification after installation; local tests do not establish physical parity.
- F05/F06 remain open. No native worker runtime cutover or complete RTSP authority
  claim is made. RC promotion follows the [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md), including physical
  acceptance, refresh evidence and security disposition. Installation remains operator-owned.

## [0.10.0-rc.4] - 2026-10-03

### Fixed

- Admit IMMIS upstream connections only for the checked Blink hostname family,
  TLS port 443 and public resolved addresses. Pin the actual connection address
  while preserving hostname verification, including reconnects and cancellation.
- Enforce IMMIS certificate verification even when old configuration requests
  a bypass; remove the bypass control from the settings UI.
- Bound actual pending DNS work across streams and outage diagnostics, retaining
  admission until the underlying resolver settles after a timeout or STOP.
- Export one frozen evidence snapshot so concurrent collector appends cannot
  exceed its admitted byte reservation or change reproduction inputs.
- Integrate pinned checkout, setup-node and Codecov action updates, with native
  source-build and private-IPC prototype checks in the existing test workflow.

### Development and remaining gates

- Add an isolated C11 codec/SRTP worker and private parent-client prototype with
  signed/pinned source inputs, bounded pipes, audio decoding and published SRTP
  vector tests. The worker is not enabled or distributed in the npm runtime.
- **F05 remains open:** current streaming still passes SRTP parameters through
  FFmpeg process arguments. **F06 remains open:** complete RTSP destination
  enforcement, provider-host calibration and native runtime cutover remain gates.
  This RC does not claim comprehensive security closure.
- AAC-ELD native encoding, five-target clean-host artifacts, configuration
  migration and physical HomeKit/provider parity remain unverified. Unsupported
  talkback stays disabled. A refused IMMIS endpoint stops that stream safely.
- Install through Homebridge only after reviewing these limitations. This runtime
  change requires renewed [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md). No live-device installation is part of this delivery.

## [0.10.0-rc.3] - 2026-10-03

### Fixed

- Read OAuth, API and thumbnail responses within byte, deadline and concurrency
  limits; reject malformed resource identifiers before authenticated requests.
- Own stream preparation, cancellation and retirement across asynchronous startup;
  retain reservations until child, transport and recording closure is confirmed.
- Feed IMMIS media through private child stdin rather than a local TCP listener;
  bound framing, output queues, talkback input and debug recording budgets.
- Bind OAuth diagnostic traffic to the trusted origin and reproduce evidence with
  trusted installed normalization code instead of executable bundle contents.
- Report fixed security counters through outage diagnostics and support npm 12
  package-verification output without changing the immutable publication workflow.

### Known limitations and acceptance

- F05 remains open: current FFmpeg execution places SRTP parameters in process
  arguments. F06 remains open: complete upstream media destination enforcement
  requires revised architecture; the proposed public-libav RTSP hook failed its
  feasibility gate. This is staged hardening, not comprehensive security closure.
- Secure native media worker, five-platform native artifacts and configuration
  migration are not included. Unsupported talkback remains disabled.
- Physical video/audio parity, provider-valid traffic calibration and resource/
  latency measurements remain acceptance gates. This runtime change requires renewed
  [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md).

## [0.10.0-rc.2] - 2026-10-02

### Fixed

- Coordinate thumbnail capture with motion and network commands through command
  completion, reconcile motion conflicts against fresh state, and preserve the
  command queue after failures and expired requests.
- Bound HomeKit writes and snapshot responses to 12 seconds, return defined
  HomeKit errors, and preserve confirmed state and manual snapshot caching.
- Retry one transient homescreen transport failure within a bounded polling
  cycle, confirm outages after three failed cycles, and share automatic/manual
  recovery without rebuilding accessories.
- Keep the connection monitor active during cloud outages and distinguish
  completed captures, existing-image fallbacks, and cache age in diagnostics.

### Upgrade notes and acceptance

- Existing accessory identities, configuration, and persistent snapshot cache
  behavior are retained. Enable Apple Home sensor activity notifications on each
  device; use the existing Retry Blink Connection switch to retry. Dismissing
  a notification leaves automatic recovery running.
- Physical notification delivery, concurrent camera operations, and runtime
  recovery remain acceptance gates. This runtime fix requires renewed
  [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md). Historical transport outage cause remains unresolved.

## [0.10.0-rc.1] - 2026-09-28

### Added

- Report safe network failure categories, native error codes, destination
  hostnames, and elapsed request time to help distinguish DNS, connection,
  timeout, TLS, and socket failures without logging credentials or URL queries.

### Fixed

- Coalesce concurrent snapshot refreshes per camera and apply a 15-second
  cooldown after failed refreshes to reduce repeated requests and duplicate
  errors during Blink or network outages.

### Upgrade notes

- Install this exact prerelease from npm and restart the Blink child bridge.
  Existing camera identities, cached snapshots, and HomeKit automations are
  retained.

### Known limitations

- Improved diagnostics do not establish the cause of earlier transport errors
  whose native error details were not retained.
- This runtime update requires physical critical-path testing and
  [release acceptance](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md) before stable promotion.

## [0.10.0-rc.0] - 2026-09-28

### Added

- Expose persistent `Blink Connection` and `Retry Blink Connection`
  accessories so HomeKit shows Blink outages, authentication requirements,
  recovery progress, and an explicit user retry path.

### Fixed

- Normalize plugin-owned accessory and service names at the HAP boundary,
  including cached accessories restored while Blink is unavailable, while
  preserving stable accessory UUIDs and HomeKit automations.
- Enforce HAP's 64 UTF-16-code-unit name limit without splitting supplementary
  Unicode characters.
- Serialize startup discovery and connection recovery so concurrent polling and
  manual retries cannot register duplicate controllers or falsely clear a
  cached outage before Blink responds.
- Complete initial device inventory after a failed startup recovers, and keep
  automatic recovery enabled for transient token-refresh and transport errors.
- Pause automatic retries only when Blink authentication genuinely requires
  user action, with child-bridge restart guidance when stored authentication
  changes underneath a running process.

### Upgrade notes

- Existing Blink device identities and HomeKit automations are retained. After
  installing, restart the Blink child bridge and verify the new connection and
  retry accessories in HomeKit.

### Known limitations

- Blink's interfaces remain private and can change without notice.
- Registry publication and automated review do not establish live Blink or
  HomeKit acceptance. RC promotion requires physical critical-path
  testing and attributable observation under the [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md).

## [0.10.0-beta.0] - 2026-09-28

### Added

- Add a reproducible static-analysis pipeline for the official Blink Android
  59.2 APK set, with JADX and smali recovery, native/protocol scanning, strict
  JSON Schema validation, and deterministic generated documentation.
- Publish an AI-readable declaration catalog covering 343 active normalized
  API contracts and 677 request/response models, including recovered call
  sites, state-command workflows, and recursive
  model-shape lifecycle comparison with the retained Android 57.1 evidence
  baseline.
- Surface discovery, authentication, and sustained polling failures in HomeKit
  through a temporary `Blink Connection` diagnostic accessory with an explicit
  retry control and automatic removal after recovery.

### Changed

- Advance the `0.10.0` release line to beta for broader acceptance of network
  exclusions, hosted-authentication state handling, and serialized motion
  commands delivered during the alpha stage.
- Treat first-party static content and observability hosts separately from API
  contracts so unresolved and unclassified endpoint counts remain meaningful.
- Serialize the complete network arm/disarm and per-device motion mutation
  lifecycles, reconcile HTTP 409 conflicts against fresh homescreen state, and
  retry unresolved conflicts after 1, 2, and 4 seconds.
- Match the official app's one-second arm/disarm command polling cadence and
  report final command failures through HomeKit `StatusFault` and service
  communication errors instead of silently requiring another user action.

### Known limitations

- Blink's interfaces remain private and can change without notice. Static APK
  declarations do not prove current server behavior or authorize destructive
  API calls.
- The catalog explicitly marks server response semantics and device-family
  attribution as unresolved where the retained static evidence does not
  establish them uniquely; static workflow recovery is not live acceptance.
- Beta runtime acceptance still requires private hosted sign-in, logout and
  relogin, offline recovery, attributable observation and natural
  token refresh evidence under the [release guide](https://github.com/sealad886/homebridge-blink-cameras-new-api/blob/main/docs/RELEASE.md).

## [0.10.0-alpha.2] - 2026-09-20

### Fixed

- Show stored Blink sign-in as unchecked when opening Plugin Config, without
  an inaccurate verification warning or a redundant Homebridge config save.
- Retain the outcome of Test Connection for the current stored session and
  distinguish failed connection checks from Blink client/account verification
  requests. Clear the displayed outcome when stored credentials change.

### Known limitations

- The Plugin Config connection result describes the most recent UI check, not
  continuous child-bridge or accessory health. Live Pi panel acceptance remains
  necessary after installation.

## [0.10.0-alpha.1] - 2026-09-19

### Fixed

- Serialize per-device motion commands across cameras, doorbells, and Mini
  cameras, with a short pause between commands. Retry Blink HTTP 409 state
  conflicts up to twice before reporting a failure to HomeKit.

### Known limitations

- The command spacing and retry behavior have passed local tests. Live Blink
  and HomeKit acceptance remains necessary to confirm that simultaneous arm
  automations no longer produce HTTP 409 responses.

## [0.10.0-alpha.0] - 2026-09-15

### Added

- Select Blink networks to exclude from this Homebridge instance. Filtering
  removes only explicitly excluded accessories; clearing the selection restores
  discovery on the next child-bridge restart.

### Fixed

- Serialize authentication UI operations and prevent stale processes from
  overwriting credentials after logout or a new sign-in.
- Validate saved authentication state consistently, preserve malformed files
  before recovery, and distinguish temporary refresh failures from invalid
  credentials and storage failures.
- Reject snapshots that finish downloading after a camera becomes offline.
- Suppress only expected command-update/completion 404 diagnostics; retain
  unexpected failures and make operational stream errors visible in normal mode.

### Security

- Tighten OAuth callback validation, credential destination restrictions,
  request deadlines, and secret redaction in normal and debug diagnostics.
- Update vulnerable development dependencies within the declared version ranges.

### Release engineering

- Gate registry publication on the supported Node.js test matrix and package
  checks, and bind releases to their validated source revision.
- Include this changelog in the npm package. Prerelease installs and rollback
  use exact registry versions through Homebridge package management.

### Changed

- Remove the nonfunctional per-device `enableMotion` configuration control.
  Existing device Motion switches continue to control Blink motion detection;
  saved configuration data is preserved.

### Upgrade notes

- Restart the Blink child bridge after updating or changing authentication.
  Existing valid authentication is preserved during an ordinary upgrade.
- Unsupported Amazon/Fire OS OAuth state is rejected explicitly; the hosted
  Homebridge flow uses the Android profile. Sign in again through the plugin UI
  if old state used an unsupported profile.
- Provider status can lag a physical outage until the next status poll. A fresh
  sign-in and physical acceptance remain release gates, not inferred from tests.

## [0.9.1] - 2026-07-17

### Fixed

- Made hosted post-token discovery advance through the APK's ordinary
  production account-region defaults (`prod`, `prde`, `prsg`, `a001`) only
  when `tier_info` rejects a gateway with HTTP 406. The first successful
  response supplies the service-authoritative account tier used thereafter.
- Excluded the APK's regression (`cemp`) and refurbishment (`srf1`) targets from
  ordinary account bootstrap attempts, and kept authentication, rate-limit,
  transport, and server failures from triggering region fallback.
- Preserved explicitly configured QA, regression, refurbishment, and safe
  numbered/custom tiers as single-target bootstraps instead of silently
  resetting them to the ordinary production search.
- Fully redacted stable authentication identifiers (`hardware_id`,
  `device_identifier`, username/email, and phone fields) from OAuth and HTTP
  debug diagnostics, including request/error URL query parameters. Legacy 2FA
  errors no longer retain contact hints or pass raw error objects to the
  platform logger.

### Changed

- Corrected the authentication documentation: OAuth token responses do not
  provide a Blink account region/tier, while the native app already has a
  persistent default tier before it calls `tier_info`.
- Added APK-grounded and parameterized US/EU/AP/AU bootstrap coverage while
  retaining service-returned four-character tier validation.
- Replaced the stale root API map and removed the obsolete migration audit so
  the maintained documentation consistently describes hosted AppAuth,
  conditional `TOKEN-AUTH`, immediate tier persistence, and the bounded live
  evidence.

### Validation status

- A secret-blind native AppAuth harness reproduced Blink Android 57.1's exact
  request and reached Blink's hosted sign-in page on Android. This proves the
  native hosted surface and request construction, not a fresh packaged
  Homebridge code exchange.
- With the authorized European-region account, a valid legacy refresh session was
  accepted by Blink's exact Android cross-client refresh form. The resulting
  Android-profile state rotated again through the installed plugin, reached
  user information and homescreen/device discovery, and survived two clean
  Homebridge restarts without credentials in configuration.
- A live Android-token `tier_info` probe returned HTTP 406 from `prod` and
  `a001`, and HTTP 200 with a valid authoritative tier from `prde` and `prsg`.
  Fresh packaged hosted code-exchange acceptance remains open. Non-EU accounts
  are not live-validated; their account-region behavior remains APK-evidenced
  and mocked/parameterized.

## [0.9.0] - 2026-07-16

### Added

- Added Blink-hosted OAuth authorization-code sign-in with Pi-owned PKCE/state,
  the registered Blink App-Link, clipboard-assisted completion, and a manual
  paste fallback for browsers that deny clipboard access.
- Added owner-only, 15-minute pending-transaction persistence that can recover
  across process restarts, is consumed before exchange, and records durable
  OAuth profile metadata only after success.

### Changed

- Made new hosted sessions use Blink's Android OAuth profile, including the
  exact Android refresh form (`client_id=android`, `scope=client`).
- Made hosted completion save token-only configuration with
  `persistAuth=true` and `authLocked=true`; ephemeral hosted-UI sessions are not
  supported.
- Made post-token `tier_info` discovery authoritative for regional and shared
  REST routing, with APK-derived and parameterized coverage for non-EU targets.
- Documented that EU, US, AP, and AU use the same production OAuth host and that
  the APK's `Build.MANUFACTURER == "Amazon"` manufacturer gate selects
  `client_id=amazon` instead of the normal `client_id=android`; this gate is not
  account-region routing, and Homebridge uses the non-Amazon Android branch.
- Revalidated the authentication workflow, dynamically constructed targets,
  trust boundary, recovery behavior, and operator instructions against Blink
  Android 57.1 and the implemented custom UI.

### Removed

- Removed direct Blink credential and hosted-MFA collection from the supported
  Homebridge UI flow; those values are entered only on Blink's hosted page.

### Validation status

- An earlier authorized European-region-account proof established hosted code
  exchange, refresh, `prde` routing, and homescreen access. Two later packaged
  flows reached token exchange but returned `BHO-HTTP-INVALID-GRANT`.
- Packaged end-to-end acceptance remains open. Non-EU accounts are not
  live-validated; those targets have APK/static and mocked coverage only.

## [0.8.1] - 2026-07-16

### Fixed

- Made the custom authentication UI transition reliably to Blink's emailed or
  device verification-code step when the requirement is returned by the login
  or verification request.

## [0.8.0] - 2026-07-16

### Added

- Added secure-by-default IMMIS TLS certificate verification with an explicit
  `verifyImmisTls` compatibility opt-out for confirmed self-signed endpoints.
- Added stream-concurrency enforcement before requesting a Blink live-view
  session.

### Changed

- Hardened persisted authentication state and debug stream recordings against
  symlink, path-swap, and unsafe-permission attacks.
- Isolated debug captures under an owner-only `blink-stream-recordings`
  directory and made capture names collision-resistant without exposing camera
  serial numbers.
- Updated audited development dependencies to patched transitive versions.

### Fixed

- Redacted Blink live-view URLs, SRTP parameters, and talkback SDP keys from
  bounded FFmpeg debug diagnostics, including values split across stderr
  chunks.
- Prevented stopping sessions from incorrectly consuming the configured stream
  concurrency limit.
- Preserved active authentication verification status and removed absolute
  auth-state paths from UI-facing status messages.

## [0.7.0] - 2026-04-02

### Added

- Cross-platform `videoEncoder` selection with automatic hardware acceleration on supported hosts and safe fallback to `libx264`. At startup the plugin probes available hardware encoders (VideoToolbox on macOS, V4L2 on Raspberry Pi / ARM Linux, NVENC, VAAPI, QSV) via a dry-run FFmpeg test and selects the first working one.

### Changed

- Tuned HomeKit live streaming for smoother playback by preferring 30 fps profiles and lower-latency FFmpeg input flags.
- Removed `peerDependencies` for `homebridge`; the `engines.homebridge` field declares the required version and `devDependencies` provides it for local development. This resolves the Homebridge plugin verification check that was failing because npm 7+ auto-installs peer dependencies.

### Fixed

- Raspberry Pi hardware streaming now avoids passing incompatible `-profile:v high` / `-level:v 4.0` options to `h264_v4l2m2m`, which was causing FFmpeg to abort before hardware encoding could start.
- The IMMIS proxy now stays alive briefly when FFmpeg falls back from hardware encoding to `libx264`, preventing the immediate `tcp://127.0.0.1` reconnect failure seen in HomeKit stream startup logs.
- The custom UI no longer writes the plaintext Blink password back into the saved Homebridge platform config.
- Persisted auth tokens are now written with owner-only file permissions, and logout/unlock clears saved auth state cleanly.
- Authentication and HTTP error logging now redact tokens, cookies, PINs, and verification codes more consistently.

## [0.7.0-alpha.3] - 2026-04-02

### Fixed

- Removed `peerDependencies` for `homebridge` to pass the Homebridge plugin verification check. The `engines.homebridge` field already declares the required version; the old `peerDependencies` entry caused npm 7+ to auto-install `homebridge` and `hap-nodejs` into `node_modules`, failing the verification bot's filesystem check.

## [0.7.0-alpha.2] - 2026-04-02

### Fixed

- Verified runtime FFmpeg hardware encoder detection and fallback behavior across test suites.

## [0.7.0-alpha.1] - 2026-04-01

### Fixed

- Raspberry Pi hardware streaming now avoids passing incompatible `-profile:v high` / `-level:v 4.0` options to `h264_v4l2m2m`, which was causing FFmpeg to abort before hardware encoding could start.
- The IMMIS proxy now stays alive briefly when FFmpeg falls back from hardware encoding to `libx264`, preventing the immediate `tcp://127.0.0.1` reconnect failure seen in HomeKit stream startup logs.

## [0.7.0-alpha.0] - 2026-04-01

### Added

- Cross-platform `videoEncoder` selection with automatic hardware acceleration on supported hosts and safe fallback to `libx264`.

### Changed

- Tuned HomeKit live streaming for smoother playback by preferring 30 fps profiles and lower-latency FFmpeg input flags.
- Prepared the package and CI workflow for the next Homebridge verification pass and prerelease publishing flow.

### Fixed

- The custom UI no longer writes the plaintext Blink password back into the saved Homebridge platform config.
- Persisted auth tokens are now written with owner-only file permissions, and logout/unlock clears saved auth state cleanly.
- Authentication and HTTP error logging now redact tokens, cookies, PINs, and verification codes more consistently.

## [0.6.0] - 2026-03-04

### Changed

- Promoted the `0.6.0-alpha` prerelease line to stable `0.6.0` for general
  availability.

## [0.6.0-alpha.3] - 2026-03-04

### Removed

- Removed legacy `TODO.md`; deferred and future work continues to be tracked in
  project docs/issues.

## [0.6.0-alpha.1] - 2026-02-27

### Changed

- **Auth storage location**: Migrated from `blink-auth/auth-state.json` subdirectory to
  a single `.blink-auth.json` dot-file in the Homebridge storage root. This follows
  Homebridge ecosystem conventions (e.g. homebridge-ring's `.ring.json`) and eliminates
  the need for `mkdir` calls.
- On first load, existing tokens are automatically migrated from the legacy
  `blink-auth/` directory to the new dot-file location. The legacy directory is
  removed after successful migration.

### Added

- `preuninstall` lifecycle hook that cleans up the `.blink-auth.json` dot-file and
  legacy `blink-auth/` directory when the plugin is uninstalled.
- Unit tests for `FileAuthStorage` persistence: save, load, migration, clear, and
  error handling.

## [0.5.9] - 2026-02-27

### Fixed

- Plugin settings page no longer forces a re-login after Homebridge restarts.
  The UI server's `/status` endpoint now rehydrates from the persisted
  `auth-state.json` file when it has no in-memory session, so the Custom UI
  shows "Authenticated" and skips the login form when valid tokens exist on disk.

## [0.5.8] - 2026-02-27

### Fixed

- Auth tokens no longer fail to persist after UI login. The custom UI server was computing
  a storage path one directory level too high (e.g. `/var/lib/blink-auth`) instead of
  inside Homebridge's own storage directory (e.g. `/var/lib/homebridge/blink-auth`),
  causing an EACCES permission error on every `save()` call. The path now matches the
  one used by the platform at runtime so tokens written by the UI are found on restart.
  Fixes the "No credentials available" / 401 restart loop reported in issue #1.

## [0.5.1] - 2026-02-14

### Fixed

- Remove duplicate authentication settings UI by keeping auth inputs only in custom UI and removing credential/code fields from `config.schema.json`.
- Align token persistence to a single auth state file so custom UI login persists across restarts without requiring credentials in `config.json`.
- Harden custom UI auth logging/validation to reduce risk of secret leakage.

### Added

- Regression test to prevent reintroducing schema credential fields while custom UI auth is enabled.
