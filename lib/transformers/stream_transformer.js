/**
 * Episode playback -> Stremio stream entries: one per audio option. Each URL
 * points at /play, which picks the fastest working source when clicked.
 */

const { availableOptions, subtitlesForOption } = require('../services/playback_service');
const { filterSubtitleLanguages, stremioLang, normalizeLang } = require('../services/playlist_tools');
const { parseSubtitleLanguages } = require('../constants');

const { render, DEFAULT_NAME, DEFAULT_DESCRIPTION } = require('./stream_format');

const LABELS = {
  original: { name: 'Original', audio: 'Japanese audio' },
  softsub: { name: 'Original', audio: 'Japanese audio' },
  dub: { name: 'Dub', audio: 'English dub' },
  multi: { name: 'Multi-audio', audio: 'Japanese + English audio' }
};
const ORIGINAL_AUDIO = {
  JP: { flag: '🇯🇵', audio: 'Japanese audio' },
  CN: { flag: '🇨🇳', audio: 'Chinese audio' },
  KR: { flag: '🇰🇷', audio: 'Korean audio' },
  TW: { flag: '🇹🇼', audio: 'Chinese audio' }
};
const ENGLISH_FLAG = '🇬🇧';

/** Flag and audio wording for an option, by the title's country of origin. */
function audioInfo(option, country) {
  const original = ORIGINAL_AUDIO[country] || ORIGINAL_AUDIO.JP;
  if (option === 'dub') return { flag: ENGLISH_FLAG, audio: 'English dub' };
  if (option === 'multi') return { flag: `${original.flag}${ENGLISH_FLAG}`, audio: `${original.audio.replace(' audio', '')} + English audio` };
  return original;
}
const QUALITY_LABELS = { auto: 'Auto', best: 'Best', 1080: 'Up to 1080p', 720: 'Up to 720p', 480: 'Up to 480p' };
const ROUTE_LABELS = { direct: 'Direct', server: 'Server', cloudflare: 'Cloudflare' };
const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });

function subtitleLanguages(subs) {
  const languages = [...new Set((subs?.tracks || []).map(s => normalizeLang(s.lang).split('-')[0]))];
  if (!languages.length) return '';
  const names = languages.slice(0, 3).map(language => LANGUAGE_NAMES.of(language));
  return `💬 ${names.join(', ')}${languages.length > 3 ? ` +${languages.length - 3}` : ''}`;
}

function skipLabel(ranges) {
  const timestamp = value => {
    const seconds = Math.round(value);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  return [['intro', 'Intro'], ['outro', 'Outro']]
    .filter(([kind]) => ranges?.[kind])
    .map(([kind, label]) => `${label} ${ranges[kind].map(timestamp).join('-')}`)
    .join(', ');
}

/**
 * Subtitle tracks for an option, proxied (Stremio can't send the headers
 * subtitle hosts need, and the files are tiny).
 * @returns {{ provider: string|null, prefer: string|null, tracks: object[] } | null}
 */
function subtitleTracks(playback, option, { proxy, excludedProviders, base, sublangs }) {
  const set = subtitlesForOption(playback, option, excludedProviders);
  if (!set) return null;
  const tracks = filterSubtitleLanguages(set.subtitles, sublangs)
    .map((s, i) => ({
      id: `miruro-${set.provider}-${option}-${i}`,
      // Served as WebVTT (ASS converted): every Stremio player reads it.
      url: proxy.proxyUrl(s.file, set.headers, undefined, 'subtitle', base, { extra: { w: 1 } }),
      lang: stremioLang(s.language),
      ...(s.label ? { label: s.label } : {})
    }));
  return { provider: set.provider, prefer: set.prefer, tracks };
}

/** Options this episode offers, filtered by the user's audio preference. */
function optionsFor(playback, { audio = 'all', excludedProviders = [] }) {
  return availableOptions(playback, excludedProviders)
    .filter(o => (audio === 'dub' ? o.option !== 'original' : audio === 'sub' ? o.option !== 'dub' : true));
}

/**
 * Template values for one entry.
 * @param {object} info - { tags: { resolution, tags }|null, provider }
 */
function values(o, subs, { durationMinutes, quality, route, backup, info, country }) {
  const lang = audioInfo(o.option, country);
  const video = info?.tags?.resolution ? (info.tags.tags || []).join(' ') || info.tags.resolution : '';
  const audioFormat = info?.tags?.audioFormat ?? info?.tags?.audio ?? '';
  return {
    addon: 'Miruro',
    option: LABELS[o.option].name,
    audio: lang.audio,
    flag: lang.flag,
    audiotags: info?.tags?.audio || '',
    video: video ? `🎞️ ${video}` : '',
    audioformat: audioFormat ? `🔊 ${audioFormat}` : '',
    // Only worth saying when subtitles can't be turned off.
    burned: o.option === 'original' && !o.softSubs && o.hardSubs ? ', English subtitles burned in' : '',
    resolution: info?.tags?.resolution || '',
    tags: (info?.tags?.tags || []).join(' '),
    quality: QUALITY_LABELS[quality] || '',
    duration: durationMinutes ? `${durationMinutes} min` : '',
    provider: info?.provider || '',
    backup: backup ? `Backup ${backup}` : '',
    route: ROUTE_LABELS[route] || '',
    subtitles: subs?.tracks.length ? `${subs.tracks.length} subtitles` : '',
    sublanguages: subtitleLanguages(subs),
    skip: skipLabel(info?.skip)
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
  id, episode, route = 'server', audio = 'all', quality = 'auto', subsMode = 'playlist', skip = 'off', durationMinutes, country,
  order = ['original', 'dub'], sublangs,
  service, proxy, excludedProviders = [], base, nameTemplate = DEFAULT_NAME, descTemplate = DEFAULT_DESCRIPTION,
  infoFor = () => null, maxGroups = 3
}) {
  const { headerGroups } = require('../services/playback_service');
  const streams = [];
  sublangs = parseSubtitleLanguages(sublangs);
  // A standalone WebVTT file follows the source clock, which the cuts change.
  const delivery = skip === 'off' ? subsMode : 'playlist';
  const options = optionsFor(playback, { audio, excludedProviders })
    .filter(o => order.includes(o.option))
    .sort((a, b) => order.indexOf(a.option) - order.indexOf(b.option));
  for (const o of options) {
    const subs = subtitleTracks(playback, o.option, { proxy, excludedProviders, base, sublangs });
    const groups = route === 'direct'
      ? headerGroups(playback, o.option, subs?.prefer || undefined, excludedProviders)
        .slice(0, maxGroups)
      : [null];
    groups.forEach((group, index) => {
      const playArgs = {
        id, episode, option: o.option, provider: subs?.prefer || undefined, base,
        quality, subs: delivery, sublangs, skip, duration: durationMinutes ? durationMinutes * 60 : undefined,
        ...(group ? { group: group.headers } : {})
      };
      const url = service.playUrl(playArgs);
      const info = infoFor(proxy.verifyPayload(url.split('/play/')[1].split('/')[0]));
      const v = values(o, subs, { durationMinutes, quality, route, backup: index, info, country });
      const stream = {
        candidate: o.candidate || undefined,
        name: render(nameTemplate, v) || `Miruro\n${v.option}`,
        title: render(descTemplate, v),
        url,
        // Stable across episodes: tied to the provider group, not list position.
        behaviorHints: { bingeGroup: `miruro-${route === 'direct' ? 'direct-' : ''}${o.option}${group ? `-${group.providers.join('+')}` : ''}` }
      };
      if (group) {
        stream.behaviorHints.notWebReady = true;
        // No User-Agent here: /play needs the player's real one to spot
        // strict FFmpeg builds (see server.js).
        stream.behaviorHints.proxyHeaders = { request: { ...group.headers } };
      }
      if (delivery !== 'playlist' && subs?.tracks.length) stream.subtitles = subs.tracks;
      streams.push(stream);
    });
  }
  return streams;
}

module.exports = { buildStreams, optionsFor, subtitleTracks, langCode: stremioLang };
