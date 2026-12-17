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
function shouldReply({ chatId, isGroup, fromMe, agentClaimed }) {
  if (fromMe || agentClaimed) return false;
  const s = get();
  const on = s.enabled[chatId] === true;
  if (!on) return false;
  if (isGroup && !s.groupEnabled) return false;
  return true;
}
function voiceDecision({ chatId, isGroup, senderJid, fromVoiceNote = false }) {
  const s = get();
  if (isGroup && s.voiceChats[chatId] === true) return true; // group voice: anyone, no tag needed
  if (!isGroup && s.voiceReplies[senderJid] === true) return true; // PM per sender
  if (fromVoiceNote) return true;
  return (Number(s.replyCounts[chatId]) || 0) < 3;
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
module.exports = { PERSONA, get, setChatEnabled, setGroupEnabled, setVoiceChat, setVoiceReply, setStatus, shouldReply, voiceDecision, countReply, ttsBuffer, handleStatus, _store: store };
