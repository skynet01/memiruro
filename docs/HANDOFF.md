# Miruro handoff

Miruro 1.5.5 went live on December 6, 2026. 1.5.4 replaced the browser password popup with an in-page Configure login and added a Trellis manifest URL; 1.5.5 fixed its redirect behind nginx. 1.5.3 added Telegram alerts and a daily fallback traffic cap to the 1.5.2 playback monitoring. 1.5.1 fixed the Astra 6.2 audit of 1.5.0. Since 1.5.0, source selection learns from failures, a daily check probes every provider, and Direct falls back to proxied playback when its sources fail. See the [1.5.5 release](https://github.com/skynet01/memiruro/releases/tag/v1.5.5) and [changelog](../CHANGELOG.md).

## Playback and configuration

- Local work on `codex/configure-status` for unreleased 1.5.6 adds a closed Server status panel and moves Log out into the header. Opening the panel or pressing Refresh fetches `/configure/api/status`, protected by the Configure session. It shares the `/health/sources` snapshot response. Hosts show the 10 most recently active entries from that snapshot and the remaining count. Times are relative with absolute tooltips. No push or deployment was made.
- Status verification on December 6: 355 tests, 354 passed and one Docker Compose check skipped. Authenticated HTML and headless Chrome captures are in ignored `.scratch/`. Chrome made no status request until the panel opened, then one request, with no page errors. Desktop and 500 px renders were checked; the 320 px CSS layout also kept Log out clear of the title with no horizontal overflow.

- The local `codex/configure-login` branch adds the pending 1.5.4 Configure login. `CONFIGURE_PASSWORD` enables it; `CONFIGURE_USERNAME` defaults to `miruro`. It uses 30-day signed cookies and protects the landing page, Configure, `/unlock` and `/configure/api` previews. Stremio routes, `/play`, `/hls` and health remain public with `ADDON_PASSWORD` unset. No deployment or nginx change was made. At deployment, pass these env vars into Oracle's Compose service and remove the configure-only Basic Auth rule. `HLS_PROXY_SECRET` must stay stable for sessions to survive restarts.
- Local verification on December 6: `npm test` passed 348 tests, with one Compose test skipped without Docker. The login and preview tests cover both stripped and mounted prefixes. Browser rendering was unavailable, so mobile layout was checked in the template only.

- Source health is kept per provider and per host in Redis. A 401, 403 or 429 benches the host at once and the provider after three strikes. The bench doubles with each strike, follows `Retry-After`, and clears on the first success. `/health/sources` shows scores and benches.
- The daily discovery run samples four titles on the low-priority lane. Providers excluded by `EXCLUDED_PROVIDERS` return for proxied playback after six healthy checks in a row. Direct entries keep the exclusion. `SOURCE_DISCOVERY_INTERVAL_MS=0` turns it off.
- Maintenance runs every six hours. It caps Miruro's Redis keys at seven days and drops expired in-memory entries. `CACHE_MAINTENANCE_MS=0` turns it off.
- Subtitle languages default to English and Spanish. Configure accepts other codes in order, or all languages.
- Every hour the addon logs a `Playback stats` line. The README Monitoring section defines alert thresholds, recovery rules and the status fields. A single title warning has no `ALERT` prefix.
- `ops/miruro_watch.py` runs on Oracle from `miruro-watch.timer` every 5 minutes. It forwards the addon's `ALERT`, `RECOVERED` and `NOTICE` lines to Telegram, using the bot in `/etc/bandwidth-watch.env`. It also runs `scripts/smoke.js` daily after 14:00 UTC and alerts after two failures 15 minutes apart. State is in `/var/lib/miruro-watch/state.json`. Reinstall after edits with `sudo install -m 0755 ops/miruro_watch.py /usr/local/libexec/`.
- Direct fallbacks stop at 200 GiB per UTC day (`FALLBACK_DAILY_CAP_BYTES`).
- Configure uses an in-page login (`CONFIGURE_USERNAME`, `CONFIGURE_PASSWORD` from `MIRURO_CONFIGURE_PASSWORD` in `/opt/usenet-stack/.env`). Nginx Basic Auth for Miruro was removed (backups in `/root/*-2026-12-06*`). `INTERNAL_URL=http://miruro-addon:61328` adds a Trellis manifest URL to the page.
- HLS subtitles and opt-in auto-skip work as in 1.4.

## Verified on December 6, 2026

- All 334 tests passed; one Compose test skips without Docker. The production smoke test passed with `direct: 2 ok, fallback: 0, failed: 0`, and the manifest reports 1.5.3.
- The Oracle watcher delivered a test Telegram message, and its dry run passed the smoke test from the VM.
- AVPlayer rendered English and Spanish cues 15 minutes into Demon Slayer: Infinity Castle on production after the 1.5.1 deploy.
- From a client outside the VM, a click right after the stream list started in 40 to 160 ms. A click 85 seconds later took 0.75 to 1.3 seconds.

## Open checks

- Texhnolyze: subtitle files match the audio within 0.2 seconds on episode 2, and the timestamp map is correct. The Dub entry reuses the Japanese-script English file, so it won't match English dub speech.
- Docker logs reset on every deploy because the container is recreated. Past sessions can't be inspected after a release.
- FFmpeg-based players ignore `X-TIMESTAMP-MAP`, so in-stream subtitles probably show about 1.4 seconds early in mpv. This is unverified in a real mpv player.
- Stremio client presentation for the calendar and new-episode notifications is still unverified.

## Rollback

Every release is tagged. On Oracle: `cd /opt/miruro-stremio && git checkout v1.5.2`, then `cd /opt/usenet-stack && docker compose build miruro-addon && docker compose up -d miruro-addon`. Return to `main` with `git checkout main && git pull`.
