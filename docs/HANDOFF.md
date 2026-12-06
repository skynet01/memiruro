# Miruro handoff

Miruro 1.5.1 went live on December 6, 2026, at `8039a44`. It fixes the Astra 6.2 audit of 1.5.0 on top of the 1.5.0 changes. Since 1.5.0, source selection learns from failures, a daily check probes every provider, and Direct falls back to proxied playback when its sources fail. See the [1.5.1 release](https://github.com/skynet01/memiruro/releases/tag/v1.5.1) and [changelog](../CHANGELOG.md).

## Playback and configuration

- Source health is kept per provider and per host in Redis. A 401, 403 or 429 benches the host at once and the provider after three strikes. The bench doubles with each strike, follows `Retry-After`, and clears on the first success. `/health/sources` shows scores and benches.
- The daily discovery run samples four titles on the low-priority lane. Providers excluded by `EXCLUDED_PROVIDERS` return for proxied playback after six healthy checks in a row. Direct entries keep the exclusion. `SOURCE_DISCOVERY_INTERVAL_MS=0` turns it off.
- Maintenance runs every six hours. It caps Miruro's Redis keys at seven days and drops expired in-memory entries. `CACHE_MAINTENANCE_MS=0` turns it off.
- Subtitle languages default to English and Spanish. Configure accepts other codes in order, or all languages.
- HLS subtitles, opt-in auto-skip and the password-protected Configure page work as in 1.4.

## Verified on December 6, 2026

- All 293 tests passed; one Compose test skips without Docker. The production smoke test passed and the manifest reports 1.5.1.
- AVPlayer rendered English and Spanish cues 15 minutes into Demon Slayer: Infinity Castle on production after the 1.5.1 deploy.
- From a client outside the VM, a click right after the stream list started in 40 to 160 ms. A click 85 seconds later took 0.75 to 1.3 seconds.

## Open checks

- Stremio client presentation for the calendar and new-episode notifications is still unverified.
