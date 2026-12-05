/**
 * Episode playback -> Stremio stream entries: one per audio option. Each URL
 * points at /play, which picks the fastest working source when clicked.
 */

const { availableOptions, subtitlesForOption } = require('../services/playback_service');

// Stremio shows subtitle languages by ISO 639-2 code.
const LANG_639_2 = {
  en: 'eng', es: 'spa', pt: 'por', fr: 'fre', de: 'ger', it: 'ita', ru: 'rus',
  ar: 'ara', id: 'ind', th: 'tha', vi: 'vie', ja: 'jpn', ko: 'kor', pl: 'pol',
  tr: 'tur', ms: 'may', hi: 'hin', zh: 'chi', nl: 'dut', sv: 'swe', fi: 'fin',
  he: 'heb', uk: 'ukr', cs: 'cze', ro: 'rum', hu: 'hun', el: 'gre', da: 'dan', no: 'nor',
  ge: 'ger', jp: 'jpn', cn: 'chi', kr: 'kor', sp: 'spa'
};

function langCode(lang) {
  if (!lang) return 'und';
  const base = String(lang).toLowerCase().split(/[-_]/)[0];
  return LANG_639_2[base] || base;
}

const { render, DEFAULT_NAME, DEFAULT_DESCRIPTION } = require('./stream_format');

const LABELS = {
  original: { name: 'Original', audio: 'Japanese audio' },
  softsub: { name: 'Original', audio: 'Japanese audio' },
  dub: { name: 'Dub', audio: 'English dub' }
};
const QUALITY_LABELS = { auto: 'Auto', best: 'Best', 1080: 'Up to 1080p', 720: 'Up to 720p', 480: 'Up to 480p' };
const ROUTE_LABELS = { direct: 'Direct', server: 'Server', cloudflare: 'Cloudflare' };

/**
 * Subtitle tracks for an option, proxied (Stremio can't send the headers
 * subtitle hosts need, and the files are tiny).
 * @returns {{ provider: string|null, prefer: string|null, tracks: object[] } | null}
 */
function subtitleTracks(playback, option, { proxy, excludedProviders, base }) {
  const set = subtitlesForOption(playback, option, excludedProviders);
  if (!set) return null;
  const seen = new Set();
  const tracks = set.subtitles
    .filter(s => !seen.has(s.file) && seen.add(s.file))
    .slice(0, 30)
    .map((s, i) => ({
      id: `miruro-${set.provider}-${option}-${i}`,
      url: proxy.proxyUrl(s.file, set.headers, undefined, /\bASS\b/.test(s.label || '') ? 'subtitle-ass' : 'subtitle', base),
      lang: langCode(s.language)
    }));
  return { provider: set.provider, prefer: set.prefer, tracks };
}

/** Options this episode offers, filtered by the user's audio preference. */
function optionsFor(playback, { audio = 'all', excludedProviders = [] }) {
  return availableOptions(playback, excludedProviders)
    .filter(o => (audio === 'dub' ? o.option === 'dub' : audio === 'sub' ? o.option !== 'dub' : true));
}

/**
 * Template values for one entry.
 * @param {object} info - { tags: { resolution, tags }|null, provider }
 */
function values(o, subs, { durationMinutes, quality, route, backup, info }) {
  return {
    addon: 'Miruro',
    option: LABELS[o.option].name,
    audio: LABELS[o.option].audio,
    // Only worth saying when subtitles can't be turned off.
    burned: o.option === 'original' && !o.softSubs && o.hardSubs ? ', English subtitles burned in' : '',
    resolution: info?.tags?.resolution || '',
    tags: (info?.tags?.tags || []).join(' '),
    quality: QUALITY_LABELS[quality] || '',
    duration: durationMinutes ? `${durationMinutes} min` : '',
    provider: info?.provider || '',
    backup: backup ? `Backup ${backup}` : '',
    route: ROUTE_LABELS[route] || '',
    subtitles: subs?.tracks.length ? `${subs.tracks.length} subtitles` : ''
  };
}

/**
 * Stream entries. Every URL is this server's /play, which picks the fastest
 * working source on click.
 *   proxied routes ('server', 'cloudflare'): one entry per option
 *   'direct': one entry per header group (Stremio's streaming server attaches
 *     the headers and fetches video straight from the source)
 * @param {object} opts
 * @param {Function} [opts.infoFor] - (payload) => { tags, provider } for a remembered winner
 */
function buildStreams(playback, {
  id, episode, route = 'server', audio = 'all', quality = 'auto', subsMode = 'both', durationMinutes,
  service, proxy, excludedProviders = [], base, nameTemplate = DEFAULT_NAME, descTemplate = DEFAULT_DESCRIPTION,
  infoFor = () => null, maxGroups = 3
}) {
  const { headerGroups } = require('../services/playback_service');
  const streams = [];
  for (const o of optionsFor(playback, { audio, excludedProviders })) {
    const subs = subtitleTracks(playback, o.option, { proxy, excludedProviders, base });
    const groups = route === 'direct'
      ? headerGroups(playback, o.option, subs?.prefer || undefined, excludedProviders)
        .filter(g => g.https !== false).slice(0, maxGroups)
      : [null];
    groups.forEach((group, index) => {
      const playArgs = {
        id, episode, option: o.option, provider: subs?.prefer || undefined, base,
        quality, subs: subsMode, duration: durationMinutes ? durationMinutes * 60 : undefined,
        ...(group ? { group: group.headers } : {})
      };
      const url = service.playUrl(playArgs);
      const info = infoFor(proxy.verifyPayload(url.split('/play/')[1].split('/')[0]));
      const v = values(o, subs, { durationMinutes, quality, route, backup: index, info });
      const stream = {
        name: render(nameTemplate, v) || `Miruro\n${v.option}`,
        title: render(descTemplate, v),
        url,
        behaviorHints: { bingeGroup: `miruro-${route === 'direct' ? 'direct-' : ''}${o.option}${index ? `-${index}` : ''}` }
      };
      if (group) {
        stream.behaviorHints.notWebReady = true;
        // No User-Agent here: /play needs the player's real one to spot
        // strict FFmpeg builds (see server.js).
        stream.behaviorHints.proxyHeaders = { request: { ...group.headers } };
      }
      if (subsMode !== 'playlist' && subs?.tracks.length) stream.subtitles = subs.tracks;
      streams.push(stream);
    });
  }
  return streams;
}

module.exports = { buildStreams, optionsFor, subtitleTracks, langCode };
