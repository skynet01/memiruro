/**
 * Stream name/description templates with drop-in tags.
 *
 * Tags are replaced, then each line is trimmed, repeated spaces collapse and
 * empty lines disappear, so a tag with no value never leaves a gap.
 */

const { DEFAULT_NAME, DEFAULT_DESCRIPTION, TAGS } = require('../constants');
const MAX_TEMPLATE = 300;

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
