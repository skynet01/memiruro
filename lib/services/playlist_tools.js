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

function channelLabel(channels, name = '') {
  const n = Number(String(channels || '').split('/')[0]);
  if (n >= 8) return '7.1';
  if (n >= 6) return '5.1';
  if (n === 2) return '2.0';
  if (n === 1) return '1.0';
  const m = String(name).match(/\b([1-7]\.[01])\b/);
  return m ? m[1] : '';
}

function codecLabel(text) {
  const t = String(text);
  if (/atmos/i.test(t)) return 'Atmos';
  if (/truehd/i.test(t)) return 'TrueHD';
  if (/dolby digital plus|e-?ac-?3|\bddp\b|\bdd\+|\bec-3\b/i.test(t)) return 'DD+';
  if (/dolby digital|\bac-?3\b/i.test(t)) return 'DD';
  if (/\bdts\b/i.test(t)) return 'DTS';
  if (/\bflac\b/i.test(t)) return 'FLAC';
  if (/\bopus\b/i.test(t)) return 'Opus';
  if (/\baac\b|mp4a/i.test(t)) return 'AAC';
  return '';
}

/**
 * Audio tags for the (already language-filtered) playlist: codec and channel
 * layout of the default audio rendition, else from the variant CODECS.
 * e.g. "DD+ 2.0", "FLAC 2.0", "AAC 5.1".
 */
function audioTags(text, fallback = {}) {
  const ls = lines(text);
  const audio = ls.filter(l => l.startsWith('#EXT-X-MEDIA') && attr(l, 'TYPE') === 'AUDIO');
  const pick = audio.find(l => attr(l, 'DEFAULT') === 'YES') || audio[0];
  const vs = variants(text);
  const codecs = vs.map(v => v.codecs).join(',');
  if (pick) {
    const name = attr(pick, 'NAME') || '';
    const codec = codecLabel(name) || codecLabel(codecs.replace(/avc1[^,]*|hvc1[^,]*|hev1[^,]*|av01[^,]*/g, ''));
    return [codec || fallback.audioCodec, channelLabel(attr(pick, 'CHANNELS'), name) || fallback.audioChannels].filter(Boolean).join(' ');
  }
  return [codecLabel(codecs.replace(/avc1[^,]*|hvc1[^,]*|hev1[^,]*|av01[^,]*/g, '')) || fallback.audioCodec,
    fallback.audioChannels].filter(Boolean).join(' ');
}

/**
 * Quality tags for the best variant: resolution plus HEVC/AV1, HDR/DV, and
 * the audio codec/channels.
 * @returns {{ resolution: string, tags: string[], audio: string }}
 */
function qualityTags(text) {
  const vs = variants(text);
  if (!vs.length) return { resolution: '', tags: [], audio: audioTags(text) };
  const best = vs.reduce((a, b) => (b.width * b.height > a.width * a.height || (b.width * b.height === a.width * a.height && b.bandwidth > a.bandwidth) ? b : a));
  const resolution = resolutionLabel(best.width, best.height);
  const tags = resolution ? [resolution] : [];
  const codecs = vs.map(v => v.codecs).join(',');
  if (/\b(dvh1|dvhe)\b/i.test(codecs)) tags.push('DV');
  if (vs.some(v => /^(PQ|HLG)$/i.test(v.videoRange))) tags.push('HDR');
  if (/\b(hvc1|hev1)\b/i.test(codecs)) tags.push('HEVC');
  else if (/\bav01\b/i.test(codecs)) tags.push('AV1');
  return { resolution, tags, audio: audioTags(text) };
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
  const wanted = option === 'dub' ? ENGLISH_LANGS
    : option === 'multi' ? [...ORIGINAL_LANGS, ...ENGLISH_LANGS]
      : ORIGINAL_LANGS;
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

// ISO 639-1 <-> ISO 639-2 (bibliographic and terminology aliases).
// https://www.loc.gov/standards/iso639-2/ISO-639-2_utf-8.txt
const LANGUAGE_CODES = `
  aa:aar ab:abk ae:ave af:afr ak:aka am:amh an:arg ar:ara
  as:asm av:ava ay:aym az:aze ba:bak be:bel bg:bul bh:bih
  bi:bis bm:bam bn:ben bo:tib:bod br:bre bs:bos ca:cat ce:che
  ch:cha co:cos cr:cre cs:cze:ces cu:chu cv:chv cy:wel:cym da:dan
  de:ger:deu dv:div dz:dzo ee:ewe el:gre:ell en:eng eo:epo es:spa
  et:est eu:baq:eus fa:per:fas ff:ful fi:fin fj:fij fo:fao fr:fre:fra
  fy:fry ga:gle gd:gla gl:glg gn:grn gu:guj gv:glv ha:hau
  he:heb hi:hin ho:hmo hr:hrv ht:hat hu:hun hy:arm:hye hz:her
  ia:ina id:ind ie:ile ig:ibo ii:iii ik:ipk io:ido is:ice:isl
  it:ita iu:iku ja:jpn jv:jav ka:geo:kat kg:kon ki:kik kj:kua
  kk:kaz kl:kal km:khm kn:kan ko:kor kr:kau ks:kas ku:kur
  kv:kom kw:cor ky:kir la:lat lb:ltz lg:lug li:lim ln:lin
  lo:lao lt:lit lu:lub lv:lav mg:mlg mh:mah mi:mao:mri mk:mac:mkd
  ml:mal mn:mon mr:mar ms:may:msa mt:mlt my:bur:mya na:nau nb:nob
  nd:nde ne:nep ng:ndo nl:dut:nld nn:nno no:nor nr:nbl nv:nav
  ny:nya oc:oci oj:oji om:orm or:ori os:oss pa:pan pi:pli
  pl:pol ps:pus pt:por qu:que rm:roh rn:run ro:rum:ron ru:rus
  rw:kin sa:san sc:srd sd:snd se:sme sg:sag si:sin sk:slo:slk
  sl:slv sm:smo sn:sna so:som sq:alb:sqi sr:srp ss:ssw st:sot
  su:sun sv:swe sw:swa ta:tam te:tel tg:tgk th:tha ti:tir
  tk:tuk tl:tgl tn:tsn to:ton tr:tur ts:tso tt:tat tw:twi
  ty:tah ug:uig uk:ukr ur:urd uz:uzb ve:ven vi:vie vo:vol
  wa:wln wo:wol xh:xho yi:yid yo:yor za:zha zh:chi:zho zu:zul
`.trim().split(/\s+/).map(row => row.split(':'));
const LANG_TO_639_2 = Object.fromEntries(LANGUAGE_CODES.map(([one, bibliographic]) => [one, bibliographic]));
const LANG_FIX = Object.fromEntries(LANGUAGE_CODES.flatMap(([one, ...codes]) => codes.map(code => [code, one])));
// Provider aliases take precedence where they conflict with standard codes.
Object.assign(LANG_FIX, { ch:'zh', sp:'es', ge:'de', jp:'ja', cn:'zh', kr:'ko', in:'id', po:'pl', ma:'ms', iw:'he', ji:'yi' });

function normalizeLang(lang) {
  const raw = String(lang || 'und').trim().toLowerCase();
  const [base, ...rest] = raw.split(/[-_]/);
  const fixed = LANG_FIX[base] || base;
  return /^[a-z]{2,3}$/.test(fixed) ? [fixed, ...rest].join('-') : 'und';
}

/** Stremio uses ISO 639-2 without HLS regional suffixes. */
function stremioLang(lang) {
  const base = normalizeLang(lang).split('-')[0];
  return LANG_TO_639_2[base] || base;
}

/** Filter already-deduped tracks, with a safe fallback when none match. */
function filterSubtitleLanguages(subtitles, languages) {
  if (languages === undefined || languages === 'all') return subtitles;
  const { parseSubtitleLanguages } = require('../constants');
  const wanted = parseSubtitleLanguages(languages);
  if (wanted === 'all') return subtitles;
  const base = sub => normalizeLang(sub.language).split('-')[0];
  const chosen = wanted.flatMap(language => subtitles.filter(sub => base(sub) === language));
  if (chosen.length) return chosen;
  const english = subtitles.filter(sub => base(sub) === 'en');
  return english.length ? english : subtitles;
}

/** True when one stream carries both original-language and English audio. */
function hasOriginalAndEnglish(text) {
  const rows = lines(text);
  const groups = variants(text).map(v => attr(rows[v.index], 'AUDIO'));
  if (!groups.length || groups.some(group => !group)) return false;
  return groups.every(group => {
    const langs = rows.filter(l => l.startsWith('#EXT-X-MEDIA') && attr(l, 'TYPE') === 'AUDIO' && attr(l, 'GROUP-ID') === group)
      .map(l => normalizeLang(attr(l, 'LANGUAGE')).split('-')[0]);
    return langs.some(l => ORIGINAL_LANGS.includes(l)) && langs.some(l => ENGLISH_LANGS.includes(l));
  });
}

/** Remove complete VOD segments while keeping the original media timestamps. */
function cutMediaPlaylist(text, ranges) {
  return mediaCutPlan(text, ranges)?.text ?? text;
}

function mediaCutPlan(text, ranges) {
  if (!ranges?.length || !/^#EXT-X-ENDLIST\s*$/m.test(text) ||
      /^#EXT-X-(?:KEY|BYTERANGE|PART|SKIP|START|DATERANGE|DISCONTINUITY-SEQUENCE)(?=[:\r\n])/m.test(text)) return null;

  const header = [];
  const segments = [];
  let pending = [];
  let activeMap = null;
  let elapsed = 0;
  for (const raw of lines(text)) {
    const line = raw.trim();
    if (!line || line === '#EXT-X-ENDLIST') continue;
    if (/^#(?:EXTM3U$|EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS)\b)/.test(line)) {
      header.push(raw);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      activeMap = raw;
    } else if (line.startsWith('#')) {
      pending.push(raw);
    } else {
      const timing = pending.find(tag => tag.trim().startsWith('#EXTINF:'));
      const duration = Number(timing?.trim().slice(8).split(',')[0]);
      if (!Number.isFinite(duration) || duration <= 0) return null;
      const end = elapsed + duration;
      const cut = ranges.some(([from, to]) => elapsed >= from - 0.001 && end <= to + 0.001);
      segments.push({ lines: [...pending, raw], map: activeMap, cut, start: elapsed, end });
      elapsed = end;
      pending = [];
    }
  }

  const firstKept = segments.findIndex(segment => !segment.cut);
  if (firstKept === -1 || !segments.some(segment => segment.cut)) return null;
  const sequence = header.findIndex(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  if (firstKept && sequence !== -1) {
    header[sequence] = `#EXT-X-MEDIA-SEQUENCE:${Number(header[sequence].split(':')[1]) + firstKept}`;
  }

  const out = [...header];
  const spans = [];
  let gap = false;
  let map = null;
  for (const [index, segment] of segments.entries()) {
    if (segment.cut) {
      if (gap) spans.at(-1)[1] = segment.end;
      else spans.push([segment.start, segment.end]);
      gap = true;
      continue;
    }
    if (gap && index !== firstKept && !segment.lines.includes('#EXT-X-DISCONTINUITY')) out.push('#EXT-X-DISCONTINUITY');
    if (segment.map && (gap || segment.map !== map)) out.push(segment.map);
    out.push(...(index === firstKept
      ? segment.lines.filter(line => line.trim() !== '#EXT-X-DISCONTINUITY')
      : segment.lines));
    map = segment.map;
    gap = false;
  }
  return { text: [...out, '#EXT-X-ENDLIST', ''].join('\n'), spans };
}

/**
 * URI of the audio rendition a player starts with for a variant: the
 * DEFAULT=YES (else first) entry of the variant's AUDIO group. Null when the
 * variant has no separate audio.
 * @param {string} master - already language-filtered master playlist
 * @param {string} variantUri - the variant line as written in the master
 */
function defaultAudioUri(master, variantUri) {
  const rows = lines(master);
  const variant = variants(master).find(v => rows[v.uriIndex]?.trim() === variantUri);
  const group = variant && attr(rows[variant.index], 'AUDIO');
  if (!group) return null;
  const audio = rows.filter(row => row.startsWith('#EXT-X-MEDIA:') && attr(row, 'TYPE') === 'AUDIO' &&
    attr(row, 'GROUP-ID') === group && attr(row, 'URI'));
  const pick = audio.find(row => attr(row, 'DEFAULT') === 'YES') || audio[0];
  return pick ? attr(pick, 'URI') : null;
}

function playableRenditions(master) {
  const rows = lines(master);
  const video = variants(master);
  const usedGroups = new Set(video.flatMap(variant => ['AUDIO', 'VIDEO']
    .map(type => attr(rows[variant.index], type))
    .filter(Boolean)));
  const alternates = rows.filter(row => /^#EXT-X-MEDIA:/.test(row) && ['AUDIO', 'VIDEO'].includes(attr(row, 'TYPE')) &&
    usedGroups.has(attr(row, 'GROUP-ID'))).map(row => attr(row, 'URI')).filter(Boolean);
  return [...video.map(variant => rows[variant.uriIndex]?.trim()), ...alternates];
}

/**
 * Add WebVTT subtitle renditions so every HLS player (including external
 * ones that never see Stremio's subtitle list) offers the tracks.
 * @param {string} text - master playlist (must have #EXT-X-STREAM-INF)
 * @param {{ name: string, lang: string, uri: string }[]} subs
 */
function addSubtitleRenditions(text, subs, { preserveOrder = false } = {}) {
  if (!subs.length || !/#EXT-X-STREAM-INF/.test(text)) return text;
  const group = 'miruro-subs';
  const audioLangs = new Set(lines(text)
    .filter(line => line.startsWith('#EXT-X-MEDIA:') && attr(line, 'TYPE') === 'AUDIO')
    .map(line => normalizeLang(attr(line, 'LANGUAGE')).split('-')[0]));
  const priority = sub => {
    const lang = normalizeLang(sub.lang).split('-')[0];
    return lang === 'en' ? 0 : lang !== 'und' && audioLangs.has(lang) ? 1 : 2;
  };
  // Keep the same autoselection flags while putting likely choices first.
  const ordered = subs.map((sub, index) => ({ sub, index }));
  if (!preserveOrder) ordered.sort((a, b) => priority(a.sub) - priority(b.sub) || a.index - b.index);
  const media = ordered.map(({ sub: s, index: i }) =>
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

const SUBTITLE_SEGMENT_SECONDS = 60;
const MAX_SUBTITLE_RUNTIME_SECONDS = 24 * 60 * 60;
const FALLBACK_SUBTITLE_RUNTIME_SECONDS = 3 * 60 * 60;

/** Duration on the source media clock; unknown or broken timing returns zero. */
function playlistDuration(text) {
  let total = 0;
  for (const line of lines(text)) {
    if (!line.trim().startsWith('#EXTINF:')) continue;
    const duration = Number(line.trim().slice(8).split(',')[0]);
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    total += duration;
  }
  return Number.isFinite(total) && total <= MAX_SUBTITLE_RUNTIME_SECONDS ? total : 0;
}

/**
 * Subtitle media playlist in 60-second segments (like the video), each
 * pointing at the same file with a time window, which players handle far
 * better than one segment as long as the episode.
 * @param {(start: number, end: number, last: boolean) => string} uriFor - segment URL for a window
 */
function subtitlePlaylist(uriFor, durationSeconds) {
  const total = Math.ceil(Number.isFinite(durationSeconds) && durationSeconds > 0 && durationSeconds <= MAX_SUBTITLE_RUNTIME_SECONDS
    ? durationSeconds : FALLBACK_SUBTITLE_RUNTIME_SECONDS);
  const out = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${SUBTITLE_SEGMENT_SECONDS}`,
    '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  for (let start = 0; start < total; start += SUBTITLE_SEGMENT_SECONDS) {
    const end = Math.min(total, start + SUBTITLE_SEGMENT_SECONDS);
    out.push(`#EXTINF:${(end - start).toFixed(1)},`, uriFor(start, end, end === total));
  }
  out.push('#EXT-X-ENDLIST', '');
  return out.join('\n');
}

function vttSeconds(t) {
  const m = String(t).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

/**
 * One WebVTT segment for HLS: cues overlapping [start, end) seconds, with an
 * X-TIMESTAMP-MAP tying cue time 0 to the video's first PTS (MPEG-TS starts
 * at e.g. 1.4 s, and strict players drop or misplace cues without the map).
 * @param {string} vtt - full WebVTT text
 * @param {object} opts - { start, end, pts } (pts in 90 kHz units, or null)
 */
function vttSegment(vtt, { start = 0, end = Infinity, pts = null } = {}) {
  const blocks = String(vtt).replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const header = ['WEBVTT'];
  if (Number.isFinite(pts)) header.push(`X-TIMESTAMP-MAP=MPEGTS:${pts},LOCAL:00:00:00.000`);
  const keep = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const timing = lines.findIndex(l => l.includes('-->'));
    if (timing === -1) {
      // STYLE / REGION blocks must stay (NOTE blocks can go).
      if (/^(STYLE|REGION)\b/.test(lines[0])) keep.push(block);
      continue;
    }
    const [from, to] = lines[timing].split('-->').map(x => vttSeconds(x.trim().split(/\s+/)[0]));
    if (from === null || to === null) continue;
    if (to > start && from < end) keep.push(lines.slice(timing).join('\n'));
  }
  return `${header.join('\n')}\n\n${keep.join('\n\n')}\n`;
}

/** First PES presentation timestamp (90 kHz) in the start of an MPEG-TS segment, or null. */
function firstTsPts(buf) {
  if (!buf || buf.length < 188) return null;
  let start = buf.indexOf(0x47);
  let best = null;
  for (let i = start; i >= 0 && i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) break;
    const pusi = buf[i + 1] & 0x40;
    const afc = (buf[i + 3] >> 4) & 3;
    let p = i + 4;
    if (afc === 2 || afc === 3) p += 1 + buf[i + 4];
    if (!pusi || afc === 2 || p + 14 > i + 188) continue;
    if (buf[p] !== 0 || buf[p + 1] !== 0 || buf[p + 2] !== 1) continue;
    const streamId = buf[p + 3];
    if (!((streamId >= 0xc0 && streamId <= 0xef) || streamId === 0xbd)) continue;
    if (!(buf[p + 7] & 0x80)) continue;
    const b = buf.subarray(p + 9, p + 14);
    const pts = ((b[0] >> 1) & 0x07) * 2 ** 30 + (b[1] << 22) + ((b[2] >> 1) << 15) + (b[3] << 7) + (b[4] >> 1);
    if (best === null || pts < best) best = pts;
  }
  return best;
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
  const seen = new Set();
  let format = 'Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text'.toLowerCase().split(',');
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
    const rawText = String(fields.text || '');
    // Effect layers WebVTT can't express (karaoke syllables, vector
    // drawings, animated/clipped typesetting) would flood the screen.
    if (/\\(k[fo]?\d|K\d|p[1-9]|move\(|i?clip\()/.test(rawText)) continue;
    const text = rawText
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nn]/g, '\n')
      .replace(/\\h/g, ' ')
      .replace(/\n(?:[ \t]*\n)+/g, '\n')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/-->/g, '--&gt;')
      .trim();
    if (!text) continue;
    const key = `${start}|${end}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${start} --> ${end}`, text, '');
  }
  return out.join('\n');
}

/** Normalize SRT cue timing and separators; existing WebVTT passes through. */
function srtToVtt(text) {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    .replace(/^[ \t]+$/gm, '');
  if (/^WEBVTT\b/.test(normalized.trimStart())) return normalized.trimStart();
  const cues = [];
  for (const block of normalized.trim().split(/\n{2,}/)) {
    const rows = block.split('\n');
    const timing = rows.findIndex(line => line.includes('-->'));
    if (timing < 0) continue;
    const match = rows[timing].match(/^\s*(\d+:\d{2}:\d{2}[,.]\d{1,3})\s+-->\s+(\d+:\d{2}:\d{2}[,.]\d{1,3})(.*)$/);
    if (!match) continue;
    const body = rows.slice(timing + 1).join('\n').replace(/-->/g, '--&gt;');
    cues.push(`${assTime(match[1])} --> ${assTime(match[2])}${match[3]}\n${body}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

module.exports = {
  normalizeLang,
  stremioLang,
  filterSubtitleLanguages,
  variants,
  audioTags,
  resolutionLabel,
  qualityTags,
  filterQuality,
  filterAudio,
  cutMediaPlaylist,
  mediaCutPlan,
  playableRenditions,
  defaultAudioUri,
  hasOriginalAndEnglish,
  addSubtitleRenditions,
  subtitlePlaylist,
  playlistDuration,
  vttSegment,
  firstTsPts,
  assToVtt,
  srtToVtt
};
