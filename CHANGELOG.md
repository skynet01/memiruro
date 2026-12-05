# Changelog

## 1.0.1 (2026-12-05)

Fixes from an independent review.

- A failed mirror health check no longer blocks all requests for five minutes; the recovery lease is claimed only by real requests, and a mirror serving real traffic isn't cooled down by a failed `/health`.
- Memory cache capped at 500 entries and swept every minute (it could grow to fill the container).
- Source probes have one deadline covering headers and bodies, and a whole selection is capped at 40 s, so a CDN that stalls mid-playlist can't hang `/play`.
- Click-time selection uses sources at most 60 s old (some providers' URLs expire after about 90 s); a forced refresh now replaces the cached sources.
- Probe timeouts mark a source bad for 60 s instead of 10 min; if every source is marked bad they are probed again.
- `/hls` only passes media content types and sends `nosniff` and a sandbox CSP; malformed tokens return 403 instead of 500; HEAD no longer downloads segments; media is requested uncompressed.
- Signed URLs last 24 hours and child URLs get a fresh lifetime, so a paused video can resume.
- Catalog pages are cached by cursor, so a refreshed first page starts a consistent chain.
- IMDb mapping: season 0 never maps to regular episodes, series mappings refresh daily (new seasons appear), and long franchises search up to three pages.
- Mirror latency excludes time queued in the addon; GOAWAY and refused streams retry on a new connection; a timed-out HTTP/2 session is discarded.
- Clean shutdown on SIGTERM; Docker build stages share one base image.

## 1.0.0 (2026-12-05)

First release.

- Nine shelves: Trending, Most Popular, Top Rated, Newest, Airing Now, Recently Updated, Movies, Dubbed, Upcoming. Genre filters on all but Trending; search on Most Popular.
- Episode metadata with thumbnails, synopses and air dates, plus links to AniList, MyAnimeList and IMDb. Specials that Miruro can't play are left out.
- Playback options per episode: Original (burned-in subtitles), Original + Subs (selectable subtitle tracks) and Dub. The fastest working source is picked when you click, with automatic fallback and a one-time source refresh.
- Streams for titles opened from Cinemeta (IMDb ids, season/episode mapped by aired season), Kitsu, MyAnimeList and AniList.
- Failover across the official Miruro mirrors, ranked by latency.
- Signed HLS proxy for provider headers, with private-address blocking pinned at connect time.
- Upstream politeness: bounded request queue, two-level cache, failure memory, circuit breakers for mirrors and Redis.
