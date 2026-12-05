# Miruro Stremio Addon

Version 1.1.0. See [CHANGELOG.md](CHANGELOG.md).

A self-hosted Stremio addon for [Miruro](https://www.miruro.tv): anime shelves, search, genre filters, episode metadata cross-linked to AniList and MyAnimeList, and HLS playback with Original and Dub options.

## Shelves

All shelves use the `anime` type and appear under Discover. On by default: Trending, Most Popular, Top Rated, Newest, Airing Now and Movies. Recently Updated is available on the configure page. Every shelf except Trending has a genre filter; search runs on Most Popular, so one query gives one row.

## Playback

Opening an episode shows up to three entries:

- **Original**: Japanese audio with burned-in English subtitles. Falls back to soft-subbed and raw encodes, which carry the same audio.
- **Original + Subs**: Japanese audio with selectable subtitle tracks (often 20+ languages).
- **Dub**: English dub.

Each entry points at this server's `/play` route. When you click it, the server takes that option's sources for the episode, probes up to four in parallel all the way to a real media byte (master playlist, variant playlist, first 1 KB of a segment) and plays whichever answers first. If a batch fails it tries the next one; if every source fails it refetches the episode's sources once, since upstream tokens expire. Selection uses sources fetched within the last minute, because some providers' URLs expire about 90 seconds after issue. The winner is remembered for ten minutes and re-probed end to end on the next click. Sources that refuse (403/404/410) are skipped for ten minutes, ones that time out for one minute, and if every source is marked bad they are probed again anyway. Each probe has an 8 second deadline covering headers and bodies; a whole selection is capped at 40 seconds.

### Playback routes

Chosen on the configure page:

| Route | Video path | Works in | Source choice |
| --- | --- | --- | --- |
| Through my server (default with `STREAM_PUBLIC_URL`) | Addon server on a DNS-only host, no Cloudflare | Every Stremio app | Fastest on click, automatic fallback |
| Through my server, via Cloudflare | Addon server behind `PUBLIC_URL` | Every Stremio app | Fastest on click, automatic fallback |
| Direct | Source to your device, via Stremio's built-in streaming server and `behaviorHints.proxyHeaders` | Desktop, Android, Android TV | Fastest when the list opens, plus up to two backup entries |

In Direct mode the stream list is cached for 60 seconds only, because some providers' URLs expire within minutes. Subtitles always go through the server (they need headers Stremio can't send, and they are tiny).

Stream hosts need a provider-specific `Referer`/`Origin` on every playlist, segment and subtitle, which most Stremio players can't send. So playback goes through the signed `/hls` proxy: each URL carries an HMAC-signed token (target, headers, resource kind, expiry), playlists are rewritten so child URLs are signed too, and byte ranges pass through. The proxy only fetches URLs the addon minted or found in a playlist it fetched, and refuses any hop (including redirects) that resolves to a private or loopback address; the check runs inside the connection's DNS lookup, so DNS rebinding can't bypass it. Only media content types are passed through, with `nosniff` and a sandbox CSP. Signed URLs last 24 hours. All video bandwidth flows through the server.

The `kickassanime` provider is excluded by default because its segment host rejects non-browser clients.

## Titles from other addons

Streams also answer for titles opened from Cinemeta search results or anime metadata addons:

| ID | How it maps |
| --- | --- |
| `anilist:<id>[:<ep>]`, `mal:<id>[:<ep>]` | Miruro's own `anilist_id_in` / `mal_id_in` lookup |
| `kitsu:<id>[:<ep>]` | Kitsu's mappings API to AniList (or MAL), then the lookup |
| `tt<id>:<season>:<ep>` | Cinemeta title, Miruro search filtered by IMDb id, then the episode whose `aired_season_number` matches, counted across cours |
| `tt<id>` (movie) | Same search, preferring the `MOVIE` entry |

IMDb titles that aren't Animation from Japan, China, Korea, Taiwan or Hong Kong are skipped without touching Miruro. Mappings are cached for seven days, misses for one day, and outages are never cached as misses.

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

Install in Stremio from `http://<host>:61328/manifest.json`, or open `/configure` to choose shelves, audio (everything, original only, dub only) and the playback route.

Behind a reverse proxy with a path prefix (for example `https://example.com/miruro/<token>/`), strip the prefix in the proxy and set `PUBLIC_URL` to the full prefixed URL. Startup logs print only the origin, so the token stays out of logs.

To keep video off a CDN like Cloudflare, add a DNS-only hostname that reaches the server directly, expose only `/play/` and `/hls/` on it (every URL there is signed), and set `STREAM_PUBLIC_URL` to it. Catalogs and metadata can stay behind the CDN.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `61328` | Listen port |
| `PUBLIC_URL` | `http://127.0.0.1:<port>` | Public base URL, including any path prefix |
| `HLS_PROXY_SECRET` | random per start | Signs `/hls` and `/play` URLs; set it so URLs survive restarts |
| `STREAM_PUBLIC_URL` | none | Second base for `/play` and `/hls` that skips Cloudflare (a DNS-only hostname to this server). Enables the "Through my server" route |
| `DEFAULT_ROUTE` | `server` if `STREAM_PUBLIC_URL` is set, else `cloudflare` | Route used when the install URL doesn't choose one (`server`, `cloudflare`, `direct`) |
| `EXCLUDED_PROVIDERS` | `kickassanime` | Comma-separated providers to skip |
| `MIRURO_MIRRORS` | the four official mirrors | Comma-separated base URLs |
| `MIRURO_MAX_CONCURRENT` | `2` | Upstream requests in flight |
| `MIRURO_MIN_INTERVAL_MS` | `250` | Minimum gap between upstream request starts |
| `CACHE_REDIS_URL` | none | Redis for the L2 cache |
| `RATE_LIMIT_ENABLED`, `SLOW_DOWN_ENABLED` | `true` | Per-IP limits (in memory). Disable behind Cloudflare without a real-IP setup, where every viewer shares an edge IP |
| `RATE_LIMIT_MAX` | `300` per 15 min | General limit; `/hls` and `/play` share `RATE_LIMIT_HLS_MAX` (600/min) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |

## Tests

```bash
npm test                      # unit tests
npm run smoke -- <base-url>   # end-to-end gate against a running instance
```

The smoke test checks the default shelves (plus genre filter, page 2 and search), a poster, metadata and cross-links, and for each playback option: source selection time, the variant playlist, a ranged segment request (206 with bytes), the first subtitle and a repeat click. It then checks the Cloudflare and Direct routes (Direct by fetching a segment straight from the source with the advertised headers), a custom shelf selection, IMDb, Kitsu, MAL and AniList IDs, and that a non-anime IMDb title returns nothing.
