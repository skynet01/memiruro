# Miruro Stremio Addon

Version 1.4.1. See [CHANGELOG.md](CHANGELOG.md).

A self-hosted Stremio addon for [Miruro](https://www.miruro.tv): anime shelves, search, genre filters, episode metadata cross-linked to AniList and MyAnimeList, and playback with Original and Dub options, subtitles you can turn on in the player, and the fastest working source picked when you press play.

## Shelves

All shelves use the `anime` type and appear under Discover. On by default: Trending, Most Popular, Top Rated, Newest, Airing Now and Movies. Recently Updated is available on the configure page. Every shelf except Trending has a genre filter; search runs on Most Popular, so one query gives one row. If Most Popular is hidden, a search-only catalog keeps search working.

## Playback

Opening an episode shows:

- **Original**: original-language audio. Soft-subbed encodes come first, so subtitles are a player toggle (often 20+ languages); burned-in and raw encodes are fallbacks.
- **Dub**: English dub, with subtitle files unique to the Dub track. Files also attached to the episode's soft-sub or sub tracks are dropped because they follow the original audio. Unique Dub captions and signs stay available.
- **Multi-audio** (optional): one stream with both original and English audio, switched in the player. Only shown when a source really carries both.

Which entries appear, and in what order, is set on the configure page. A preview there searches a title and shows its first episode's entries with the current settings.

Some sources carry several audio tracks in one stream, and players pick by their own language preference. So the served playlist keeps only original-language audio for Original and only English for Dub.

When you press play, the server takes that option's sources, probes up to four in parallel all the way to real media bytes (master playlist, variant playlist, the first bytes of a segment) and uses whichever answers first. If a batch fails it tries the next; if every source fails it refetches the episode's sources once, since some providers' URLs expire about 90 seconds after issue. Probing starts as soon as the episode's stream list opens, and a winner from the last minute is reused without probing, so playback usually starts within a few milliseconds of the click. Sources that refuse (403/404/410) are skipped for ten minutes, ones that time out for one minute. Each probe has an 8 second deadline; a whole selection is capped at 40 seconds.

### Quality, subtitles and labels

Configure page options:

- **Quality**: Auto (every variant, the player adapts), Best only, or up to 1080p / 720p / 480p. Entries show tags read from the actual stream: 4K, 1440p, 1080p, 720p, 480p, HDR, DV, HEVC, AV1.
- **Subtitles** go inside the stream by default. Choose Stremio's subtitle menu or both delivery paths in Configure. The addon keeps one track per language and prefers full dialogue over signs-only tracks. In-stream WebVTT uses 60-second segments with timestamps tied to the video.
- **Subtitle languages** default to English and Spanish. Set `sublangs` to an ordered list of up to 10 ISO 639-1 codes, or `all`. If none match, the addon keeps English when available, otherwise every track.
- **Auto-skip** is off by default. Choose Intro or Intro and outro to cut whole HLS segments within the source's skip times. A few seconds can remain at the edges of a cut. The source plays in full when its audio and video cuts cannot be aligned. Auto-skip uses subtitles inside the stream to keep them in sync.
- **Name and description templates** accept `{addon}`, `{option}`, `{flag}`, `{audio}`, `{burned}`, `{resolution}`, `{tags}`, `{audiotags}`, `{video}`, `{audioformat}`, `{quality}`, `{duration}`, `{provider}`, `{backup}`, `{route}`, `{subtitles}`, `{sublanguages}` and `{skip}`. `{video}` shows `🎞️ 1080p` plus HEVC, AV1, HDR or DV when present, and disappears without a resolution. `{audioformat}` shows the known codec and channels, for example `🔊 AAC 2.0`, and disappears when neither is known. It fills missing audio details from the existing first-segment probe when available. Custom templates using `{tags}` and `{audiotags}` keep their previous output. The `{skip}` tag shows the source's intro and outro times when known. `{subtitles}` shows the track count. `{sublanguages}` lists the included languages after Dub and language filtering, for example `💬 English, Spanish`. It shows up to three names, then `+N`, and disappears when there are no tracks. Lines whose tags are empty are dropped. Defaults are name `{addon}` / `{option} {resolution}` and description `{backup}` / `{flag} {audio}{burned}` / `{video} {audioformat}` / `{sublanguages}` / `⌚ {duration}`. Direct backups get format tags from their first candidate's master playlist when it loads within the optional label budget.

### Playback routes

Chosen on the configure page:

| Route | Video path | Notes |
| --- | --- | --- |
| Direct (default) | Source to your device | Uses the streaming server built into the Stremio apps for desktop, Android and Android TV. One entry per header group (in practice per provider); the server picks the fastest working server in it on click |
| Through my server | Addon server on a DNS-only host, no Cloudflare | Needs `STREAM_PUBLIC_URL`. Works in every app |
| Through my server, via Cloudflare | Addon server behind `PUBLIC_URL` | Works in every app |

How Direct works: each entry's URL is this server's `/play`, with the provider's headers in `behaviorHints.proxyHeaders`. Stremio's streaming server fetches it through its local `/proxy`, attaching those headers. `/play` sees them, picks the fastest source needing exactly those headers, and returns a master playlist of absolute source URLs. Stremio's proxy rewrites every one of them to carry the headers, so all video comes straight from the source and the addon serves a few KB per play. If `/play` is fetched without those headers (an app with no built-in streaming server, such as web or iOS), or by FFmpeg 7.1+ (which refuses the sources' `.jpg` segment names), the same entry falls back to the proxied route for that play. This was verified against Stremio's streaming server v4.23.0.

Subtitles always go through the server: Stremio can't send headers for subtitle files, and they are tiny.

With auto-skip on, Direct also loads the trimmed media playlist from the addon. Video segments still go straight from the source to your device.

### The signed proxy

Stream hosts need a provider-specific `Referer`/`Origin` on every playlist, segment and subtitle. On the proxied routes (and the Direct fallback) playback goes through the signed `/hls` proxy: each URL carries an HMAC-signed token (target, headers, resource kind, expiry), playlists are rewritten so child URLs are signed too, and byte ranges pass through. The proxy only fetches URLs the addon minted or found in a playlist it fetched, and refuses any hop (including redirects) that resolves to a private or loopback address; the check runs inside the connection's DNS lookup, so DNS rebinding can't bypass it. Only media content types are passed through, with `nosniff` and a sandbox CSP. Signed URLs last 24 hours.

The `kickassanime` provider is excluded by default because its segment host rejects non-browser clients.

## Titles from other addons

Streams also answer for titles opened from Cinemeta search results or anime metadata addons:

| ID | Episode coordinates |
| --- | --- |
| `tt<id>` | `:S:E` or `:E` (season 1); movies need no suffix |
| `tmdb:<id>`, `tvdb:<id>` | `:S:E` or `:E` (season 1); TMDB movie IDs use the movie resource |
| `anidb:<id>`, `kitsu:<id>`, `mal:<id>`, `anilist:<id>` | `:E` for the entry's local episode, or `:S:E` for aired-season numbering |

The external-ID index combines [Fribb anime-lists](https://github.com/Fribb/anime-lists) with Miruro's own external IDs. Miruro's links win when the sources disagree. Entries without an IMDb ID can join the same show's cours through a shared TVDB or TMDB ID. Season 0 and uncertain season mappings return nothing. TMDB season differences use Fribb's season and episode-offset hints.

A daily background build downloads Fribb in a worker, looks up unlinked AniList IDs in batches of 100, and sweeps airing, trending and newest titles. Every catalog, search, lookup and detail response also contributes links. The initial AniList pass is about 210 requests; MAL-only Fribb rows add about 117. Successful batches, including empty matches, are checkpointed in the metadata hash so later runs query new IDs. Unlinked IDs are retried after a week to pick up entries Miruro adds later. All Miruro background calls use the shared low-priority queue, with playback's reserved slot left available.

When the season order and absolute numbers disagree, the addon checks [Ani.zip](https://api.ani.zip/) for the linked TV series. It sends the AniList ID and caches the episode list for a day.

Redis stores eleven hashes: `miruro:idx:<type>` for `imdb`, `tvdb`, `tmdb_tv`, `tmdb_movie`, `anidb`, `kitsu`, `mal` and `anilist`, plus `records`, `fribb` and `meta`. Builds briefly use `miruro:idx:build:<name>` staging hashes. TTLs are three days and refresh daily. With Redis, the process keeps a 256-entry lookup LRU and a compressed Fribb backup; without Redis it keeps the hashes in memory. Background flushes and builds retry Redis after a failure. Index reads get 5 ms by default. IMDb, TVDB and TMDB episode lookups with a fallback enabled get 50 ms and the weekly audit allows 250 ms for its initial lookups. Late results warm the cache. Redis errors open a 30-second circuit breaker. A hit replaces Cinemeta and Miruro name search. A read-only build on December 10, 2026 used 19.44 MB in Redis for 20,994 real Miruro records. The 7.55 MB Fribb file became a 2.56 MB hash payload and a 625 KB compressed process backup. Builds temporarily hold staging hashes as well as the active index.

For unknown IMDb IDs, before the index loads, or when an indexed season has incomplete coverage, the existing Cinemeta path remains. A partial-season fallback also checks the known season offsets before returning an episode. Non-anime titles return nothing after the cached Cinemeta check. AniList, MAL and Kitsu keep their existing lookup fallback. Streams, metadata and WebVTT subtitles accept every ID above. Subtitle timing follows Miruro's encode and can differ on files from other addons.

Miruro metadata pages link to AniList, MyAnimeList and IMDb, and genre chips open the matching filtered shelf.

## How the Miruro API is used

The addon calls the same `/api/v1` endpoints the website uses:

- Responses are gzip'd JSON XOR'd with the key `miruro/catalog`.
- Cloudflare only lets HTTP/2 clients through, so the client uses Node's `http2` module.
- The API rejects any query shape or page size the website doesn't send. `limit=15` works for every list filter; seasonal trending uses `limit=200`; ID lookups use `limit=100`. Pages are cursor-linked, so paging walks cached pages and returns exactly the requested item window.
- The official mirrors on [status.miruro.com](https://status.miruro.com/status/miruro) (`miruro.tv`, `.to`, `.cx`, `.bz`) share one backend. They are ranked by latency (a tiny `/health` probe every ten minutes plus real request timings). A mirror that errors, times out or gets blocked cools down for five minutes; when all of them are cooling down, requests fail fast with one recovery probe.

Load on Miruro stays low: two requests in flight, 250 ms between starts, at most 200 waiting, a two-level cache (a 500-entry memory cache swept every minute, plus optional Redis behind a circuit breaker) that shares one fetch between concurrent callers, and a two-minute memory of failed requests. Empty results are never cached.

## Running

```bash
git clone https://github.com/skynet01/memiruro.git && cd memiruro
cp .env.example .env   # set HLS_PROXY_SECRET (openssl rand -hex 32) and PUBLIC_URL
docker compose up -d
```

Or without Docker:

```bash
npm install
HLS_PROXY_SECRET=$(openssl rand -hex 32) npm start
```

Install in Stremio from `http://<host>:61328/manifest.json`, or open `/configure` to choose shelves, audio (everything, original only, dub only) and the playback route. Reopening `/configure` from an installed addon starts from its current choices.

Behind a reverse proxy with a path prefix (for example `https://example.com/miruro/<token>/`), strip the prefix in the proxy and set `PUBLIC_URL` to the full prefixed URL. Startup logs print only the origin, so the token stays out of logs.

`CONFIGURE_PASSWORD` enables a Configure-only login (`CONFIGURE_USERNAME` defaults to `miruro`). Sessions last 30 days; password changes log everyone out. Set `HLS_PROXY_SECRET` to keep sessions across restarts. With no password, Configure stays open. `ADDON_PASSWORD` remains separate. Remove nginx's configure-only Basic Auth rule when switching to this login.

To keep video off a CDN like Cloudflare, add a DNS-only hostname that reaches the server directly, expose only `/play/` and `/hls/` on it (every URL there is signed), and set `STREAM_PUBLIC_URL` to it. Catalogs and metadata can stay behind the CDN.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `61328` | Listen port |
| `PUBLIC_URL` | `http://127.0.0.1:<port>` | Public base URL, including any path prefix |
| `HLS_PROXY_SECRET` | random per start | Signs `/hls` and `/play` URLs; set it so URLs survive restarts |
| `STREAM_PUBLIC_URL` | none | Second base for `/play` and `/hls` that skips Cloudflare (a DNS-only hostname to this server). Enables the "Through my server" route |
| `DEFAULT_ROUTE` | `direct` | Route used when the install URL doesn't choose one (`direct`, `server`, `cloudflare`) |
| `ADDON_PASSWORD` | none | Locks the configure page and every Stremio route. Unlocking puts an access key derived from the password into the install URL; changing the password revokes existing installs. Unlock attempts are rate-limited. Set `HLS_PROXY_SECRET` too, or keys change on restart |
| `CONFIGURE_USERNAME` | `miruro` | Username for the Configure login |
| `CONFIGURE_PASSWORD` | none | Requires a session for the landing page, Configure and its APIs. Independent of `ADDON_PASSWORD` |
| `INTERNAL_URL` | none | Docker-network address shown on Configure as a second manifest URL, for example `http://miruro-addon:61328` for Trellis |
| `EXCLUDED_PROVIDERS` | `kickassanime` | Comma-separated providers to skip |
| `MIRURO_MIRRORS` | the four official mirrors | Comma-separated base URLs |
| `MIRURO_MAX_CONCURRENT` | `2` | Upstream requests in flight |
| `MIRURO_MIN_INTERVAL_MS` | `250` | Minimum gap between upstream request starts |
| `CACHE_REDIS_URL` | none | Redis for the L2 cache and external-ID index |
| `ID_INDEX_INTERVAL_MS` | `86400000` | Daily Fribb/index build interval; `0` disables scheduled builds |
| `ID_INDEX_DELAY_MS` | `30000` | Delay before the first index build; existing Redis links load at startup |
| `TMDB_API` | unset | Optional TMDB v3 API key. Match regular episodes by air date or title. For uncertain matches, check surrounding episodes or verify the TVDB episode ID through Ani.zip. |
| `ID_AUDIT_INTERVAL_MS` | `604800000` | Weekly ID round-trip audit interval; `0` disables it |
| `RATE_LIMIT_ENABLED`, `SLOW_DOWN_ENABLED` | `true` | Per-client limits (in memory). Clients are keyed by `CF-Connecting-IP` on the `PUBLIC_URL` host (plus any `TRUSTED_CF_HOSTS`) and by IP elsewhere; private-network clients (other containers, localhost) are exempt |
| `RATE_LIMIT_MAX` | `600` per 15 min | General limit; `/hls` and `/play` share `RATE_LIMIT_HLS_MAX` (600/min) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |

## Monitoring

Read `docker logs miruro-addon` for alert transitions and the hourly `Playback stats` JSON line. `PLAYBACK_STATS_INTERVAL_MS` sets the summary window (default `3600000`); `0` disables summary logs and window evaluation. Timers stay off in tests. Keep `LOG_LEVEL=info` so recovery and notice lines reach the watcher.

The watcher contract is stable. Each event has one message line, including its human summary:

```text
[timestamp] [WARN] ALERT <kind>: <one-line human summary>
[timestamp] [INFO] RECOVERED <kind>: <one-line summary>
[timestamp] [INFO] NOTICE <kind>: <summary>
```

Parse complete logger lines with this regex (no slash delimiters):

```regex
^\[[^\]]+\] \[(WARN|INFO)\] (ALERT|RECOVERED|NOTICE) ([a-z-]+): (.+)$
```

The message contains the summary itself, with no URLs, tokens, signed paths or install keys. Structured metadata may follow the message. Each problem kind has its own in-memory state: one WARN `ALERT` on entry, one INFO `RECOVERED` on clearing. Active problems do not repeat; the host watcher handles reminders. State and counters reset on restart.

- `api-contract`: decode failures, HTTP 400 on a supported query shape, or a decoded success missing required fields. Fires after three events in ten minutes across two endpoint templates, or five events on one. Clears after 30 minutes without another event and at least five successful decoded calls since the last event.
- `api-blocked`: every mirror cooling or blocked for more than five minutes, or more than half of API wire calls failing with at least 20 calls in ten minutes. Clears on a successful decoded API call when the failure rate no longer exceeds the threshold. Missing records and explicit no-source responses stay in diagnostics only. Retries and mirror attempts count as separate calls; cache hits, local queue rejections and `/health` probes do not count.
- `playback-failures`: an hourly window with more than 10% failed selections (HEAD requests excluded) and at least ten plays, or at least three distinct titles reaching the per-title warning. Clears after a window with successful plays, at most 10% failures and fewer than three warned titles. The existing warning for three failures of one title and episode in ten minutes stays a plain WARN, limited to once per ten minutes.
- `fallback-traffic`: Direct fallback bytes exceed `PLAYBACK_STATS_FALLBACK_WARN_BYTES` in a window (default 5 GiB, `5368709120`). Clears after the first window at or below the threshold.
- `fallback-cap`: Direct fallback bytes reach `FALLBACK_DAILY_CAP_BYTES` in a UTC calendar day (default 200 GiB, `214748364800`; `0` disables). Clears at UTC day rollover.
- `host-benched`: one host receives more than three new benches within a rolling hour. Clears when no tracked host exceeds that threshold.
- `no-sources` reports three fresh empty results from Miruro for the same released episode within 24 hours, at least one minute apart. A fresh response with sources resets the count. At most one notice per episode per 24 hours. Unmatched IDs, cached retries, stale lists and player filters cannot trigger this notice.
- `id-audit` checks episode matches across catalogs for the first page of airing and popular titles each week. Telegram says whether the scan found a possible bug (an ID that opens the wrong episode), had checks it couldn't finish, or only hit lookups with no match. If the ID index drops out mid-scan, the notice says to ignore that scan and Miruro retries every hour. The `ID audit finished` log keeps the counts and examples. Each episode can count once per external ID. Episodes with no known season number are logged as `unplaced` and never counted as failures. The check runs at low priority and never tests playback. The index saves the last run so restarts don't repeat it.
- `provider-change`: an INFO `NOTICE` when daily discovery promotes or demotes a provider. The summary names the provider and direction; unchanged providers produce no notice.

The daily cap blocks new proxied fallbacks after a Direct entry's own group fails and returns the group's selection error. Working Direct groups, proxied-route plays and Direct entries opened without Stremio's proxy (`directNoProxy`) still work. Existing fallback playlists and transfers continue, so bytes can exceed the cap. Fallback bytes include root and child playlists, subtitles and relayed media response bodies. UTC rollover is checked on traffic, status reads and a 30-second health timer, even with summary logs disabled.

`/health/sources` has `playback.window` and `playback.lifetime`: selections, paths (`direct`, `fallback`, `directNoProxy`, `proxied`), relayed bytes, HLS failures, benches, stale reuse and approximate p50/p95 selection times. Their `api` objects report `ok`, `decodeFailures`, `http400`, `blocked` (403 or challenge), `other4xx`, `http5xx`, `timeouts`, `malformedEnvelopes` and `networkErrors`. `api.topErrors` lists the ten endpoints with the most errors, using templates such as `/api/v1/anime/:id/episodes/:episode/play`. The hourly `Playback stats` line includes the same API counters. `playback.fallbackCap` reports the UTC `day`, `bytes`, `limitBytes` and `hit` state.

Both status endpoints, `/health/sources` and `/configure/api/status`, include `idIndex`: `loadedAt`, `fribbVersion` (the upstream etag when supplied), unique-ID `counts` by type, `miruroLinks`, `lastError` and lifetime `unmapped` counts by requested ID type. The hourly `Playback stats` line and `playback.window` / `playback.lifetime` also contain `unmapped`. Counters and notice limits reset on restart.

Prewarms do not count as plays. `persistence` shows Redis attempt outcomes and last successful load/save times. `discovery.lastRun` has the time, title IDs and state changes. No source URLs, tokens or install keys appear in monitoring counters or alert summaries. Named host/provider and title tracking is capped at 500 entries; counter summaries show the top ten. Pass all three monitoring environment variables to the addon container when using shared Compose.

## Tests

```bash
node scripts/id-index-sanity.js # read-only Fribb/Miruro mapping checks from this Mac
npm test                      # unit tests
npm run smoke -- <base-url>   # end-to-end gate against a running instance
```

The smoke test checks the default shelves (plus genre filter, page 2 and search), a poster, metadata and cross-links, and for each playback option: source selection time, the variant playlist, a ranged segment request (206 with bytes), the first subtitle and a repeat click. It then checks the Cloudflare and Direct routes (Direct by requesting `/play` with the entry's headers, as Stremio's proxy does, and fetching a segment straight from the source; and that the same entry falls back to proxying without those headers), a custom shelf selection, IMDb, Kitsu, MAL and AniList IDs, and that a non-anime IMDb title returns nothing.
