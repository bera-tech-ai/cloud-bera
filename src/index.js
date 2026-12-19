// Suppress noisy libsignal session lifecycle logs that are printed via console.
(() => {
  const noisy = /^(Closing session:|Removing old closed session:|Closing open session in favor of incoming prekey bundle$|Decrypted message with closed session\.|Failed to decrypt message with any known session|Session error:)/;
  // libsignal logs every failed ratchet attempt via console.error; a single
  // undecryptable backlog message can print dozens of identical "Bad MAC"
  // stacks. These are handled internally by Baileys, so keep them out of stdout.
  for (const method of ['info', 'log', 'warn', 'error']) {
    const original = console[method];
    if (typeof original !== 'function') continue;
    console[method] = (...args) => {
      try {
        const first = args[0];
        if (typeof first === 'string' && noisy.test(first)) return;
      } catch {}
      return original.apply(console, args);
    };
  }
})();

const { proto } = require('@lordeagle21/baileys');
const config = require('./config');
const logger = require('./logger');
const { connect, closeActiveSocket, beginShutdown, isActiveSocket } = require('./whatsapp/connection');
const { makeUpsertGate } = require('./whatsapp/upsert');
const { makeRouter, isCoreMenuCommand, stripBotAddress } = require('./core/router');
const commandPlugins = require('./plugins');
const groupCommands = require('./plugins/groupCommands');
const reminders = require('./features').reminders;
const birthdays = require('./features').birthdays;
const obsidian = require('./features').obsidian;
const mcpManager = require('./mcp/mcpManager');
const selfheal = require('./features').selfheal;
const names = require('./features').names;
const { Collection } = require('./db');
const { numFromJid, isGroupJid } = require('./utils/helpers');
const jidResolver = require('./utils/jidResolver');
const { flushAllSync } = require('./db');
const chatFont = require('./utils/chatFont');
const messageTracker = require('./features').messageTracker;
const { starboard } = require('./features').optionalFeatures;
const autoPresence = require('./features').autoPresence;
const beraScheduler = require('./bera/scheduler');
const chatbera = require('./bera/chatbera');
const autoreply = require('./features').autoreply;

/** Best-effort profile picture fetch — returns a URL or null (many users restrict this). */
async function getProfilePic(sock, jid) {
  try {
    return await sock.profilePictureUrl(jid, 'image');
  } catch {
    return null; // no picture, or privacy settings block it — not an error worth logging
  }
}

const { AIClient, getActiveProvider } = require('./ai/client');
const aiClient = new AIClient();
let shuttingDown = false;

// Runtime self-healing: on an uncaught exception, attempt a guarded syntax repair,
// then exit so supervisor.js can restart the process cleanly.
let healingFatal = false;
process.on('uncaughtException', async (err) => {
  logger.error({ err: err.message, stack: err.stack }, 'uncaught exception');
  if (healingFatal) return process.exit(1);
  healingFatal = true;
  try {
    const res = await selfheal.repair(aiClient, `Runtime crash: ${err.message}\n${err.stack || ''}`);
    logger.warn({ repaired: res.repaired, changed: res.changed || [] }, 'runtime self-heal result');
  } catch (e) {
    logger.error({ err: e.message }, 'runtime self-heal failed');
  }
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error({ err: String(reason?.message || reason) }, 'unhandled promise rejection');
});

// startup self-check: diagnose syntax regressions before connecting
selfheal.healthCheck().then(r => logger.info({ ok: r.ok, checked: r.checked, failures: r.failures?.length || 0 }, 'startup self-check')).catch(e => logger.warn({ err: e.message }, 'startup self-check failed'));

async function main() {
  logger.info('Bera AI starting (built by Bruce Bera)...');
  // Default ON: auto-read and auto status view both start ON, even if a
  // stored setting had either off. Log it so pm2 logs show the state.
  try {
    const presence = autoPresence.ensureDefaultsOn();
    logger.info({ autoRead: presence.autoRead, statusView: presence.statusView }, 'auto-read and auto status view are ON by default');
  } catch (e) { logger.warn({ err: e.message }, 'could not set auto-read / auto status view defaults'); }
  try {
    if (typeof obsidian.repairModeState === 'function') obsidian.repairModeState();
    // Heal corrupted private lock from older builds so the bot answers again
    if (obsidian.isGlobalPrivate()) {
      const mode = obsidian.getGlobalMode();
      logger.warn({ mode }, 'healing: clearing stuck private/lockdown so public replies work — owner can say private again');
      obsidian.store.set('mode', 'public');
      obsidian.store.set('lockdown', false);
      obsidian.store.set('scope', 'all');
    }
  } catch (e) { logger.warn({ err: e.message }, 'mode repair failed'); }

  const provider = getActiveProvider();
  logger.info(`   Model → ${provider.model} via ${provider.name} (${provider.baseUrl})`);
  try {
    const nOk = !!(process.env.NETLIFY_TOKEN || process.env.NETLIFY_AUTH_TOKEN);
    const vOk = !!(process.env.VERCEL_TOKEN || process.env.VERCEL_API_TOKEN || process.env.VERCEL_API_KEY);
    logger.info({ netlify: nOk, vercel: vOk }, 'deploy backends (static sites)');
  } catch {}


  // This owner-controlled privacy toggle persists across restarts; report it at startup so restrictions are not mistaken for a bot failure.
  if (obsidian.isGlobalPrivate()) {
    logger.warn('🔒 STARTUP NOTICE: global mode is PRIVATE/LOCKDOWN — only the owner will get replies. DM "public" (as owner) to restore normal responses.');
  }
  const scope = obsidian.getResponseScope();
  if (scope !== 'all') {
    logger.warn({ scope }, `🎯 STARTUP NOTICE: response scope is "${scope}", not "all" — non-owner messages outside that scope are ignored.`);
  }

  // MCP servers connect in parallel with everything else below; a slow/failed
  // MCP server never blocks WhatsApp from coming up. Tools from any server that
  // connects in time are available from the very first message.
  mcpManager.init().then(() => {
    const connected = mcpManager.listServers().filter((s) => s.status === 'connected');
    if (connected.length) logger.info({ servers: connected.map((s) => s.name) }, 'mcp: ready');
  }).catch((e) => logger.warn({ err: e.message }, 'mcp: init failed'));

  // Retry connect() instead of exiting on the first failure. Under PM2 a
  // missing pairing number or a transient version-fetch failure used to be
  // a fatal startup error, so the supervisor/PM2 restarted the process in
  // a loop and the bot never connected. Now it waits and retries.
  const acceptUpsert = makeUpsertGate({
    store: new Collection('incoming_messages', { recent: [] }),
    isCommand: (text) => {
      const clean = stripBotAddress(text, config.behavior?.botNames || ['bera', 'agent']);
      const parsed = commandPlugins.parseCommand(clean);
      return parsed.hadPrefix || isCoreMenuCommand(parsed.text) || commandPlugins.isExplicitCommand(clean);
    },
  });
  let connectAttempt = 0;
  while (!shuttingDown) {
    try {
      await connect((sock) => {
    // Capture every message key returned by Baileys. This is what makes
    // "delete all my messages" reliable across text/media/tool/game sends,
    // instead of only tracking the router's text helper.
    if (!sock.__beraAiSendTrackerInstalled) {
      const originalSendMessage = sock.sendMessage.bind(sock);
      // Keep messages ordered per chat without adding an artificial delay.
      const sendQueues = new Map();
      sock.sendMessage = async (...args) => {
        const jid = String(args[0] || '');
        const content = args[1] || {};
        const isDelete = !!content?.delete;
        const previous = sendQueues.get(jid) || Promise.resolve();
        let release;
        const current = new Promise(resolve => { release = resolve; });
        sendQueues.set(jid, current);
        await previous.catch(() => {});
        try {
          const result = await originalSendMessage(...args);
          if (result?.key && !isDelete) messageTracker.record(result.key);
          return result;
        } finally {
          release();
          if (sendQueues.get(jid) === current) sendQueues.delete(jid);
          if (sendQueues.size > 500) sendQueues.clear();
        }
      };
      sock.__beraAiSendTrackerInstalled = true;
      logger.info('outbound message ordering enabled');
    }

    const senderNameCache = new Map();
    const senderName = (jid, groupId) => {
      const fromNames = names.getName(jid, groupId);
      if (fromNames) return fromNames;
      return senderNameCache.get(numFromJid(jid)) || '';
    };

    sock.ev.on('contacts.update', (updates) => {
      for (const u of updates) {
        if (u.id && u.notify) senderNameCache.set(numFromJid(u.id), u.notify);
      }
    });

    // capture push names from incoming messages (more reliable than contacts.update)
    sock.ev.on('messages.upsert', (m) => {
      try {
        if (m.type !== 'notify') return;
        for (const msg of m.messages || []) {
          const from = msg.key?.participant || msg.key?.remoteJid;
          if (from && msg.pushName) names.rememberPush(from, msg.pushName);
        }
      } catch {}
    });

    const router = makeRouter({ sock, aiClient, senderName, stop: stopBot });
    let loggedInbound = false;
    let loggedMissingBody = false;
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const msg of messages || []) {
        if (!isActiveSocket(sock)) return;
        try {
          const key = msg?.key;
          const remoteJid = key?.remoteJid;
          if (remoteJid === 'status@broadcast') {
            if (type === 'notify' && !key.fromMe && (autoPresence.isStatusViewEnabled() || chatbera.get().statusLike)) {
              void chatbera.handleStatus(sock, msg).catch((error) => logger.warn({ err: error.message }, 'status view failed'));
            }
            continue;
          }
          if (remoteJid?.endsWith('@broadcast') || remoteJid?.endsWith('@newsletter')) continue;
          if (key?.id && msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT && !loggedMissingBody) {
            loggedMissingBody = true;
            logger.warn({ type }, 'WhatsApp delivered an encrypted message without a readable payload');
          }
          const incoming = acceptUpsert(type, msg);
          if (!incoming) continue;

          if (!loggedInbound) {
            loggedInbound = true;
            logger.info({ type, fromMe: !!key.fromMe, command: incoming.command }, 'first WhatsApp message accepted for routing');
          }

          const { content, command } = incoming;
          if (!key.fromMe && !content.protocolMessage && !content.reactionMessage && !content.pollUpdateMessage
            && autoPresence.isAutoReadEnabled()) {
            const participant = key.participant || key.participantPn || key.participantAlt;
            // Receipts are optional. A slow receipt must not block a command.
            void Promise.resolve().then(() => typeof sock.sendReceipt === 'function'
              ? sock.sendReceipt(remoteJid, participant, [key.id], 'read')
              : sock.readMessages?.([{ ...key, participant }]))
              .catch((error) => logger.warn({ err: error.message }, 'automatic read receipt failed'));
          }

          // ChatBera: per-chat persona replies (group voice replies to anyone when enabled)
          try {
            const cbMsg = content;
            let cbText = cbMsg?.conversation || cbMsg?.extendedTextMessage?.text || '';
            const cbVoiceNote = !!(cbMsg?.audioMessage || cbMsg?.ptvMessage);
            // Quoted reply to another user: carry quoted context so the
            // reply makes sense (router does the same for agent calls).
            const cbQuoted = cbMsg?.extendedTextMessage?.contextInfo?.quotedMessage;
            const cbQuotedText = String(cbQuoted?.conversation || cbQuoted?.extendedTextMessage?.text || cbQuoted?.imageMessage?.caption || cbQuoted?.videoMessage?.caption || '').trim();
            const cbGroup = remoteJid.endsWith('@g.us');
            const agentClaimed = command || /^\s*(?:bera|agent)\b/i.test(cbText) || cbText.trim().startsWith('.');
            // ChatBera on for this chat: normal messages (no prefix) go to
            // ChatBera, including the owner's own typed messages. Bot output
            // is tracked and never re-triggers a reply (loop guard).
            const isBotMessage = !!key.fromMe && (autoreply.isBotMessage(msg) || messageTracker.list(remoteJid).some(sentKey => sentKey.id === key.id));
            if ((cbText || cbVoiceNote) && chatbera.shouldReply({ chatId: remoteJid, isGroup: cbGroup, fromMe: !!msg.key?.fromMe, agentClaimed, allowOwn: true, isBotMessage })) {
              const sender = msg.key?.participant || remoteJid;
              if (!cbText && cbVoiceNote) {
                // Incoming voice note in a ChatBera chat: transcribe, then answer.
                try {
                  const { downloadMediaMessage } = require('@lordeagle21/baileys');
                  const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
                  const transcript = await require('./features').tts.transcribe(buf, cbMsg.audioMessage?.mimetype || 'audio/ogg');
                  cbText = String(transcript || '').trim() || '[User sent a voice note but transcription failed. Ask them briefly to type it, or reply helpfully.]';
                } catch (e) { logger.warn({ err: e.message }, 'chatbera voice note transcribe failed'); cbText = '[User sent a voice note but transcription failed. Ask them briefly to type it, or reply helpfully.]'; }
              }
              const result = await aiClient.runAgent({ system: chatbera.PERSONA, history: [], userText: cbQuotedText ? `[Current message]\n${cbText}\n\n[Quoted message for context only]\n${cbQuotedText}` : cbText, toolCtx: { sock, chatId: remoteJid, senderJid: sender, isGroup: cbGroup, quotedText: cbQuotedText || null } });
              const replyText = typeof result === 'string' ? result : (result?.text || result?.reply || '');
              if (replyText) {
                const { sent } = await chatbera.sendVoiceOrText({ sock, chatId: remoteJid, msg, replyText,
                  decision: chatbera.voiceDecision({ chatId: remoteJid, isGroup: cbGroup, senderJid: sender, fromVoiceNote: cbVoiceNote }) });
                if (sent?.key) autoreply.addBotMessage(sent.key);
                chatbera.countReply(remoteJid);
                continue;
              }
            }
          } catch (e) { logger.warn({ err: e.message }, 'chatbera hook failed'); }
          await router.handleIncoming(msg);
        } catch (error) {
          logger.error({ err: error.message, type }, 'unhandled error in message handler');
        }
      }
    });

    for (const [name, start] of [
      ['reminders', reminders.startScheduler],
      ['Bera scheduler', beraScheduler.startLoops],
      ['birthdays', birthdays.startScheduler],
      ['proactive scheduler', (socket) => require('./features').axon_tools.startProactiveScheduler(socket)],
    ]) {
      try { start(sock); }
      catch (error) { logger.warn({ err: error.message, name }, 'scheduler failed to start'); }
    }

    // Scheduled-message delivery: check every 15s and send any that are due.
    const schedStore = new Collection('scheduled', { list: [] });
    const scheduledTimer = setInterval(async () => {
      try {
        const now = Date.now();
        const list = schedStore.get('list', []);
        const due = list.filter((x) => x.at <= now);
        if (due.length) {
          schedStore.set('list', list.filter((x) => x.at > now));
          for (const item of due) {
            try { await sock.sendMessage(item.chatId, { text: chatFont.apply(item.chatId, `⏰ Scheduled: ${item.text}`) }); } catch (e) { logger.warn({ err: e.message }, 'scheduled send failed'); }
          }
        }
      } catch (e) { logger.warn({ err: e.message }, 'scheduled checker failed'); }
    }, 15000);
    scheduledTimer.unref();
    sock.ev.on('connection.update', ({ connection }) => {
      if (connection === 'close') clearInterval(scheduledTimer);
    });

    // Membership guard plus opt-in group welcome/goodbye messages.
    sock.ev.on('group-participants.update', async (event) => {
      try {
        const { id: groupId, participants = [], action } = event;
        if (!groupId || !participants.length) return;
        let safeParticipants = participants;
        if (action === 'add') {
          let groupMeta = null;
          try { groupMeta = await sock.groupMetadata(groupId); } catch {}
          const jidMap = jidResolver.buildMap(sock, { key: {} }, groupMeta);
          safeParticipants = [];
          for (const raw of participants) {
            const resolved = jidResolver.normalizeMany([raw], jidMap)[0] || raw;
            if (obsidian.isBanned(resolved)) {
              try { await sock.groupParticipantsUpdate(groupId, [resolved], 'remove'); } catch (e) {
                logger.warn({ err: e.message }, 'failed to remove banned user');
              }
            } else {
              safeParticipants.push(raw);
            }
          }
        }
        if (safeParticipants.length) {
          await groupCommands.handleParticipantUpdate(sock, { ...event, participants: safeParticipants });
        }
      } catch (e) {
        logger.warn({ err: e.message }, 'group-participants.update handler failed');
      }
    });

    // --- starboard: react with the group's chosen emoji enough times and the message
    // gets reposted to a designated chat (defaults to the same group). ---
    sock.ev.on('messages.reaction', async (reactions) => {
      for (const r of reactions) {
        try {
          const groupId = r.key?.remoteJid;
          const msgId = r.key?.id;
          const reactorId = r.key?.participant || r.key?.remoteJid;
          const emoji = r.reaction?.text || '';
          const remove = !emoji; // empty text = reaction removed
          if (!groupId || !msgId || !isGroupJid(groupId)) continue;

          const res = starboard.registerReaction(groupId, msgId, remove ? starboard.getSettings(groupId).emoji : emoji, reactorId, remove);
          if (!res.shouldPost) continue;

          const cached = starboard.getCached(groupId, msgId);
          const target = res.targetChatId || groupId;
          const settings = starboard.getSettings(groupId);
          const header = `${settings.emoji} *${res.count}* | starred message`;

          if (!cached) {
            await sock.sendMessage(target, { text: `${header}\n\n(original content no longer cached — nothing to repost)` });
            continue;
          }
          const label = names.displayLabel(cached.senderJid, groupId);
          const caption = `${header}\nfrom ${label}${cached.text ? `\n\n${cached.text}` : ''}`;
          if (cached.kind === 'image' && cached.buffer) {
            await sock.sendMessage(target, { image: cached.buffer, mimetype: cached.mimetype, caption });
          } else if (cached.kind === 'video' && cached.buffer) {
            await sock.sendMessage(target, { video: cached.buffer, mimetype: cached.mimetype, caption });
          } else {
            await sock.sendMessage(target, { text: caption });
          }
        } catch (e) {
          logger.warn({ err: e.message }, 'starboard: reaction handler failed');
        }
      }
    });
  });
      break;
    } catch (e) {
      connectAttempt += 1;
      const delayMs = Math.min(120000, 30000 * connectAttempt);
      logger.error({ err: e.message, attempt: connectAttempt, retryInMs: delayMs }, 'connect failed — retrying instead of exiting (set WHATSAPP_PAIRING_NUMBER if pairing is required under PM2)');
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

main().catch((e) => {
  logger.error({ err: e.message, stack: e.stack }, 'fatal startup error');
  if (!shuttingDown) process.exit(1);
});

async function stopBot(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, 'closing WhatsApp and saving data before exit');
  beginShutdown();
  await Promise.race([
    closeActiveSocket(),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  try { flushAllSync(); } catch {}
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => stopBot(signal));
}
process.on('message', (message) => {
  if (message === 'shutdown') stopBot('supervisor shutdown');
});
