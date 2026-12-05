# Changelog

## 1.0.0 (2026-12-05)

First release.

- Nine shelves: Trending, Most Popular, Top Rated, Newest, Airing Now, Recently Updated, Movies, Dubbed, Upcoming. Genre filters on all but Trending; search on Most Popular.
- Episode metadata with thumbnails, synopses and air dates, plus links to AniList, MyAnimeList and IMDb. Specials that Miruro can't play are left out.
- Playback options per episode: Original (burned-in subtitles), Original + Subs (selectable subtitle tracks) and Dub. The fastest working source is picked when you click, with automatic fallback and a one-time source refresh.
- Streams for titles opened from Cinemeta (IMDb ids, season/episode mapped by aired season), Kitsu, MyAnimeList and AniList.
- Failover across the official Miruro mirrors, ranked by latency.
- Signed HLS proxy for provider headers, with private-address blocking pinned at connect time.
- Upstream politeness: bounded request queue, two-level cache, failure memory, circuit breakers for mirrors and Redis.
