/**
 * Episode playback -> Stremio stream entries: one per audio option. Each URL
 * points at /play, which picks the fastest working source when clicked.
 */

const { availableOptions, softSubSubtitles } = require('../services/playback_service');

// Stremio shows subtitle languages by ISO 639-2 code.
const LANG_639_2 = {
  en: 'eng', es: 'spa', pt: 'por', fr: 'fre', de: 'ger', it: 'ita', ru: 'rus',
  ar: 'ara', id: 'ind', th: 'tha', vi: 'vie', ja: 'jpn', ko: 'kor', pl: 'pol',
  tr: 'tur', ms: 'may', hi: 'hin', zh: 'chi', nl: 'dut', sv: 'swe', fi: 'fin',
  he: 'heb', uk: 'ukr', cs: 'cze', ro: 'rum', hu: 'hun', el: 'gre', da: 'dan', no: 'nor'
};

function langCode(lang) {
  if (!lang) return 'und';
  const base = String(lang).toLowerCase().split(/[-_]/)[0];
  return LANG_639_2[base] || base;
}

const LABELS = {
  original: { name: 'Original', describe: o => (o.hardSubs ? 'Japanese audio, English subtitles burned in' : 'Japanese audio') },
  softsub: { name: 'Original + Subs', describe: () => 'Japanese audio, choose a subtitle language' },
  dub: { name: 'Dub', describe: () => 'English dub' }
};

/**
 * Subtitle tracks for the soft-sub option (from the provider whose files we
 * attach). Subtitles always go through the signed proxy: Stremio can't send
 * headers for subtitle files, and they are tiny.
 */
function softSubTracks(playback, { proxy, excludedProviders, base }) {
  const subs = softSubSubtitles(playback, excludedProviders);
  if (!subs) return null;
  const seen = new Set();
  const tracks = subs.subtitles
    .filter(s => !seen.has(s.file) && seen.add(s.file))
    .slice(0, 30)
    .map((s, i) => ({
      id: `miruro-${subs.provider}-${i}`,
      url: proxy.proxyUrl(s.file, subs.headers, undefined, /\bASS\b/.test(s.label || '') ? 'subtitle-ass' : 'subtitle', base),
      lang: langCode(s.language)
    }));
  return { provider: subs.provider, tracks };
}

/** Options this episode offers, filtered by the user's audio preference. */
function optionsFor(playback, { audio = 'all', excludedProviders = [] }) {
  return availableOptions(playback, excludedProviders)
    .filter(o => (audio === 'dub' ? o.option === 'dub' : audio === 'sub' ? o.option !== 'dub' : true));
}

/**
 * Proxied routes ('server', 'cloudflare'): one entry per option pointing at
 * /play, which picks the fastest working source on click.
 */
function toStremioStreams(playback, { id, episode, audio = 'all', durationMinutes, service, proxy, excludedProviders = [], base }) {
  return optionsFor(playback, { audio, excludedProviders }).map((o) => {
    const label = LABELS[o.option];
    const lines = [label.describe(o)];
    if (durationMinutes) lines.push(`⌚ ${durationMinutes} min`);
    lines.push(`Fastest of ${o.sources} source${o.sources === 1 ? '' : 's'}, auto fallback`);

    let provider;
    let subtitles;
    if (o.option === 'softsub') {
      const subs = softSubTracks(playback, { proxy, excludedProviders, base });
      if (subs) {
        // Prefer the provider whose subtitle files we attach, so timing matches.
        provider = subs.provider;
        subtitles = subs.tracks;
        lines[0] = `Japanese audio, ${subtitles.length} subtitle track${subtitles.length === 1 ? '' : 's'}`;
      }
    }

    const stream = {
      name: `Miruro\n${label.name}`,
      title: lines.join('\n'),
      url: service.playUrl({ id, episode, option: o.option, provider, base }),
      behaviorHints: { bingeGroup: `miruro-${o.option}` }
    };
    if (subtitles?.length) stream.subtitles = subtitles;
    return stream;
  });
}

/**
 * Direct route: the player fetches the video itself. Stremio's streaming
 * server adds the provider headers (behaviorHints.proxyHeaders) to the
 * playlist and every chunk. Sources were ranked when the list was built,
 * so each option gets its fastest working source plus backups.
 * @param {object} ranked - { [option]: source[] } from PlaybackService.rankDirect
 */
function toDirectStreams(playback, ranked, { audio = 'all', durationMinutes, proxy, excludedProviders = [], subtitleBase }) {
  const streams = [];
  for (const o of optionsFor(playback, { audio, excludedProviders })) {
    const sources = ranked[o.option] || [];
    const label = LABELS[o.option];
    const subs = o.option === 'softsub' ? softSubTracks(playback, { proxy, excludedProviders, base: subtitleBase }) : null;
    sources.forEach((source, index) => {
      const lines = [index === 0 ? label.describe(o) : `Backup ${index}`];
      if (subs?.tracks.length && index === 0) lines[0] = `Japanese audio, ${subs.tracks.length} subtitle tracks`;
      if (durationMinutes) lines.push(`⌚ ${durationMinutes} min`);
      lines.push(`Direct from ${source.provider}, no proxy`);
      const stream = {
        name: `Miruro\n${label.name}${index ? ` ${index + 1}` : ''}`,
        title: lines.join('\n'),
        url: source.url,
        behaviorHints: {
          bingeGroup: `miruro-direct-${o.option}`,
          notWebReady: true,
          proxyHeaders: { request: { ...source.headers } }
        }
      };
      if (subs?.tracks.length && source.provider === subs.provider) stream.subtitles = subs.tracks;
      streams.push(stream);
    });
  }
  return streams;
}

module.exports = { toStremioStreams, toDirectStreams, optionsFor, softSubTracks, langCode };
