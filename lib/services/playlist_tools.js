/**
 * HLS master-playlist helpers: audio-language filtering, quality caps,
 * quality tags, subtitle renditions, and ASS-to-WebVTT conversion.
 */

const ORIGINAL_LANGS = ['ja', 'jpn', 'jp', 'zh', 'zho', 'chi', 'cmn', 'ko', 'kor'];
const ENGLISH_LANGS = ['en', 'eng'];

function attr(line, name) {
  const m = line.match(new RegExp(`(?:^|[:,])${name}=("([^"]*)"|[^,]*)`));
  if (!m) return null;
  return m[2] !== undefined ? m[2] : m[1];
}

function setAttr(line, name, value) {
  const re = new RegExp(`([:,])${name}=("[^"]*"|[^,]*)`);
  return re.test(line) ? line.replace(re, `$1${name}=${value}`) : `${line},${name}=${value}`;
}

function lines(text) {
  return text.split(/\r?\n/);
}

/** Variants of a master playlist: { info, uri, index } (index = STREAM-INF line). */
function variants(text) {
  const out = [];
  const ls = lines(text);
  for (let i = 0; i < ls.length; i++) {
    if (!ls[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const uriIndex = ls.findIndex((l, j) => j > i && l.trim() && !l.startsWith('#'));
    const res = attr(ls[i], 'RESOLUTION');
    const [w, h] = res ? res.split('x').map(Number) : [0, 0];
    out.push({
      index: i,
      uriIndex,
      width: w || 0,
      height: h || 0,
      bandwidth: Number(attr(ls[i], 'BANDWIDTH')) || 0,
      codecs: attr(ls[i], 'CODECS') || '',
      videoRange: attr(ls[i], 'VIDEO-RANGE') || ''
    });
  }
  return out;
}

/** Nominal resolution label from frame size (width-based, so 1920x804 is 1080p). */
function resolutionLabel(width, height) {
  if (!width && !height) return '';
  if (width >= 3800 || height >= 2100) return '4K';
  if (width >= 2500 || height >= 1400) return '1440p';
  if (width >= 1900 || height >= 1000) return '1080p';
  if (width >= 1260 || height >= 700) return '720p';
  if (width >= 840 || height >= 470) return '480p';
  return `${height || Math.round(width * 9 / 16)}p`;
}

const LABEL_HEIGHT = { '4K': 2160, '1440p': 1440, '1080p': 1080, '720p': 720, '480p': 480 };

/**
 * Quality tags for the best variant: resolution plus HEVC/AV1, HDR/DV.
 * @returns {{ resolution: string, tags: string[] }}
 */
function qualityTags(text) {
  const vs = variants(text);
  if (!vs.length) return { resolution: '', tags: [] };
  const best = vs.reduce((a, b) => (b.width * b.height > a.width * a.height || (b.width * b.height === a.width * a.height && b.bandwidth > a.bandwidth) ? b : a));
  const resolution = resolutionLabel(best.width, best.height);
  const tags = resolution ? [resolution] : [];
  const codecs = vs.map(v => v.codecs).join(',');
  if (/\b(dvh1|dvhe)\b/i.test(codecs)) tags.push('DV');
  if (vs.some(v => /^(PQ|HLG)$/i.test(v.videoRange))) tags.push('HDR');
  if (/\b(hvc1|hev1)\b/i.test(codecs)) tags.push('HEVC');
  else if (/\bav01\b/i.test(codecs)) tags.push('AV1');
  return { resolution, tags };
}

/**
 * Keep variants up to `cap`:
 *   'auto' -> all variants (player adapts)
 *   'best' -> only the highest
 *   '1080' | '720' | '480' -> variants at or below that height; if none, the smallest
 */
function filterQuality(text, cap = 'auto') {
  const vs = variants(text);
  if (cap === 'auto' || vs.length <= 1) return text;
  const size = v => (v.height || v.width * 9 / 16);
  let keep;
  if (cap === 'best') {
    const top = Math.max(...vs.map(size));
    keep = vs.filter(v => size(v) === top).sort((a, b) => b.bandwidth - a.bandwidth).slice(0, 1);
  } else {
    const limit = Number(cap) || LABEL_HEIGHT[cap] || 0;
    // Nominal height via the label, so a 1920x804 encode still counts as 1080p.
    const nominal = v => LABEL_HEIGHT[resolutionLabel(v.width, v.height)] || size(v);
    keep = vs.filter(v => nominal(v) <= limit);
    if (!keep.length) keep = [vs.reduce((a, b) => (size(b) < size(a) ? b : a))];
  }
  const drop = new Set();
  for (const v of vs) {
    if (keep.includes(v)) continue;
    drop.add(v.index);
    if (v.uriIndex > -1) drop.add(v.uriIndex);
  }
  return lines(text).filter((_, i) => !drop.has(i)).join('\n');
}

/**
 * Keep only the audio renditions that match the option, so a player that
 * picks audio by its own language preference can't pick the wrong one:
 *   original -> original-language (Japanese/Chinese/Korean) renditions
 *   dub      -> English renditions
 * Groups without a match are left alone. The first kept rendition becomes
 * the default.
 */
function filterAudio(text, option) {
  const wanted = option === 'dub' ? ENGLISH_LANGS : ORIGINAL_LANGS;
  const ls = lines(text);
  const byGroup = new Map();
  ls.forEach((l, i) => {
    if (!l.startsWith('#EXT-X-MEDIA') || attr(l, 'TYPE') !== 'AUDIO') return;
    const group = attr(l, 'GROUP-ID') || '';
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(i);
  });
  const drop = new Set();
  const touched = new Set();
  const makeDefault = new Set();
  for (const indexes of byGroup.values()) {
    const matching = indexes.filter(i => wanted.includes(String(attr(ls[i], 'LANGUAGE') || '').toLowerCase().split('-')[0]));
    if (!matching.length) continue;
    for (const i of indexes) if (!matching.includes(i)) drop.add(i);
    matching.forEach(i => touched.add(i));
    makeDefault.add(matching[0]);
  }
  if (!touched.size) return text;
  return ls
    .map((l, i) => {
      if (drop.has(i)) return null;
      if (touched.has(i)) {
        const isDefault = makeDefault.has(i) ? 'YES' : 'NO';
        return setAttr(setAttr(l, 'DEFAULT', isDefault), 'AUTOSELECT', isDefault);
      }
      return l;
    })
    .filter(l => l !== null)
    .join('\n');
}

// Provider codes -> BCP 47, which is what HLS LANGUAGE expects.
const LANG_FIX = {
  sp: 'es', spa: 'es', ge: 'de', ger: 'de', deu: 'de', jp: 'ja', jpn: 'ja', cn: 'zh', chi: 'zh', zho: 'zh',
  kr: 'ko', kor: 'ko', eng: 'en', fre: 'fr', fra: 'fr', ita: 'it', por: 'pt', rus: 'ru', ara: 'ar',
  ind: 'id', tha: 'th', vie: 'vi', tur: 'tr', pol: 'pl', may: 'ms', msa: 'ms', hin: 'hi'
};

function normalizeLang(lang) {
  const raw = String(lang || 'und').toLowerCase();
  const [base, ...rest] = raw.split(/[-_]/);
  const fixed = LANG_FIX[base] || base;
  return /^[a-z]{2,3}$/.test(fixed) ? [fixed, ...rest].join('-') : 'und';
}

/**
 * Add WebVTT subtitle renditions so every HLS player (including external
 * ones that never see Stremio's subtitle list) offers the tracks.
 * @param {string} text - master playlist (must have #EXT-X-STREAM-INF)
 * @param {{ name: string, lang: string, uri: string }[]} subs
 */
function addSubtitleRenditions(text, subs) {
  if (!subs.length || !/#EXT-X-STREAM-INF/.test(text)) return text;
  const group = 'miruro-subs';
  const media = subs.map((s, i) =>
    `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="${group}",NAME="${String(s.name).replace(/["\r\n]/g, "'")}",LANGUAGE="${normalizeLang(s.lang)}",DEFAULT=NO,AUTOSELECT=${i === 0 ? 'YES' : 'NO'},FORCED=NO,URI="${s.uri}"`);
  const out = [];
  let inserted = false;
  for (const l of lines(text)) {
    if (!inserted && l.startsWith('#EXT-X-STREAM-INF')) {
      out.push(...media);
      inserted = true;
    }
    if (l.startsWith('#EXT-X-STREAM-INF')) {
      out.push(setAttr(l.replace(/,SUBTITLES="[^"]*"/, ''), 'SUBTITLES', `"${group}"`));
    } else if (/^#EXT-X-MEDIA:.*TYPE=SUBTITLES/.test(l)) {
      // Drop any existing subtitle renditions: ours replace them.
    } else {
      out.push(l);
    }
  }
  return out.join('\n');
}

/** Single-segment subtitle media playlist pointing at one WebVTT file. */
function subtitlePlaylist(vttUri, durationSeconds) {
  const d = Math.max(1, Math.ceil(durationSeconds || 3 * 60 * 60));
  return ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${d}`, '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD', `#EXTINF:${d}.0,`, vttUri, '#EXT-X-ENDLIST', ''].join('\n');
}

function assTime(t) {
  const m = String(t).trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  const ms = m[4].padEnd(3, '0');
  return `${m[1].padStart(2, '0')}:${m[2]}:${m[3]}.${ms}`;
}

/** Minimal ASS/SSA -> WebVTT: dialogue timing and text, styling dropped. */
function assToVtt(ass) {
  const out = ['WEBVTT', ''];
  let format = null;
  let inEvents = false;
  for (const raw of String(ass).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^\[events\]/i.test(line)) { inEvents = true; continue; }
    if (/^\[/.test(line)) { inEvents = false; continue; }
    if (!inEvents) continue;
    if (/^format:/i.test(line)) {
      format = line.slice(7).split(',').map(s => s.trim().toLowerCase());
      continue;
    }
    if (!/^dialogue:/i.test(line) || !format) continue;
    const parts = line.slice(9).split(',');
    const fields = {};
    format.forEach((name, i) => {
      fields[name] = i === format.length - 1 ? parts.slice(i).join(',') : parts[i];
    });
    const start = assTime(fields.start);
    const end = assTime(fields.end);
    if (!start || !end) continue;
    const text = String(fields.text || '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nn]/g, '\n')
      .replace(/\\h/g, ' ')
      .replace(/</g, '&lt;')
      .trim();
    if (!text) continue;
    out.push(`${start} --> ${end}`, text, '');
  }
  return out.join('\n');
}

module.exports = {
  normalizeLang,
  variants,
  resolutionLabel,
  qualityTags,
  filterQuality,
  filterAudio,
  addSubtitleRenditions,
  subtitlePlaylist,
  assToVtt
};
