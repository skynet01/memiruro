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
 * @param {object} playback - /play response
 * @param {object} opts
 * @param {string} opts.id - miruro anime id
 * @param {number} opts.episode
 * @param {'all'|'sub'|'dub'} opts.audio - user preference
 * @param {number|null} opts.durationMinutes
 * @param {object} opts.service - PlaybackService (builds /play URLs)
 * @param {object} opts.proxy - HlsProxy (subtitle URLs)
 * @param {string[]} opts.excludedProviders
 */
function toStremioStreams(playback, { id, episode, audio = 'all', durationMinutes, service, proxy, excludedProviders = [] }) {
  const options = availableOptions(playback, excludedProviders)
    .filter(o => (audio === 'dub' ? o.option === 'dub' : audio === 'sub' ? o.option !== 'dub' : true));

  return options.map((o) => {
    const label = LABELS[o.option];
    const lines = [label.describe(o)];
    if (durationMinutes) lines.push(`⌚ ${durationMinutes} min`);
    lines.push(`Fastest of ${o.sources} source${o.sources === 1 ? '' : 's'}, auto fallback`);

    let provider;
    let subtitles;
    if (o.option === 'softsub') {
      const subs = softSubSubtitles(playback, excludedProviders);
      if (subs) {
        // Prefer the provider whose subtitle files we attach, so timing matches.
        provider = subs.provider;
        const seen = new Set();
        subtitles = subs.subtitles
          .filter(s => !seen.has(s.file) && seen.add(s.file))
          .slice(0, 30)
          .map((s, i) => ({
            id: `miruro-${subs.provider}-${i}`,
            url: proxy.proxyUrl(s.file, subs.headers, undefined, /\bASS\b/.test(s.label || '') ? 'subtitle-ass' : 'subtitle'),
            lang: langCode(s.language)
          }));
        lines[0] = `Japanese audio, ${subtitles.length} subtitle track${subtitles.length === 1 ? '' : 's'}`;
      }
    }

    const stream = {
      name: `Miruro\n${label.name}`,
      title: lines.join('\n'),
      url: service.playUrl({ id, episode, option: o.option, provider }),
      behaviorHints: { bingeGroup: `miruro-${o.option}` }
    };
    if (subtitles?.length) stream.subtitles = subtitles;
    return stream;
  });
}

module.exports = { toStremioStreams, langCode };
