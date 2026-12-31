# Miruro handoff

Version 1.6.7 sorts failed audit checks into `wrong` (opens the wrong episode, a bug), `notFound` (no match, no streams) and `unfinished` (errors). Where Ani.zip records exist, a season position the audit worked out by counting only makes a check `wrong` when a record contradicts the answer. If `IdIndex.outages` changes during a run, the run is discarded and retried hourly. Notice parts are joined with ` | `, which `ops/miruro_watch.py` turns into blank lines. Reinstall the watcher on the host after editing it: `sudo install -m 0755 ops/miruro_watch.py /usr/local/libexec/`. The resolver also asks Ani.zip when the requested row's air date is out of order within its season, because Miruro's absolute numbers can disagree with the aired order (Doraemon S17E29 to E33). If Ani.zip is down, Miruro's order stands.

Version 1.6.6 fixes the weekly ID audit. It yields after every check, because Shin Chan's 2,584 rows blocked the event loop for about two seconds and the ID index timed out and dropped Redis. It uses unique Ani.zip dates for season numbers and logs episodes it cannot place as `unplaced`. Those raise no notice. Awaiting a cached value never lets I/O run, so long loops need an explicit `setImmediate` pause, including on skipped rows. In multiline regexes over upstream text, avoid `^\s*`; it rescans blank lines.

Known stalls left for later: master playlists with thousands of variants (`tagsFor`, about 300 ms at 5,000), and a Redis stall over 500 ms that disables the shared cache for 30 seconds.

Version 1.6.5 pins path-to-regexp 0.1.13 for router 1 and tmp 0.2.7 for external-editor 3. Keep these overrides until the SDK resolves patched versions on its own. Run npm audit --omit=dev before each release and fix any findings. Avoid npm audit fix --force here because it proposed downgrading the SDK to 0.7.1.

Version 1.6.4 adds two TMDB fallbacks. A close title match needs unique dated episodes on both sides with the same numbering offset and no competing title nearby. If that fails, a linked TVDB episode ID needs a unique Ani.zip record, compatible titles and a matching Miruro absolute number and air date. The audit can propose an absolute number within 14 days for verification through the resolver. Both metadata caches use v3 keys. One Piece 628 lacks an absolute number and shares its title and date with 627. Keep ambiguous rows unresolved.

Version 1.6.3 keeps unmatched requests in counters only. The stream handler emits a no-sources notice after three fresh upstream misses for the same released episode within 24 hours, at least a minute apart. A fresh source resets the streak. The host watcher distinguishes an alert reset from confirmed recovery.

Version 1.6.2 covers the episode matching fixes and Telegram notices below. Bump the version for every GitHub or production update. Ship the same commit to both destinations. See AGENTS.md.

The weekly Telegram notice counts catalog lookups and separates possible bugs from lookups with no match. Missing TMDB season data is only counted in the log (`missingTmdb`). The watcher hides the internal `id-audit` label. Look for `ID audit finished` in the addon logs for the per-title breakdown. A check compares catalog IDs and never tests video playback.

The resolver skips unnumbered rows when matching an episode against a known season boundary. One Piece S16E1 maps to Miruro 579 even though 628 lacks an absolute number. When specials disrupt IMDb or TVDB numbering, Ani.zip can verify the season and episode against the linked AniList and TVDB IDs, original air date and absolute number. The addon caches those records for one day. The audit also checks untagged episodes against Ani.zip. A single TVDB season hint can fill missing or zero season tags on regular TV episodes when no positive tag conflicts. When the index lacks a usable TMDB season mapping, the optional TMDB fallback checks the requested season against Miruro entries that carry the same TMDB ID. A unique air date or a unique normalized title within seven days can identify a regular episode. Conflicting matches stay unresolved. The weekly audit reads TMDB seasons independently and logs recoveredTmdb and missingTmdb. It excludes movies and season-zero entries when building season order.

Miruro 1.6.1 went live on December 10, 2026. Details for show-wide ids now list episodes across every Miruro entry the show spans (`IdResolver.seriesLayout`). 1.6.0 went live the same day. Episodes resolve from IMDb, TMDB, TVDB, AniDB, Kitsu, MAL and AniList IDs through a daily ID index (Fribb anime-lists plus Miruro's own links, in Redis hashes `miruro:idx:*`), so Cinemeta is only a fallback. 1.5.8 went live the same day. It maps IMDb episodes onto split releases (a "Part 2" entry without the IMDb id joins through its shared TVDB or TMDB id). 1.5.7 went live on December 6, 2026. It replaces the Configure status panel with a corner status pill and popover, makes the preview follow setting changes, and adds a `🎞️ 1080p 🔊 AAC 2.0` format line. 1.5.6, the same day, removed Japanese-script subtitles from Dub entries and listed subtitle languages in stream descriptions. 1.5.4 replaced the browser password popup with an in-page Configure login and added a Trellis manifest URL; 1.5.5 fixed its redirect behind nginx. 1.5.3 added Telegram alerts and a daily fallback traffic cap to the 1.5.2 playback monitoring. 1.5.1 fixed the Astra 6.2 audit of 1.5.0. Since 1.5.0, source selection learns from failures, a daily check probes every provider, and Direct falls back to proxied playback when its sources fail. See the [1.6.1 release](https://github.com/skynet01/memiruro/releases/tag/v1.6.1) and [changelog](../CHANGELOG.md).

## Playback and configuration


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

- Texhnolyze on live 1.5.5 still attaches Japanese-script English subtitles to Dub. The local 1.5.6 filter covers both icarus `.jpeg` and anikoto `subtitles/eng-2.vtt` fixtures. Real-player verification of the change is pending.
- Docker logs reset on every deploy because the container is recreated. Past sessions can't be inspected after a release.
- FFmpeg-based players ignore `X-TIMESTAMP-MAP`, so in-stream subtitles probably show about 1.4 seconds early in mpv. This is unverified in a real mpv player.
- Stremio client presentation for the calendar and new-episode notifications is still unverified.

## Rollback

Every release is tagged. On Oracle: `cd /opt/miruro-stremio && git checkout v1.5.2`, then `cd /opt/usenet-stack && docker compose build miruro-addon && docker compose up -d miruro-addon`. Return to `main` with `git checkout main && git pull`.
