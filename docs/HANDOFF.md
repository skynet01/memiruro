# Miruro handoff

Miruro 1.5.3 went live on December 6, 2026. It adds Telegram alerts and a daily fallback traffic cap to the 1.5.2 playback monitoring. 1.5.1 fixed the Astra 6.2 audit of 1.5.0. Since 1.5.0, source selection learns from failures, a daily check probes every provider, and Direct falls back to proxied playback when its sources fail. See the [1.5.3 release](https://github.com/skynet01/memiruro/releases/tag/v1.5.3) and [changelog](../CHANGELOG.md).

## Local 1.5.3 alert work

Branch `codex/alerts` adds unreleased monitoring and a Direct fallback cap. Production remains 1.5.2 at `6c837de`. No push or deployment is authorized for this change.

- The README Monitoring section defines the stable `ALERT`, `RECOVERED` and `NOTICE` line contract, regex, kinds and thresholds. Alert state is process-local. The host-side Telegram watcher is separate work.
- `lib/services/playback_stats.js` owns alert state, API window/lifetime counters, rolling API and host thresholds, and the UTC fallback byte budget. Miruro wire attempts report outcomes before retries; malformed success envelopes throw before caching. A plain 403 or HTTP 200 Cloudflare challenge blocks a mirror.
- `FALLBACK_DAILY_CAP_BYTES` defaults to 214748364800 (200 GiB); 0 disables it. Failed Direct groups retain their selection error during cooldown. The cap blocks new fallback selection, with a second check before playlist construction. Existing relays continue. Working Direct groups, proxied-route plays and `directNoProxy` are unaffected. Root playlists count toward fallback bytes; HEAD requests consume no response-body budget.
- `/health/sources` exposes counters under `playback.window.api` and `playback.lifetime.api`, plus `playback.fallbackCap`. Provider discovery emits one notice per promotion or demotion.
- Verified locally on December 6, 2026: `npm test` reports 335 tests, 334 passing and one existing Docker Compose check skipped. Fake clocks cover alert transitions, API quiet recovery, rolling thresholds and UTC rollover. Wire fixtures cover XOR/gzip decode, malformed envelopes and Cloudflare responses. Real logger lines pass the documented watcher regex and privacy checks. Live playback and deployment checks remain for a later release.

## Playback and configuration

- Source health is kept per provider and per host in Redis. A 401, 403 or 429 benches the host at once and the provider after three strikes. The bench doubles with each strike, follows `Retry-After`, and clears on the first success. `/health/sources` shows scores and benches.
- The daily discovery run samples four titles on the low-priority lane. Providers excluded by `EXCLUDED_PROVIDERS` return for proxied playback after six healthy checks in a row. Direct entries keep the exclusion. `SOURCE_DISCOVERY_INTERVAL_MS=0` turns it off.
- Maintenance runs every six hours. It caps Miruro's Redis keys at seven days and drops expired in-memory entries. `CACHE_MAINTENANCE_MS=0` turns it off.
- Subtitle languages default to English and Spanish. Configure accepts other codes in order, or all languages.
- Every hour the addon logs a `Playback stats` line. The README Monitoring section defines alert thresholds, recovery rules and the status fields. A single title warning has no `ALERT` prefix.
- `ops/miruro_watch.py` runs on Oracle from `miruro-watch.timer` every 5 minutes. It forwards the addon's `ALERT`, `RECOVERED` and `NOTICE` lines to Telegram, using the bot in `/etc/bandwidth-watch.env`. It also runs `scripts/smoke.js` daily after 14:00 UTC and alerts after two failures 15 minutes apart. State is in `/var/lib/miruro-watch/state.json`. Reinstall after edits with `sudo install -m 0755 ops/miruro_watch.py /usr/local/libexec/`.
- Direct fallbacks stop at 200 GiB per UTC day (`FALLBACK_DAILY_CAP_BYTES`).
- HLS subtitles, opt-in auto-skip and the password-protected Configure page work as in 1.4.

## Verified on December 6, 2026

- All 313 tests passed; one Compose test skips without Docker. The production smoke test passed with `direct: 2 ok, fallback: 0, failed: 0`, and the manifest reports 1.5.2.
- AVPlayer rendered English and Spanish cues 15 minutes into Demon Slayer: Infinity Castle on production after the 1.5.1 deploy.
- From a client outside the VM, a click right after the stream list started in 40 to 160 ms. A click 85 seconds later took 0.75 to 1.3 seconds.

## Open checks

- FFmpeg-based players ignore `X-TIMESTAMP-MAP`, so in-stream subtitles probably show about 1.4 seconds early in mpv. This is unverified in a real mpv player.
- Stremio client presentation for the calendar and new-episode notifications is still unverified.

## Rollback

Every release is tagged. On Oracle: `cd /opt/miruro-stremio && git checkout v1.5.2`, then `cd /opt/usenet-stack && docker compose build miruro-addon && docker compose up -d miruro-addon`. Return to `main` with `git checkout main && git pull`. Health records in Redis stay compatible across 1.5.x.
