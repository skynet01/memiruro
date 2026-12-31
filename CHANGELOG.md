# Changelog

## 1.6.7 (2026-12-31)

- Fixed Doraemon (2005) S17E29 to E33, which played the wrong episodes. When Miruro's air dates run backwards within a season, the addon now asks Ani.zip for the order.
- The weekly Telegram notice now says whether the scan found a possible bug, couldn't finish, or only hit episodes Miruro couldn't match.
- If the ID index drops out during a scan, the notice says the scan failed and to ignore it. Miruro retries every hour until one works.

## 1.6.6 (2026-12-31)

- The weekly catalog check no longer blocks the server on very long shows. On December 31 (UTC) it froze long enough to drop the ID index, which inflated the Telegram failure count and could make lookups miss for about 30 seconds.
- Episodes with no known season number are now counted separately in the log. They no longer count as failed ID checks.
- A subtitle file with a long run of blank lines can no longer freeze the server. 70 KB of padding used to take about two seconds.

## 1.6.5 (2026-12-18)

- Patched two dependencies the Stremio SDK uses for route matching and temporary files.

## 1.6.4 (2026-12-18)

- Miruro can match episodes with different translated titles when the surrounding episodes agree on the order. It also checks TVDB episode IDs through TMDB and Ani.zip when dates differ.
- Fixed a mix-up between numbered parts in Detective Conan and refreshed cached Ani.zip titles.

## 1.6.3 (2026-12-17)

- Telegram stays quiet when Miruro can't match a title. A missing-source notice now requires three separate checks of the same released episode. It names the episode and suggests what to try.
- Playback alerts ignore HEAD requests. Missing episodes no longer count toward an API outage. The weekly catalog check skips scheduled releases.

## 1.6.2 (2026-12-17)

- Miruro checks Ani.zip and TMDB when episode numbers disagree or season data is missing. It can distinguish episodes that aired on the same day and keep matching a season when one episode lacks a number.
- Telegram now explains failed catalog checks, names an affected title and suggests what to try.

## 1.6.1 (2026-12-10)

- Details for a show-wide IMDb, TVDB or TMDB id now list every episode across the Miruro entries the show spans, numbered by season the way players number it. Each episode points at the entry that holds it. Baki-Dou lists all 25 episodes instead of 13, and Frieren and Jujutsu Kaisen list their later seasons. The combined list is only used when Miruro's episode numbers run without gaps; otherwise the single-entry list stays.

## 1.6.0 (2026-12-10)

- Streams, metadata and subtitles accept IMDb, TMDB, TVDB, AniDB, Kitsu, MAL and AniList IDs. A daily index combines Fribb anime-lists with Miruro's own links, so indexed titles resolve without Cinemeta. Split releases join through shared TVDB or TMDB IDs, including Baki-Dou Part 2.
- The index uses Redis hashes with three-day TTLs, a small lookup cache and an in-memory fallback. Downloads parse in a worker and Miruro background lookups run on the low-priority queue. A failed download keeps the last good copy.
- Playback stats count unmapped episode requests by ID type. Three requests for one title within 24 hours produce an unmapped-title notice, limited to once per title per 24 hours. A weekly audit checks episode mappings and reports failures through an id-audit notice. Both follow the Telegram watcher's existing line format.
- The Configure status popover shows how many titles the index covers, when it last updated and how many requests found no match.
- Both source-status endpoints include index load time, Fribb version, link counts, the last error and unmapped counts. ID_INDEX_INTERVAL_MS, ID_INDEX_DELAY_MS and ID_AUDIT_INTERVAL_MS control the scheduled work.

## 1.5.8 (2026-12-10)

- IMDb episodes now reach split releases that Miruro lists as separate entries. When a "Part 2" entry has no IMDb id but shares the show's TVDB or TMDB id, it joins the mapping, so Cinemeta's later episodes play. Baki-Dou: The Invincible Samurai S1E14 to E25 returned no sources before.

## 1.5.7 (2026-12-06)

- Configure shows server status as a small pill in the top-right corner, next to Log out. It reads "All good" or names the problem. Click it for a short list: each provider with a colored dot and a bar for start speed, plays this hour, Miruro API health, video hosts, fallback traffic and the last daily check. Hover a provider for details. Switched-off providers show as off, not down.
- The preview follows the settings. Editing label templates, entries, route or subtitle options re-renders the shown title within half a second.
- Stream descriptions show a format line such as `🎞️ 1080p 🔊 AAC 2.0` (`{video}` and `{audioformat}`). When the playlist doesn't name the audio codec or channels, the probe reads them from the start of the audio segment, and a short background read finds the channel count for muxed sources. Backup entries show what their playlist states. Empty parts disappear, and custom `{tags}` and `{audiotags}` keep their previous output.
- Backup format checks stop as soon as the stream list stops waiting, so a late answer can't fill the playlist cache.

## 1.5.6 (2026-12-06)

- Dub drops subtitle files also attached to the episode's soft-sub or sub tracks, even when a provider serves them from another mirror host or with a different signed query. On Texhnolyze episode 2 the English dub no longer shows Japanese-script subtitles. Unique Dub captions and signs stay available. Dub no longer borrows soft-sub subtitles. Multi-audio keeps the original-audio subtitles.
- Direct backup entries show resolution and audio format when their first source's master playlist loads within the existing label budget. These checks fetch no media segments and reuse cached playlists.
- Stream descriptions list the included subtitle languages after the format line. The new `{sublanguages}` tag shows up to three language names, then `+N`, after subtitle filtering. Custom templates can still use `{subtitles}` for the track count.
- Configure has a Server status panel, closed by default. Open it to check provider and host health, daily discovery, playback counts, persistence and the fallback cap. Refresh updates the data; check times show the full date on hover.
- Log out sits in the top-right corner of the Configure header and stays visible on narrow screens.
- `/configure/api/status` uses the Configure session and returns the same status data as `/health/sources`, without source URLs, tokens or install keys.

## 1.5.5 (2026-12-06)

- After logging in or out behind a proxy that strips the install prefix, Configure now redirects to the right address. Before, the prefix appeared twice and the page didn't load.

## 1.5.4 (2026-12-06)

- Configure has an in-page login with password-manager support when `CONFIGURE_PASSWORD` is set. Sessions last 30 days, logout clears the cookie, and changing the password ends existing sessions. Login attempts are limited to five per client IP every 15 minutes. Manifest, playback and other addon resources stay public unless `ADDON_PASSWORD` is set.
- With `INTERNAL_URL` set (for example `http://miruro-addon:61328`), Configure also shows the manifest URL for Trellis and other containers on the Docker network, with its own copy button.

## 1.5.3 (2026-12-06)

- Alert and recovery lines report API contract changes, blocked mirrors, playback failures, fallback traffic, the daily fallback cap and repeated host benches. Daily provider promotions and demotions produce notices. Per-title warnings stay local to the logs.
- On Oracle, `ops/miruro_watch.py` runs every 5 minutes. It sends these alerts and notices to Telegram, plus a daily end-to-end smoke test that alerts after two failures 15 minutes apart.
- Hourly playback stats and `/health/sources` count Miruro API outcomes and show endpoint templates with the most errors. Alert summaries contain no source URLs or tokens.
- Direct fallbacks have a daily UTC traffic cap of 200 GiB, set with `FALLBACK_DAILY_CAP_BYTES` (`0` disables). When the cap is reached, a Direct entry whose own group failed returns its selection error. Working Direct groups, proxied-route plays and Direct plays opened without Stremio's proxy still work.

## 1.5.2 (2026-12-06)

- Hourly playback summaries count selections, play paths (Direct, fallback after Direct sources failed, Direct opened without Stremio's proxy, proxied), relayed bytes, HLS failures, benches and stale reuse. High failure rates, fallback traffic and repeated benches raise WARN logs. Repeated selection failures also name the title and episode.
- `/health/sources` shows current and lifetime playback stats, Redis load/save times and outcomes, and the last discovery run's state changes.
- The smoke test reports working Direct playback and proxied fallback separately. A working fallback passes, and the final line counts Direct successes, fallbacks and failures.

## 1.5.1 (2026-12-06)

- Reopening an episode after a later segment failed now tries another source first. Before, a check of the first segment alone could pick the same broken source again.
- Direct falls back to a warm proxied source when its own group times out, and returns to Direct as soon as the group recovers. A Direct playlist that would send the player to plain HTTP is served proxied instead.
- Health records only fresh upstream answers, so a cached playlist can't clear a CDN's rate-limit wait. Failures on separate audio hosts and shared CDN hosts are charged to the right provider. An HTML error page sent mid-playback with status 200 counts as a failure and never reaches the player as video.
- A demoted provider is dropped from existing play links. The daily check waits out a host's `Retry-After`, probes each distinct stream, and no longer demotes a provider whose dub works. A Redis outage at startup no longer erases saved health once Redis returns.
- A malformed `/play` answer is treated as a failed lookup and never replaces the last good copy. Slow lookups return the last usable stream list. Malformed Kitsu and Cinemeta answers are no longer cached as missing titles.
- Episode lists that stall no longer hide title details. A stale episode count no longer hides a newly released episode. One missing absolute number no longer swaps IMDb episodes.
- Multi-audio checks the audio group at the selected quality. Subtitle playlists have an upper size bound, and more provider language codes map correctly.
- Maintenance has Redis deadlines and can't extend a key another writer just replaced. Playback tokens are redacted in logs whatever the route's case. Standalone Compose passes `ADDON_PASSWORD` to the container.

## 1.5.0 (2026-12-05)

- Source selection keeps health records per provider and host in Redis, so they survive restarts. A 401, 403 or 429 benches the host at once and the provider after three strikes. The bench doubles with each strike, follows `Retry-After`, and clears on the first success. Live success rate and start time order sources within each tier.
- Segment and playlist errors during playback count against that host. A remembered source whose host failed is checked again before reuse.
- When no Direct source works, playback falls back to a proxied playlist from any provider instead of failing. A failed Miruro lookup at click time no longer discards a working source.
- A daily check samples four titles and probes every provider, including excluded ones. An excluded provider returns for proxied playback after six healthy checks in a row. `/health/sources` shows scores and benches.
- Every six hours, maintenance caps Miruro's Redis keys at seven days and clears expired in-memory entries.
- In-stream subtitles run to the real end of the episode instead of the listed length. Extra subtitle downloads wait up to three seconds instead of failing, and tracks stay cached while they play. Polish uses `pl`, English and the entry's language come first, and fixes to the ASS and SRT conversion keep cues that were dropped before.
- Empty episode and cast lists are cached briefly. Title details stay cached until the next episode airs, with a 12-hour cap. When every mirror is cooling down, a burst of requests waits for one recovery check instead of failing. Playback lookups have a reserved upstream slot.
- IMDb season mapping no longer reads a later season as absolute numbering. Upcoming episodes use their real air time. A `/` in a name template no longer breaks install links. Nuvio gets IMDb episode coordinates for season 1 only, because later seasons were labelled wrong.
- Logos use TMDB's w500 size, and titles without a poster fall back to other artwork.
- Subtitle languages default to English and Spanish. Configure accepts language codes in order or all languages. If none match, playback keeps English when available, otherwise every track. Existing play links keep all languages.

## 1.4.1 (2026-12-05)

- A timed-out HTTP/2 request leaves other requests on the connection running. Stream lists and title details return ready data when optional metadata is slow.
- Calendar responses keep completed entries and use a short cache lifetime for partial results. Playback checks newly aired episodes even when the cached episode count is behind.
- Subtitle and playlist caches have byte limits. Concurrent subtitle requests share a download and conversion, and the proxy preserves the provider's retry hint on rate-limited requests.
- Direct keeps valid HTTPS backups, and Multi-audio checks leave working Original and Dub sources eligible. Playback probes reject error pages and read timestamps split across chunks.
- Auto-skip checks that audio and video can be trimmed together. Sources with incompatible cuts play in full.

## 1.4.0 (2026-12-05)

- In-stream subtitles are the default. The picker shows one track per language and prefers dialogue over signs-only tracks. Stremio menu and both-path modes are still available in Configure.
- The subtitles resource serves WebVTT for matching IMDb, Kitsu, MAL and AniList IDs.
- Configure puts preview and install next to grouped settings on desktop. The sections stack on narrow screens.
- Optional intro and outro skip uses the selected source's timings and cuts full HLS segments. The new `{skip}` label tag displays those times.
- Details show Japanese voice actors and link to the AniList and MyAnimeList scores. Nuvio gets cast photos and episode IMDb coordinates where Miruro's season mapping is clear.
- Stremio's library calendar and new-episode requests get dated episodes for airing titles.
- Playback skips episodes Miruro lists as unavailable. A hanging request can no longer put every mirror in cooldown, and slow catalog and stream requests have response deadlines.

## 1.3.0 (2026-12-05)

- **Subtitles now display** in strict HLS players (Apple's AVPlayer showed the tracks but rendered nothing). Every subtitle segment carries an `X-TIMESTAMP-MAP` tied to the video's real first timestamp (read from the stream), tracks are split into 60-second segments, and ASS karaoke/drawing/animated layers are dropped (one fansub track went from 818 cues in its first minute to 1). Verified in AVPlayer to the millisecond on Frieren, Jujutsu Kaisen, JJK0, One Piece, Solo Leveling and Demon Slayer, and in VLC. Stremio's own subtitle list is served as WebVTT too.
- **Entries**: choose and order Original, Dub and the new **Multi-audio** entry (one stream with Japanese and English audio you switch in the player; only shown when a source really carries both).
- **Preview** on the configure page: search a title and see its first episode's entries with your unsaved settings.
- New template tags: `{flag}` (🇯🇵, 🇨🇳, 🇰🇷, 🇬🇧) and `{audiotags}` (e.g. DD+ 2.0, FLAC 2.0, AAC 5.1); both are in the default description.
- Search stays available when Most Popular is hidden (search-only catalog).
- Trailers work (ids arrived with a trailing tab) and are also sent as `trailerStreams`; `landscapePoster` for Nuvio; the next scheduled episode shows as upcoming.
- Smaller artwork: TMDB backgrounds and episode stills are requested at w1280/w500 instead of original size.
- Fixes from the Astra review: the playback deadline now covers the Miruro lookup; IMDb mapping no longer plays the wrong season for single-entry shows tagged with another season; Redis errors trip the circuit breaker; malformed catalog pages and failed episode lists aren't cached for long; finished titles are cached for 3 days (airing for 1 hour) with compact episode rows; probes test the variant the quality setting will serve; playlist memo has a byte budget; HEAD keeps the real length; subtitle downloads have a deadline; stable binge groups per provider.
- The video host without Cloudflare now matches nginx's port-less Host header, so child URLs no longer fall back to the Cloudflare host.

## 1.2.0 (2026-12-05)

- **Direct is the default route** and picks the fastest working server when you press play. Each Direct entry covers one provider's servers; `/play` returns the source playlist with absolute URLs and the Stremio app's streaming server fetches all video straight from the source with the provider headers. Apps without that streaming server, and FFmpeg 7.1+ players, automatically get the proxied playlist instead.
- **Right audio track**: some sources carry several dubs in one stream and players picked by their own language preference (Jujutsu Kaisen 0 played English with burned-in subs). Original now keeps only original-language audio, Dub only English.
- **Subtitles everywhere**: Original prefers soft-subbed encodes (subtitles are a player toggle) and only falls back to burned-in; Dub carries subtitles too. Subtitles are also embedded in the stream as WebVTT tracks (ASS converted), so external players see them. Configurable: both, Stremio only, or in-stream only.
- **Quality**: setting for Auto, Best, or up to 1080p/720p/480p. Entries show tags (4K, 1080p, HDR, DV, HEVC, AV1) from the actual stream.
- **Name and description templates** on the configure page, with drop-in tags. Descriptions no longer repeat "auto fallback" or subtitles unless they are burned in.
- **Faster start**: source selection starts when the episode list opens (one per option), a winner from the last minute is reused without probing (repeat clicks take a few ms), the probed variant playlist is served from memory, upstream connections stay warm (HTTP/2, keep-alive, pings), and clicks have their own upstream queue lane ahead of catalog traffic.
- **Instance password** (`ADDON_PASSWORD`) for the configure page and every Stremio route; only wrong unlock attempts count toward the limit.
- Proxied segments are named `.ts` (sources disguise them as `.jpg`, which FFmpeg 7.1+ refuses). Subtitle languages are normalised.
- Reliability: bounded waits for source selection, failure-streak brake on prewarm, source-age cap for reused winners, Cloudflare-aware rate limiting (internal Docker clients exempt), larger libuv thread pool, keep-alive timeouts above nginx's, crash logging, backpressure-aware stall detection, 7-day `/play` tokens.
- Removed: separate "Original + Subs" entry.

## 1.1.0 (2026-12-05)

- Configure page: pick which shelves appear, the audio preference and the playback route. Only non-default choices go into the install URL.
- Playback routes:
  - **Through my server** (default when `STREAM_PUBLIC_URL` is set): video goes through the addon server on a DNS-only hostname, skipping Cloudflare.
  - **Through my server, via Cloudflare**: the previous behaviour, now opt-in.
  - **Direct**: the Stremio app fetches video straight from the source through its own streaming server (`behaviorHints.proxyHeaders`). The fastest working source and up to two backups are listed per option. Desktop, Android and Android TV apps only.
- Removed the Dubbed shelf (every title already offers a Dub option) and the Upcoming shelf (nothing in it is playable). Recently Updated is off by default.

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
