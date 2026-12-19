'use strict';

const { shouldProcessUpsertMessage, APPEND_TRIGGER_FRESH_MS } = require('../../Library/lib/upsert-filter');
const { extractMessageText, unwrapMessageContent } = require('../../Library/lib/message-content');

const RECENT_LIMIT = 1500;

function makeUpsertGate({ isCommand, store, now = Date.now }) {
  const saved = store.get('recent', []);
  const recent = new Map(Array.isArray(saved) ? saved : []);

  return (type, msg) => {
    const { id, remoteJid } = msg?.key || {};
    if (!id || !remoteJid || !msg.message || (type !== 'notify' && type !== 'append')) return null;

    const at = now();
    const key = `${remoteJid}\n${id}`;
    if (recent.get(key) >= at - APPEND_TRIGGER_FRESH_MS) return null;

    const content = unwrapMessageContent(msg.message);
    const text = extractMessageText(content);
    const command = Boolean(content.buttonsResponseMessage || content.listResponseMessage
      || content.templateButtonReplyMessage || content.interactiveResponseMessage
      || (text.trim() && isCommand(text)));
    if (!shouldProcessUpsertMessage(type, msg, at, command)) return null;

    recent.delete(key);
    recent.set(key, at);
    for (const [seen, timestamp] of recent) {
      if (recent.size <= RECENT_LIMIT && timestamp >= at - APPEND_TRIGGER_FRESH_MS) break;
      recent.delete(seen);
    }
    // Save message IDs before routing. A notify and an append can represent
    // the same command, including across a graceful restart.
    store.set('recent', [...recent]);
    return { command, content, text };
  };
}

module.exports = { makeUpsertGate };
