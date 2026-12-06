# Miruro handoff

Miruro 1.5.0 went live on December 6, 2026, at `ca900e2`. Source selection now learns from failures, a daily check probes every provider, and Direct falls back to proxied playback when its sources fail. See the [release](https://github.com/skynet01/memiruro/releases/tag/v1.5.0) and [changelog](../CHANGELOG.md).

## Playback and configuration

- Source health is kept per provider and per host in Redis. A 401, 403 or 429 benches the host at once and the provider after three strikes. The bench doubles with each strike, follows `Retry-After`, and clears on the first success. `/health/sources` shows scores and benches.
- The daily discovery run samples four titles on the low-priority lane. Providers excluded by `EXCLUDED_PROVIDERS` return for proxied playback after six healthy checks in a row. Direct entries keep the exclusion. `SOURCE_DISCOVERY_INTERVAL_MS=0` turns it off.
- Maintenance runs every six hours. It caps Miruro's Redis keys at seven days and drops expired in-memory entries. `CACHE_MAINTENANCE_MS=0` turns it off.
- Subtitle languages default to English and Spanish. Configure accepts other codes in order, or all languages.
- HLS subtitles, opt-in auto-skip and the password-protected Configure page work as in 1.4.

## Verified on December 6, 2026

- All 249 tests passed. The production smoke test passed and the manifest reports 1.5.0.
- AVPlayer rendered English and Spanish cues 20 minutes into Demon Slayer: Infinity Castle on production.
- From a client outside the VM, a click right after the stream list started in 40 to 160 ms. A click 85 seconds later took 0.75 to 1.3 seconds.

## Open checks

- The Astra 6.2 audit of 1.5.0 found one P1 and twenty P2 issues, none fixed yet. The P1: after a later segment fails, reopening the episode can pick the same broken source again.
- Stremio client presentation for the calendar and new-episode notifications is still unverified.
- Standalone Compose does not pass `ADDON_PASSWORD` to the container. Oracle uses Nginx authentication instead.
