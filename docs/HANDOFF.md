# Miruro handoff

Miruro 1.4.1 went live on December 5, 2026, at `895172b`. The release isolates HTTP/2 request timeouts, returns ready data when optional calls stall, bounds playback cache memory, and keeps eligible fallback sources when a provider fails. See the [release](https://github.com/skynet01/memiruro/releases/tag/v1.4.1) and [changelog](../CHANGELOG.md).

## Playback and configuration

- HLS is the default subtitle mode. It keeps one track per language and prefers dialogue over signs-only tracks. Configure also offers Stremio subtitles and both paths.
- The 1.5.0 branch adds `sublangs`: English and Spanish by default, an ordered list of up to 10 ISO 639-1 codes, or `all`. New stream lists and the subtitle resource filter tracks; existing play tokens keep all languages. A title with no match keeps English when available, otherwise every track.
- Auto-skip is opt-in. It trims whole HLS segments using the selected source's timings. Playback uses the full source when the audio and video cuts cannot align.
- The hosted Configure page requires a password. The addon manifest stays public and the configured manifest resolves from Trellis inside Docker.

## Verified on December 5, 2026

- All 130 tests passed. Five local runs held eight video transfers open while catalog, metadata, and subtitle requests completed. The fixture also covers a cancelled transfer, concurrent subtitle requests sharing one download, and a provider rate limit with `Retry-After`. See [the concurrency test](../test/concurrency.test.js).
- Four titles played concurrently against production. Frieren episode 1 and the Jujutsu Kaisen 0 English dub also rendered subtitles in overlapping AVPlayer sessions. Frieren played through the outro cut. The Jujutsu Kaisen 0 dub exposed one English and one German track, and both rendered.
- The production smoke test passed. The deployment was healthy with zero restarts and no out-of-memory kill at the post-rollout check. See [test commands](../README.md#tests).

## Open checks

- Stremio client presentation for the calendar and new-episode notifications. The addon responses passed the smoke check.
- Standalone Compose waits for healthy Redis before starting the addon. The image health check uses a fixed port. Both were left open in the audit.
