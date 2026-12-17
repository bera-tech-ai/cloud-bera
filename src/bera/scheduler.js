'use strict';
// Bera scheduled promo / broadcasts / reminders / cron.
// Persisted in base Collection JSON store; restart resume via startLoops(sock).
// Truthful status: delivery counts only increment after sock.sendMessage resolves.
const crypto = require('crypto');
const { Collection } = require('../db');
const promos = new Collection('bera_promos', { list: [] });
const reminders = new Collection('bera_reminders', { list: [] });
const pending = new Collection('bera_pending', { list: [] });
const PACE_MS = Number(process.env.BERA_BROADCAST_PACE_MS || 4000);
const CONFIRM_TTL_MS = 2 * 60 * 1000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const id = () => crypto.randomBytes(4).toString('hex');
const now = () => Date.now();

function parseDelay(text) {
  const m = String(text || '').match(/\bin\s+(\d+)\s*(min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/i);
  if (!m) return null;
  const n = Number(m[1]); const u = m[2].toLowerCase();
  const mult = u.startsWith('min') ? 60000 : u.startsWith('h') ? 3600000 : 86400000;
  return { delayMs: n * mult, label: `${n} ${u}` };
}
function parsePromoInstruction(text) {
  const raw = String(text || '').trim();
  const d = parseDelay(raw);
  const caption = raw.replace(/\bin\s+\d+\s*(min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/i, '').trim();
  return { caption, delayMs: d ? d.delayMs : null, label: d ? d.label : null };
}
function createPending(kind, payload, ownerJid) {
  const token = id();
  const list = pending.get('list', []).filter(p => p.expiresAt > now());
  list.push({ token, kind, payload, ownerJid, createdAt: now(), expiresAt: now() + CONFIRM_TTL_MS });
  pending.set('list', list);
  return token;
}
function takePending(token, ownerJid) {
  const list = pending.get('list', []);
  const i = list.findIndex(p => p.token === token && p.expiresAt > now() && (!ownerJid || p.ownerJid === ownerJid));
  if (i < 0) return null;
  const [item] = list.splice(i, 1); pending.set('list', list); return item;
}
function schedulePromo({ caption, imageUrl = null, delayMs, groups = 'all', ownerJid }) {
  const item = { id: id(), caption: String(caption || ''), imageUrl, groups, ownerJid, dueAt: now() + delayMs, status: 'scheduled', createdAt: now(), sent: 0, failed: 0 };
  const list = promos.get('list', []); list.push(item); promos.set('list', list); return item;
}
const listPromos = () => promos.get('list', []);
function cancelPromo(pid) { const l = listPromos(); const i = l.findIndex(p => p.id === pid && p.status === 'scheduled'); if (i < 0) return false; l[i].status = 'cancelled'; promos.set('list', l); return true; }
async function groupJids(sock, groups) {
  if (Array.isArray(groups) && groups.length) return groups;
  const all = await sock.groupFetchAllParticipating();
  return Object.keys(all || {});
}
async function sendPosterOrText(sock, jid, { caption, imageUrl, imageBuffer }) {
  // Poster + exact caption, no card/header/footer. >1024 chars: caption then overflow raw text.
  if (imageBuffer || imageUrl) {
    const cap = String(caption || '').slice(0, 1024);
    await sock.sendMessage(jid, { image: imageBuffer || { url: imageUrl }, caption: cap });
    const rest = String(caption || '').slice(1024);
    if (rest) await sock.sendMessage(jid, { text: rest });
  } else {
    await sock.sendMessage(jid, { text: String(caption || '') });
  }
}
async function broadcast(sock, { caption, imageUrl = null, imageBuffer = null, groups = 'all', paceMs = PACE_MS }) {
  const jids = await groupJids(sock, groups);
  let sent = 0, failed = 0; const errors = [];
  for (const jid of jids) {
    try { await sendPosterOrText(sock, jid, { caption, imageUrl, imageBuffer }); sent++; }
    catch (e) { failed++; errors.push(`${jid}: ${e.message}`); }
    if (paceMs > 0) await sleep(paceMs);
  }
  return { total: jids.length, sent, failed, errors };
}
async function deliverDuePromos(sock, at = now()) {
  const list = listPromos(); let changed = false; const results = [];
  for (const p of list) {
    if (p.status !== 'scheduled' || p.dueAt > at) continue;
    p.status = 'sending'; changed = true;
    try { const r = await broadcast(sock, p); p.sent = r.sent; p.failed = r.failed; p.status = r.failed && !r.sent ? 'failed' : 'sent'; results.push({ id: p.id, ...r }); }
    catch (e) { p.status = 'failed'; p.error = e.message; results.push({ id: p.id, error: e.message }); }
  }
  if (changed) promos.set('list', list);
  return results;
}
// Reminders + simple cron (daily HH:MM Africa/Nairobi approximated by local server time; stored repeat)
function createReminder({ text, delayMs = null, dueAt = null, chatId, ownerJid, repeat = null }) {
  const item = { id: id(), text: String(text || ''), chatId, ownerJid, dueAt: dueAt || now() + (delayMs || 60000), repeat, status: 'scheduled', createdAt: now() };
  const list = reminders.get('list', []); list.push(item); reminders.set('list', list); return item;
}
const listReminders = (ownerJid) => reminders.get('list', []).filter(r => !ownerJid || r.ownerJid === ownerJid);
function cancelReminder(rid) { const l = reminders.get('list', []); const i = l.findIndex(r => r.id === rid && r.status === 'scheduled'); if (i < 0) return false; l[i].status = 'cancelled'; reminders.set('list', l); return true; }
async function deliverDueReminders(sock, at = now()) {
  const list = reminders.get('list', []); let changed = false; const out = [];
  for (const r of list) {
    if (r.status !== 'scheduled' || r.dueAt > at) continue;
    try { await sock.sendMessage(r.chatId, { text: `⏰ *Reminder*\n${r.text}` }); out.push({ id: r.id, sent: true }); }
    catch (e) { out.push({ id: r.id, sent: false, error: e.message }); }
    if (r.repeat === 'daily') r.dueAt = at + 86400000; else if (r.repeat === 'weekly') r.dueAt = at + 604800000; else r.status = 'sent';
    changed = true;
  }
  if (changed) reminders.set('list', list);
  return out;
}
let timers = [];
function startLoops(sock) {
  stopLoops();
  const tick = async () => { try { await deliverDuePromos(sock); await deliverDueReminders(sock); } catch {} };
  timers.push(setInterval(tick, 15000)); tick();
  return true;
}
function stopLoops() { timers.forEach(clearInterval); timers = []; }
module.exports = { parseDelay, parsePromoInstruction, createPending, takePending, schedulePromo, listPromos, cancelPromo, broadcast, deliverDuePromos, createReminder, listReminders, cancelReminder, deliverDueReminders, startLoops, stopLoops, sendPosterOrText, PACE_MS, CONFIRM_TTL_MS, _stores: { promos, reminders, pending } };
