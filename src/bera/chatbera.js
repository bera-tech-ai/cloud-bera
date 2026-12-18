'use strict';
// ChatBera: replies as Bruce Bera. English/Kiswahili natural mix, never Sheng out.
const { Collection } = require('../db');
const store = new Collection('bera_chatbera', { enabled: {}, groupEnabled: false, voiceChats: {}, voiceReplies: {}, statusView: true, statusLike: false, replyCounts: {} });
const get = () => ({ enabled: {}, groupEnabled: false, voiceChats: {}, voiceReplies: {}, statusView: true, statusLike: false, replyCounts: {}, ...store.all() });
const save = (s) => { for (const [k, v] of Object.entries(s)) store.set(k, v); };
const PERSONA = `You are replying as Bruce Bera (Bera), founder of Bera Tech, software developer. Reply in first person as Bruce, natural and brief. Use English or Kiswahili or a natural mix matching the sender. Never use Sheng. Never claim to be an AI assistant in ChatBera mode. Only use facts given; do not invent personal details.`;
function setChatEnabled(chatId, on) { const s = get(); s.enabled[chatId] = !!on; save(s); return s.enabled[chatId]; }
function setGroupEnabled(on) { const s = get(); s.groupEnabled = !!on; save(s); return s.groupEnabled; }
function setVoiceChat(chatId, on) { const s = get(); s.voiceChats[chatId] = !!on; save(s); return s.voiceChats[chatId]; }
function setVoiceReply(senderJid, on) { const s = get(); s.voiceReplies[senderJid] = !!on; save(s); return s.voiceReplies[senderJid]; }
function setStatus(view, like) { const s = get(); if (view !== null && view !== undefined) s.statusView = !!view; if (like !== null && like !== undefined) s.statusLike = !!like; save(s); return { statusView: s.statusView, statusLike: s.statusLike }; }
function isEnabledForChat({ chatId, isGroup }) {
  const s = get();
  if (s.enabled[chatId] === false) return false; // explicit per-chat off wins
  if (s.enabled[chatId] === true) return true; // 'chatbera here' alone is enough
  return !!(isGroup && s.groupEnabled); // 'chatbera group on' covers groups
}
function shouldReply({ chatId, isGroup, fromMe, agentClaimed, allowOwn = false, isBotMessage = false }) {
  if (agentClaimed || isBotMessage) return false;
  // Owner's own typed messages may be answered when ChatBera is on for the
  // chat (allowOwn, set by caller after bot-output check); bot output never.
  if (fromMe && !allowOwn) return false;
  return isEnabledForChat({ chatId, isGroup });
}
function voiceDecision({ chatId, isGroup, senderJid, fromVoiceNote = false, autoOnly = false }) {
  const s = get();
  // Explicit voice auto off wins: text replies.
  if (isGroup && s.voiceChats[chatId] === false) return false;
  if (!isGroup && s.voiceReplies[senderJid] === false) return false;
  if (isGroup && s.voiceChats[chatId] === true) return true; // group voice: anyone, no tag needed
  if (!isGroup && s.voiceReplies[senderJid] === true) return true; // PM per sender
  if (autoOnly) return false; // agent/bera: voice only when voice auto is on
  if (fromVoiceNote) return true;
  return (Number(s.replyCounts[chatId]) || 0) < 3;
}
// Send reply as voice note when decision says so, text otherwise / on TTS
// failure. tts injectable for tests.
async function sendVoiceOrText({ sock, chatId, msg, replyText, decision, tts = ttsBuffer }) {
  if (decision) {
    try {
      const buf = await tts(replyText);
      const sent = await sock.sendMessage(chatId, { audio: buf, mimetype: 'audio/mpeg', ptt: true }, { quoted: msg });
      return { sent, voice: true };
    } catch { /* fall through to text */ }
  }
  const sent = await sock.sendMessage(chatId, { text: replyText }, { quoted: msg });
  return { sent, voice: false };
}
function countReply(chatId) { const s = get(); s.replyCounts[chatId] = (Number(s.replyCounts[chatId]) || 0) + 1; save(s); return s.replyCounts[chatId]; }
async function ttsBuffer(text, lang = 'en') {
  // msedge-tts is already a dependency; graceful failure -> caller falls back to text.
  const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
  const tts = new MsEdgeTTS();
  await tts.setMetadata(lang === 'sw' ? 'sw-KE-ZuriNeural' : 'en-KE-AsiliaNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(String(text).slice(0, 1200));
  const chunks = []; for await (const c of audioStream) chunks.push(c);
  return Buffer.concat(chunks);
}
async function handleStatus(sock, msg) {
  const s = get(); if (!s.statusView && !s.statusLike) return { viewed: false, liked: false };
  let viewed = false, liked = false;
  if (s.statusView) { await sock.readMessages([msg.key]); viewed = true; }
  if (s.statusLike) { await sock.sendMessage('status@broadcast', { react: { text: '❤️', key: msg.key } }, { statusJidList: [msg.key.participant || msg.key.remoteJid] }); liked = true; }
  return { viewed, liked };
}
module.exports = { PERSONA, get, setChatEnabled, setGroupEnabled, setVoiceChat, setVoiceReply, setStatus, isEnabledForChat, shouldReply, voiceDecision, sendVoiceOrText, countReply, ttsBuffer, handleStatus, _store: store };
