# Miruro handoff

Miruro 1.5.2 went live on December 6, 2026, at `6c837de`. It adds playback monitoring to 1.5.1, which fixed the Astra 6.2 audit of 1.5.0. Since 1.5.0, source selection learns from failures, a daily check probes every provider, and Direct falls back to proxied playback when its sources fail. See the [1.5.2 release](https://github.com/skynet01/memiruro/releases/tag/v1.5.2) and [changelog](../CHANGELOG.md).

## Local playback observability work

The `codex/playback-observability` branch adds the unreleased 1.5.2 monitoring changes. Production remains 1.5.1. No push or deployment was performed.

- One hourly `Playback stats` JSON line reports the window, then resets it. `/health/sources` keeps both the current window and lifetime totals since boot. Prewarms do not count as plays.
- Signed fallback markers follow HLS children, including subtitles. Fallback bytes count response bodies; proxied media bytes count media only. Logs and status retain no source URLs or tokens.
- `PLAYBACK_STATS_INTERVAL_MS=0` disables summary logs. `PLAYBACK_STATS_FALLBACK_WARN_BYTES` defaults to 5 GiB. WARN thresholds are above 10% selection failures, above the byte threshold, or more than three new benches for one host in a window. Repeated title/episode selection failures warn separately.
- Redis attempt outcomes and last successful load/save times are process-local. The last discovery run retains its state changes. The smoke gate accepts working proxied fallbacks and prints separate Direct totals.
- Verified locally: `npm test` has 313 tests, with 312 passing and one Docker Compose check skipped because Compose is unavailable. Tests cover counters, reset, warning thresholds, title warning limits, relay bytes, status fields, stale reuse, discovery changes and smoke classification. The live smoke gate remains for a later release.
- Metrics keep up to 500 named hosts/providers plus overflow counts and show the top ten tracked names. Percentiles use fixed buckets within about 10%. Fallback bytes include HLS playlists and subtitle bodies; proxied media bytes exclude them.

## Playback and configuration

- Source health is kept per provider and per host in Redis. A 401, 403 or 429 benches the host at once and the provider after three strikes. The bench doubles with each strike, follows `Retry-After`, and clears on the first success. `/health/sources` shows scores and benches.
- The daily discovery run samples four titles on the low-priority lane. Providers excluded by `EXCLUDED_PROVIDERS` return for proxied playback after six healthy checks in a row. Direct entries keep the exclusion. `SOURCE_DISCOVERY_INTERVAL_MS=0` turns it off.
- Maintenance runs every six hours. It caps Miruro's Redis keys at seven days and drops expired in-memory entries. `CACHE_MAINTENANCE_MS=0` turns it off.
- Subtitle languages default to English and Spanish. Configure accepts other codes in order, or all languages.
- Every hour the addon logs a `Playback stats` line, at WARN when failures pass 10%, fallback traffic passes 5 GiB, or one host is benched more than three times. A title that fails three times in ten minutes gets its own WARN. `/health/sources` shows the same numbers. The README has a Monitoring section.
- HLS subtitles, opt-in auto-skip and the password-protected Configure page work as in 1.4.

## Verified on December 6, 2026

- All 313 tests passed; one Compose test skips without Docker. The production smoke test passed with `direct: 2 ok, fallback: 0, failed: 0`, and the manifest reports 1.5.2.
- AVPlayer rendered English and Spanish cues 15 minutes into Demon Slayer: Infinity Castle on production after the 1.5.1 deploy.
- From a client outside the VM, a click right after the stream list started in 40 to 160 ms. A click 85 seconds later took 0.75 to 1.3 seconds.

## Open checks

- FFmpeg-based players ignore `X-TIMESTAMP-MAP`, so in-stream subtitles probably show about 1.4 seconds early in mpv. This is unverified in a real mpv player.
- Stremio client presentation for the calendar and new-episode notifications is still unverified.
