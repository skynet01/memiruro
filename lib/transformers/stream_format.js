/**
 * Stream name/description templates with drop-in tags.
 *
 * Tags are replaced, then each line is trimmed, repeated spaces collapse and
 * empty lines disappear, so a tag with no value never leaves a gap.
 */

const DEFAULT_NAME = '{addon}\n{option} {resolution}';
const DEFAULT_DESCRIPTION = '{backup}\n{flag} {audio}{burned}\n{tags} {audiotags}\n⌚ {duration}';
const MAX_TEMPLATE = 300;

const TAGS = {
  addon: 'Addon name (Miruro)',
  option: 'Original, Dub or Multi-audio',
  flag: 'Audio language flag(s), e.g. 🇯🇵 or 🇬🇧',
  audio: 'Japanese audio or English dub',
  burned: '", English subtitles burned in" when they are',
  resolution: 'Best resolution: 4K, 1080p, 720p, 480p',
  tags: 'Video tags: resolution, HDR, DV, HEVC, AV1',
  audiotags: 'Audio codec and channels, e.g. DD+ 2.0, FLAC 2.0, AAC 5.1',
  quality: 'Your quality setting (Auto, Best, up to 1080p...)',
  duration: 'Episode length, e.g. 24 min',
  provider: 'Source picked for this entry, when known',
  backup: '"Backup 1", "Backup 2" on Direct backup entries',
  route: 'Direct, Server or Cloudflare',
  subtitles: 'Subtitle track count, e.g. 18 subtitles',
  skip: 'Intro and outro times for the selected source'
};

function sanitizeTemplate(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/\\n/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F]/g, '').slice(0, MAX_TEMPLATE);
  return cleaned.trim() ? cleaned : fallback;
}

/**
 * @param {string} template
 * @param {object} values - tag -> string
 */
function render(template, values) {
  return template
    .replace(/\{(\w+)\}/g, (match, tag) => (tag in TAGS ? String(values[tag] ?? '') : match))
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').replace(/^[\s,·|-]+|[\s,·|-]+$/g, '').trim())
    .filter(line => line && !/^⌚\s*$/.test(line))
    .join('\n');
}

module.exports = { DEFAULT_NAME, DEFAULT_DESCRIPTION, TAGS, render, sanitizeTemplate };
