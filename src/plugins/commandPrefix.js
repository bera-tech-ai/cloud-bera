'use strict';

const { Collection } = require('../db');
const settings = new Collection('command_plugin_settings', {});
const PREFIX_KEY = 'prefix';
const MAX_PREFIX_GRAPHEMES = 3;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function isValidPrefix(value) {
  if (typeof value !== 'string' || !value || /\s/u.test(value)) return false;
  const graphemes = [...graphemeSegmenter.segment(value)];
  return graphemes.length <= MAX_PREFIX_GRAPHEMES;
}

function getPrefix() {
  const value = settings.get(PREFIX_KEY, '');
  return isValidPrefix(value) ? value : '';
}

function setPrefix(input) {
  const value = String(input || '').trim();
  if (/^(?:off|none|clear|reset)$/i.test(value)) {
    settings.set(PREFIX_KEY, '');
    return { ok: true, prefix: '' };
  }
  if (!isValidPrefix(value)) {
    return { ok: false, error: 'Use 1–3 non-space characters, including letters, symbols, or emoji; use `off` to clear it.' };
  }
  settings.set(PREFIX_KEY, value);
  return { ok: true, prefix: value };
}

function parseCommand(input) {
  const raw = String(input || '').trim();
  const prefix = getPrefix();
  if (prefix && raw.startsWith(prefix)) {
    return { text: raw.slice(prefix.length).trimStart(), hadPrefix: true, prefix };
  }
  // Keep the old health and menu shortcuts usable when no custom prefix is set.
  if (!prefix && /^[.!/](?:up|ping|ping2|uptime|alive|test|menu|help|commands|normal menu)$/i.test(raw)) {
    return { text: raw.slice(1), hadPrefix: true, prefix };
  }
  return { text: raw, hadPrefix: false, prefix };
}

// Core navigation / button actions always work, with or without the configured
// prefix. Buttons send these exact texts (e.g. 'Main menu', 'Support'), so
// gating them behind the prefix breaks every button tap.
const PREFIX_EXEMPT_EXACT = new Set([
  'menu', 'main menu', 'normal menu', 'all commands', 'commands', 'bot commands',
  'help', 'support', 'help support', 'about', 'about bera', 'bot info',
  'capabilities', 'agent capabilities', 'what can you do',
  'ping', 'ping2', 'up', 'alive', 'uptime', 'test',
]);

function isPrefixExempt(commandText) {
  const text = String(commandText || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (PREFIX_EXEMPT_EXACT.has(text)) return true;
  // Greetings are conversation, never commands — never answer them with a
  // prefix error (ChatBera/AI handles them instead).
  if (/^(?:hi+|hello+|hey+|hallo|habari|jambo|mambo|sasa|niaje|good\s+(?:morning|afternoon|evening|night))\b/.test(text)) return true;
  // Agent/chat calls and category menus never need the prefix (Bera direction).
  if (/^(?:bera|agent)(?:\s|$)/.test(text)) return true;
  if (/^[a-z ]+\s+menu$/.test(text)) return true;
  return /^(?:setprefix(?:\s|$)|owner\s+(?:menu|help|commands)(?:\s|$)|group\s+(?:menu|help|commands)(?:\s|$))/i.test(text);
}

function needsPrefix(parsed) {
  return !!parsed.prefix && !parsed.hadPrefix && !isPrefixExempt(parsed.text);
}

module.exports = { getPrefix, setPrefix, parseCommand, isPrefixExempt, needsPrefix };
