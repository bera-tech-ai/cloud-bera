'use strict';
// Shared Agent Bera actions (parity with cloud-bera agent): pin, forward,
// send-to with confirmation handled by caller, status post, member lookup
// without tagging, settings toggles, backup, permanent project memory,
// Casper media downloaders. Truthful: success only after WhatsApp accepts.
const fs = require('fs');
const path = require('path');
const { Collection } = require('../db');

const CASPER_BASE = (process.env.XCASPER_BASE_URL || process.env.CASPER_BASE_URL || 'https://apiz.xcasper.space').replace(/\/$/, '');

async function casperPost(pathname, body, timeoutMs = 60000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${CASPER_BASE}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'BeraAI/3.0' },
      body: JSON.stringify(body || {}),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Casper HTTP ${res.status}`);
    return data?.data || data?.result || data;
  } finally { clearTimeout(timer); }
}

function findUrl(obj, depth = 0) {
  if (depth > 5 || obj == null) return '';
  if (typeof obj === 'string') return /^https?:\/\//.test(obj) ? obj : '';
  if (Array.isArray(obj)) { for (const v of obj) { const u = findUrl(v, depth + 1); if (u) return u; } return ''; }
  if (typeof obj === 'object') {
    for (const k of ['url', 'download_url', 'downloadUrl', 'audio', 'video', 'mp3', 'mp4', 'link', 'result', 'data']) {
      if (k in obj) { const u = findUrl(obj[k], depth + 1); if (u) return u; }
    }
    for (const v of Object.values(obj)) { const u = findUrl(v, depth + 1); if (u) return u; }
  }
  return '';
}

async function casperChat(prompt) {
  const endpoints = [
    ['/api/ai/deepseek', { query: prompt, model: 'v4-flash' }],
    ['/api/ai/publicai-chat', { message: prompt }],
    ['/api/ai/gemini', { query: prompt }],
    ['/api/ai/keithai', { prompt }],
  ];
  const extract = (data, depth = 0) => {
    if (depth > 6 || data == null) return '';
    if (typeof data === 'string') return data.trim();
    if (Array.isArray(data)) { for (const v of data) { const t = extract(v, depth + 1); if (t) return t; } return ''; }
    if (typeof data !== 'object') return '';
    for (const k of ['reply', 'result', 'response', 'answer', 'text', 'content', 'message', 'output', 'data']) {
      if (!(k in data)) continue;
      const v = data[k];
      if (typeof v === 'string' && v.trim().length > 1) return v.trim();
      if (v && typeof v === 'object') { const t = extract(v, depth + 1); if (t) return t; }
    }
    return '';
  };
  const errors = [];
  for (const [pathname, params] of endpoints) {
    try {
      const qs = new URLSearchParams(params).toString();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 45000);
      try {
        const res = await fetch(`${CASPER_BASE}${pathname}?${qs}`, { headers: { 'user-agent': 'BeraAI/3.0' }, signal: ctrl.signal });
        const data = await res.json().catch(() => null);
        const text = extract(data);
        if (text) return { ok: true, text };
        errors.push(`${pathname}: empty`);
      } finally { clearTimeout(timer); }
    } catch (e) { errors.push(`${pathname}: ${e.message}`); }
  }
  return { ok: false, error: `Casper AI unavailable (${errors.join('; ')})` };
}

const CASPER_DOWNLOADERS = {
  'youtube-audio': '/api/downloaders/youtube-audio',
  'youtube-video': '/api/downloaders/youtube-video',
  yt: '/api/downloaders/yt',
  tiktok: '/api/downloaders/tiktokdl2',
  instagram: '/api/downloaders/igdl',
};

async function casperDownload(kind, url) {
  const pathname = CASPER_DOWNLOADERS[kind];
  if (!pathname) return { ok: false, error: `Unknown downloader ${kind}` };
  if (!/^https?:\/\//.test(String(url || ''))) return { ok: false, error: 'Send a valid link.' };
  try {
    const data = await casperPost(pathname, { url });
    const mediaUrl = findUrl(data);
    if (!mediaUrl) return { ok: false, error: 'Casper returned no downloadable media for that link.' };
    return { ok: true, url: mediaUrl, title: data?.title || data?.name || '' };
  } catch (e) { return { ok: false, error: `Download failed: ${e.message}` }; }
}

async function pinMessage(sock, chatId, key, pin = true) {
  if (!key?.id) return { ok: false, error: 'Reply to the message to pin it.' };
  await sock.sendMessage(chatId, { pin: { type: pin ? 1 : 2, time: 604800, key } });
  return { ok: true, pinned: pin };
}

function toJid(target) {
  const t = String(target || '').trim();
  if (/@(s\.whatsapp\.net|g\.us|lid)$/.test(t)) return t;
  const digits = t.replace(/\D/g, '');
  return digits.length >= 9 ? `${digits}@s.whatsapp.net` : '';
}

async function sendTo(sock, target, text) {
  const jid = toJid(target);
  if (!jid) return { ok: false, error: 'Give a phone number with country code or a group JID.' };
  if (!String(text || '').trim()) return { ok: false, error: 'Nothing to send.' };
  const sent = await sock.sendMessage(jid, { text: String(text) });
  return { ok: !!sent?.key, to: jid, id: sent?.key?.id || null };
}

async function statusPost(sock, { text, imageUrl } = {}) {
  if (imageUrl) {
    const sent = await sock.sendMessage('status@broadcast', { image: { url: imageUrl }, caption: text || '' });
    return { ok: !!sent?.key, id: sent?.key?.id || null };
  }
  if (!String(text || '').trim()) return { ok: false, error: 'Usage: statuspost <text>' };
  const sent = await sock.sendMessage('status@broadcast', { text: String(text) });
  return { ok: !!sent?.key, id: sent?.key?.id || null };
}

async function memberLookup(sock, groupJid, query) {
  const meta = await sock.groupMetadata(groupJid);
  const q = String(query || '').trim().toLowerCase();
  const rows = (meta.participants || []).map((p) => ({
    jid: p.id,
    number: String(p.id || '').split('@')[0],
    admin: !!p.admin,
    name: p.notify || p.name || '',
  }));
  const hits = q
    ? rows.filter((r) => r.number.includes(q.replace(/\D/g, '') || '\0') || r.name.toLowerCase().includes(q))
    : rows;
  // No mentions array is ever attached: lookup never tags anyone.
  return { ok: true, group: meta.subject || groupJid, total: rows.length, hits: hits.slice(0, 30) };
}

// Settings toggles persisted; autoread/autotyping also drive autoPresence.
const settingsStore = new Collection('bera_settings', { autoread: true, autotyping: true, autobio: false, anticall: false, antiviewonce: false });
function getSettings() {
  return { autoread: true, autotyping: true, autobio: false, anticall: false, antiviewonce: false, ...settingsStore.all() };
}
function setSetting(key, enabled) {
  const s = getSettings();
  if (!(key in s)) return { ok: false, error: `Unknown setting ${key}. Try: ${Object.keys(s).join(', ')}` };
  s[key] = !!enabled;
  for (const [k, v] of Object.entries(s)) settingsStore.set(k, v);
  try {
    const autoPresence = require('../features').autoPresence;
    if (key === 'autoread') autoPresence.setAutoReadEnabled(!!enabled);
    if (key === 'autotyping') autoPresence.setTypingEnabled(!!enabled);
  } catch {}
  return { ok: true, settings: s };
}

// Permanent project memory (Agent Bera remembers projects it built).
const projectsStore = new Collection('bera_projects', { list: [] });
function rememberProject(project) {
  const list = projectsStore.get('list', []);
  const entry = {
    name: String(project?.name || 'project'),
    repo: project?.repo || null,
    deployment: project?.deployment || null,
    notes: project?.notes || '',
    updatedAt: new Date().toISOString(),
    revisions: [...(project?.revisions || []), { at: new Date().toISOString(), note: project?.notes || 'saved' }],
  };
  const i = list.findIndex((p) => p.name.toLowerCase() === entry.name.toLowerCase());
  if (i >= 0) { entry.revisions = [...(list[i].revisions || []), ...entry.revisions]; list[i] = { ...list[i], ...entry }; }
  else list.push(entry);
  projectsStore.set('list', list);
  return { ok: true, project: entry, total: list.length };
}
function listProjects() { return { ok: true, projects: projectsStore.get('list', []) }; }

// Backup: zip data/ only — never sessions or secrets.
async function makeBackup() {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  const dataDir = path.join(__dirname, '..', '..', 'data');
  let files = 0;
  if (fs.existsSync(dataDir)) {
    for (const name of fs.readdirSync(dataDir)) {
      if (/session|secret|credential|\.env/i.test(name)) continue;
      const full = path.join(dataDir, name);
      if (fs.statSync(full).isFile()) { zip.addLocalFile(full, 'data'); files++; }
    }
  }
  const buffer = zip.toBuffer();
  return { ok: true, buffer, files, bytes: buffer.length, fileName: `bera-backup-${new Date().toISOString().slice(0, 10)}.zip` };
}

module.exports = {
  CASPER_BASE, casperPost, casperChat, casperDownload, findUrl,
  pinMessage, toJid, sendTo, statusPost, memberLookup,
  getSettings, setSetting, rememberProject, listProjects, makeBackup,
};
