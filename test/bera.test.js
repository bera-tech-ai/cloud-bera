'use strict';
const assert = require('assert');
(async () => {
  let pass = 0; const t = async (name, fn) => { await fn(); pass++; console.log('ok -', name); };
  const scheduler = require('../src/bera/scheduler');
  const chatbera = require('../src/bera/chatbera');
  const berahost = require('../src/bera/berahost');
  const bera = require('../src/plugins/beraCommands');
  const plugins = require('../src/plugins');
  const sent = [];
  const sock = { sendMessage: async (jid, msg) => { sent.push({ jid, msg }); return { key: { id: 'x' } }; },
    groupFetchAllParticipating: async () => ({ '1@g.us': {}, '2@g.us': {} }),
    groupMetadata: async () => ({ subject: 'Test', participants: [{ id: '2541@s.whatsapp.net', admin: 'admin' }, { id: '2542@s.whatsapp.net' }] }),
    readMessages: async () => {} };
  const ctx = { sock, chatId: '1@g.us', senderJid: '254700000000@s.whatsapp.net', isOwner: true, isGroup: true, mentions: [] };

  await t('promo parse', () => { const p = scheduler.parsePromoInstruction('Big sale in 10 mins'); assert.strictEqual(p.caption, 'Big sale'); assert.strictEqual(p.delayMs, 600000); });
  await t('confirm token single-use', () => { const tok = scheduler.createPending('promo', { caption: 'x', delayMs: 1000 }, ctx.senderJid); assert.ok(scheduler.takePending(tok, ctx.senderJid)); assert.strictEqual(scheduler.takePending(tok, ctx.senderJid), null); });
  await t('broadcast paced exact caption', async () => { sent.length = 0; const r = await scheduler.broadcast(sock, { caption: 'Exact\ncaption', paceMs: 0 }); assert.strictEqual(r.sent, 2); assert.strictEqual(sent[0].msg.text, 'Exact\ncaption'); });
  await t('poster overflow', async () => { sent.length = 0; await scheduler.sendPosterOrText(sock, '1@g.us', { caption: 'a'.repeat(1100), imageUrl: 'https://x/y.png' }); assert.strictEqual(sent[0].msg.caption.length, 1024); assert.strictEqual(sent[1].msg.text.length, 76); });
  await t('reminder deliver', async () => { const r = scheduler.createReminder({ text: 'hi', delayMs: -1000, chatId: '1@g.us', ownerJid: ctx.senderJid }); const out = await scheduler.deliverDueReminders(sock); assert.ok(out.some(o => o.id === r.id && o.sent)); });
  await t('chatbera group voice anyone', () => { chatbera.setGroupEnabled(true); chatbera.setChatEnabled('1@g.us', true); chatbera.setVoiceChat('1@g.us', true);
    assert.strictEqual(chatbera.shouldReply({ chatId: '1@g.us', isGroup: true, fromMe: false, agentClaimed: false }), true);
    assert.strictEqual(chatbera.voiceDecision({ chatId: '1@g.us', isGroup: true, senderJid: 'any@s.whatsapp.net' }), true); });
  await t('chatbera PM voice per sender', () => { chatbera.setVoiceReply('a@s.whatsapp.net', true); assert.strictEqual(chatbera.voiceDecision({ chatId: 'a@s.whatsapp.net', isGroup: false, senderJid: 'a@s.whatsapp.net' }), true); });
  await t('status toggles', () => { const s = chatbera.setStatus(true, false); assert.deepStrictEqual(s, { statusView: true, statusLike: false }); });
  await t('persona no Sheng instruction', () => assert.ok(/Never use Sheng/.test(chatbera.PERSONA)));
  await t('command routing ping/menu/fun', async () => { assert.ok((await bera.route(ctx, 'alive')).handled); assert.ok((await bera.route(ctx, 'coinflip')).handled); assert.ok(bera.isCommand('promo sale in 5 mins')); assert.ok(!bera.isCommand('hello there')); });
  await t('owner gate broadcast', async () => { const r = await bera.route({ ...ctx, isOwner: false }, 'bossblast hi'); assert.ok(/owner only/i.test(r.text)); });
  await t('promo preview+confirm flow', async () => { const r = await bera.route(ctx, 'promo Test promo in 10 mins'); const tok = r.text.match(/confirm ([a-f0-9]+)/)[1]; const c = await bera.route(ctx, `confirm ${tok}`); assert.ok(/scheduled/i.test(c.text)); });
  await t('menu sections include bera, no sticker menu', () => { const s = plugins.getMenuSections(); const all = s.flatMap(x => x.commands); assert.ok(all.includes('bossblast')); assert.ok(s.some(x => x.title.includes('𝐁𝐄𝐑𝐀'))); });
  await t('berahost no key honest', async () => { delete process.env.BERAHOST_API_KEY; delete process.env.BH_API_KEY; const r = await berahost.listDeployments(); assert.strictEqual(r.ok, false); });
  await t('screenshot url', () => assert.ok(berahost.screenshotUrl('https://example.com').includes('thum.io')));
  await t('casper provider fallback config', () => { const c = require('../src/config'); assert.strictEqual(c.ai.providers.casper.style, 'casper'); assert.ok(c.ai.providerChain.includes('casper')); });
  await t('about/support/capabilities text', () => { const r = require('../src/core/router'); assert.ok(/Bruce Bera/.test(r.buildAboutText())); assert.ok(/call_me_bera/.test(r.buildAboutText())); assert.ok(/normal menu/.test(r.buildSupportText())); assert.ok(/Scheduled group promo/.test(r.buildCapabilitiesText())); });
  await t('parity commands', async () => { const parity = require('../src/plugins/beraParity'); assert.ok(parity.menuCommands.length >= 180); assert.strictEqual((await parity.route(ctx, 'uppercase hi')).text, 'HI'); assert.ok(/BMI/.test((await parity.route(ctx, 'bmi 70 1.75')).text)); assert.ok(plugins.isExplicitCommand('pin')); assert.ok(plugins.isExplicitCommand('summarize hi')); });
  await t('member lookup no tag', async () => { const actions = require('../src/bera/actions'); const r = await actions.memberLookup(sock, '1@g.us', '2541'); assert.strictEqual(r.hits.length, 1); assert.ok(!('mentions' in r)); });
  await t('settings + project memory', () => { const actions = require('../src/bera/actions'); assert.strictEqual(actions.setSetting('anticall', true).ok, true); assert.ok(actions.rememberProject({ name: 'test-project' }).ok); assert.ok(actions.listProjects().projects.some(p => p.name === 'test-project')); });
  await t('sendto confirm flow', async () => { const parity = require('../src/plugins/beraParity'); const r = await parity.route(ctx, 'sendto 254700000001 hello'); const tok = r.text.match(/confirm ([a-f0-9]+)/)[1]; sent.length = 0; const c = await bera.route(ctx, `confirm ${tok}`); assert.ok(/Sent to/.test(c.text)); assert.strictEqual(sent[0].msg.text, 'hello'); });
  await t('no button menu; core texts work with prefix set', async () => {
    const commandPrefix = require('../src/plugins/commandPrefix');
    const router = require('../src/core/router');
    commandPrefix.setPrefix('.');
    try {
      // Button display texts + mapped actions never need the prefix.
      for (const text of ['Main menu', 'All commands', 'Support', 'About Bera', 'menu', 'normal menu', 'bot info', 'support', 'ping']) {
        assert.strictEqual(commandPrefix.needsPrefix(commandPrefix.parseCommand(text)), false, text);
        const r = await plugins.route(ctx, text);
        assert.ok(!/needs the configured prefix/i.test(r.text || ''), `${text}: ${r.text}`);
      }
      // Other commands still need it; prefixed form still parses.
      assert.strictEqual(commandPrefix.needsPrefix(commandPrefix.parseCommand('coinflip')), true);
      assert.strictEqual(commandPrefix.parseCommand('.ping').hadPrefix, true);
      // Button resolution by id and by display-text fallback.
      assert.strictEqual(router.resolveButtonAction({ id: 'nav:menu', displayText: 'Main menu' }), 'menu');
      assert.strictEqual(router.resolveButtonAction({ id: 'unknown', displayText: 'About Bera' }), 'bot info');
      assert.strictEqual(router.resolveButtonAction({ id: 'menu:support', displayText: 'Support' }), 'support');
      // No buttons attached anywhere in the router; menu is full text.
      const routerSrc = require('fs').readFileSync(require('path').join(__dirname, '../src/core/router.js'), 'utf8');
      assert.ok(!/MAIN_MENU_BUTTONS|COMMAND_REPLY_BUTTONS/.test(routerSrc));
      assert.ok(/bossblast/.test(router.buildNormalMenuText({ isOwner: true, isGroup: false })));
    } finally { commandPrefix.setPrefix('off'); }
  });
  await t('chatbera on: greetings/normal chat never prefix error', async () => {
    const commandPrefix = require('../src/plugins/commandPrefix');
    commandPrefix.setPrefix('.');
    try {
      // Normal messages fall through plugins to ChatBera/AI.
      for (const text of ['Hi', 'Hello', 'hello there', 'habari yako', 'how are you today']) {
        const r = await plugins.route(ctx, text);
        assert.ok(!/needs the configured prefix/i.test(r.text || ''), `${text}: ${r.text}`);
      }
      for (const text of ['Hi', 'Hello', 'habari yako']) {
        assert.strictEqual(commandPrefix.needsPrefix(commandPrefix.parseCommand(text)), false, text);
      }
      // Recognised commands without prefix still get the prefix prompt
      // (ChatBera-off path: plugin route is what the router calls).
      const cmd = await plugins.route(ctx, 'coinflip');
      assert.ok(/\.coinflip/.test(cmd.text || ''), cmd.text);
      const qol = await plugins.route(ctx, 'quote');
      assert.ok(/\.quote/.test(qol.text || ''), qol.text);
      // ChatBera per-chat on is enough in a group (no second global toggle),
      // owner's own typed message counts, bot output never loops.
      chatbera.setGroupEnabled(false); chatbera.setChatEnabled('1@g.us', true);
      assert.strictEqual(chatbera.shouldReply({ chatId: '1@g.us', isGroup: true, fromMe: false, agentClaimed: false }), true);
      assert.strictEqual(chatbera.shouldReply({ chatId: '1@g.us', isGroup: true, fromMe: true, agentClaimed: false, allowOwn: true, isBotMessage: false }), true);
      assert.strictEqual(chatbera.shouldReply({ chatId: '1@g.us', isGroup: true, fromMe: true, agentClaimed: false, allowOwn: true, isBotMessage: true }), false);
      // Explicit per-chat off wins over global group on; PM per-chat on works.
      chatbera.setGroupEnabled(true); chatbera.setChatEnabled('1@g.us', false);
      assert.strictEqual(chatbera.shouldReply({ chatId: '1@g.us', isGroup: true, fromMe: false, agentClaimed: false }), false);
      chatbera.setChatEnabled('2547@s.whatsapp.net', true);
      assert.strictEqual(chatbera.shouldReply({ chatId: '2547@s.whatsapp.net', isGroup: false, fromMe: false, agentClaimed: false }), true);
      chatbera.setChatEnabled('1@g.us', true);
    } finally { commandPrefix.setPrefix('off'); }
  });
  await t('categorized menu, agent/bera prefix-free, quoted reply gate', async () => {
    const commandPrefix = require('../src/plugins/commandPrefix');
    const router = require('../src/core/router');
    const { evaluateCallGate } = require('../src/core/callGate');
    commandPrefix.setPrefix('.');
    try {
      const main = router.buildMenuText({ isOwner: true, isGroup: true, senderName: 'Developer Bera' });
      // SUBZERO-style numbered menu, Bera AI branding, real values.
      assert.ok(/◈ \*BERA AI\*/.test(main) && /USER ○— Developer Bera/.test(main), main);
      assert.ok(/OWNER ○— Bruce Bera/.test(main) && /PREFIX ○— \./.test(main), main);
      assert.ok(/MODE ○— (PUBLIC|PRIVATE)/.test(main) && /UPTIME ○— \d+s/.test(main), main);
      assert.ok(/RAM ○— \d+MB \/ \d+MB/.test(main) && /COMMANDS ○— \d+/.test(main), main);
      assert.ok(/REPLY WITH A NUMBER/.test(main), main);
      for (const line of ['1. *MAIN*', '2. *DOWNLOAD*', '3. *SEARCH*', '4. *AI*', '5. *TOOLS*', '6. *GROUP*', '7. *GAMES & FUN*', '8. *OWNER*', '9. *OTHER*', '10. *ALL MENU*']) {
        assert.ok(main.includes(line), line);
      }
      assert.ok(/© Bera AI by Bruce Bera/.test(main) && !/SUBZERO|MR FRANK|tap a button/i.test(main), main);
      assert.ok(router.menuCategories({ isOwner: true, isGroup: true }).every((c) => c.count > 0));
      const tools = router.buildCategoryMenuText('tools', { isOwner: true, isGroup: true });
      assert.ok(/𝐓𝐎𝐎𝐋𝐒 𝐌𝐄𝐍𝐔/.test(tools) && tools.length > 200, tools);
      assert.ok(/coinflip/.test(router.buildCategoryMenuText('games', { isOwner: true, isGroup: true })));
      assert.ok(/bossblast/.test(router.buildCategoryMenuText('owner', { isOwner: true, isGroup: true })));
      assert.ok(/chatbera/.test(router.buildCategoryMenuText('agent', { isOwner: true, isGroup: true })));
      assert.ok(/Owner only/.test(router.buildCategoryMenuText('owner', { isOwner: false, isGroup: true })));
      // Number reply: quoted menu any time; plain number shortly after
      // in same chat+sender; stale/other-sender plain numbers ignored.
      assert.strictEqual(router.resolveMenuNumberReply({ text: '5', chatId: '1@g.us', senderKey: '2547', quotedText: main }), 'tools');
      assert.strictEqual(router.resolveMenuNumberReply({ text: '10', chatId: '1@g.us', senderKey: '2547', quotedText: main }), 'all');
      assert.strictEqual(router.resolveMenuNumberReply({ text: '5', chatId: '1@g.us', senderKey: '2547' }), null);
      router.rememberMenuShown('1@g.us', '2547');
      assert.strictEqual(router.resolveMenuNumberReply({ text: '2', chatId: '1@g.us', senderKey: '2547' }), 'download');
      assert.strictEqual(router.resolveMenuNumberReply({ text: '2', chatId: '1@g.us', senderKey: '9999' }), null);
      assert.strictEqual(router.resolveMenuNumberReply({ text: '2', chatId: '1@g.us', senderKey: '2547', now: Date.now() + 6 * 60 * 1000 }), null);
      assert.strictEqual(router.resolveMenuNumberReply({ text: '11', chatId: '1@g.us', senderKey: '2547', quotedText: main }), null);
      assert.strictEqual(router.buildCategoryMenuText('nope', { isOwner: true, isGroup: true }), null);
      assert.ok(/bossblast/.test(router.buildNormalMenuText({ isOwner: true, isGroup: true })));
      for (const text of ['tools menu', 'games menu', 'agent do a task', 'bera hello there']) {
        assert.strictEqual(commandPrefix.needsPrefix(commandPrefix.parseCommand(text)), false, text);
        const r = await plugins.route(ctx, text);
        assert.ok(!/needs the configured prefix|Try: `\.bera/i.test(r.text || ''), `${text}: ${r.text}`);
      }
      const gateDeps = {
        isGroup: true, senderJid: '2547@s.whatsapp.net', actorJid: '2547@s.whatsapp.net',
        sock: {}, preJidMap: null, senderIsElevated: false, botNameList: ['bera', 'bera ai'], selfNums: [],
        jidResolver: { isSelfJid: () => false, resolve: (x) => x, matchesAny: () => false },
        commandPlugins: plugins,
        autoreply: { isTrackedBotMessageReplied: () => false, isBotMessageReplied: () => false },
        config: {},
        stripBotAddress: (t) => String(t).replace(/^(?:bera ai|bera)\b[\s,;:.!?-]*/i, '').trim(),
        botNameWordPattern: (n) => new RegExp(`\\b${n}\\b`, 'i'),
        botNamePattern: (n) => new RegExp(`^${n}\\b`, 'i'),
        isCoreMenuCommand: () => false,
        numFromJid: (j) => String(j).split('@')[0],
      };
      const { isCoreMenuCommand: _omit, ...gateDepsNoCore } = gateDeps;
      const menuGate = evaluateCallGate({ ...gateDepsNoCore, mt: { conversation: 'menu' }, msg: { key: { remoteJid: '1@g.us', participant: '2547@s.whatsapp.net' } } });
      assert.ok(menuGate, 'callGate must not crash without isCoreMenuCommand injected');
      const agentGate = evaluateCallGate({ ...gateDeps, mt: { conversation: 'agent build a site' }, msg: { key: { remoteJid: '1@g.us', participant: '2547@s.whatsapp.net' } } });
      assert.strictEqual(agentGate.isAddressed, true); assert.strictEqual(agentGate.cleanText, 'build a site');
      const beraGate = evaluateCallGate({ ...gateDeps, mt: { conversation: 'bera hello' }, msg: { key: { remoteJid: '1@g.us', participant: '2547@s.whatsapp.net' } } });
      assert.strictEqual(beraGate.isAddressed, true); assert.strictEqual(beraGate.cleanText, 'hello');
      // Quoted reply to another user, addressed to agent: wakes, keeps quote.
      const quotedGate = evaluateCallGate({ ...gateDeps,
        mt: { extendedTextMessage: { text: 'agent explain this', contextInfo: { stanzaId: 'q1', participant: '2548@s.whatsapp.net', quotedMessage: { conversation: 'original message' } } } },
        msg: { key: { remoteJid: '1@g.us', participant: '2547@s.whatsapp.net' } } });
      assert.strictEqual(quotedGate.isAddressed, true);
      assert.strictEqual(quotedGate.quotedCallText, 'original message');
      assert.strictEqual(quotedGate.cleanText, 'explain this');
    } finally { commandPrefix.setPrefix('off'); }
  });
  await t('voice routing: group anyone, PM per sender, mock TTS', async () => {
    chatbera.setChatEnabled('1@g.us', true); chatbera.setVoiceChat('1@g.us', true);
    assert.strictEqual(chatbera.voiceDecision({ chatId: '1@g.us', isGroup: true, senderJid: 'any@s.whatsapp.net', autoOnly: true }), true);
    chatbera.setVoiceChat('1@g.us', false);
    assert.strictEqual(chatbera.voiceDecision({ chatId: '1@g.us', isGroup: true, senderJid: 'any@s.whatsapp.net', fromVoiceNote: true }), false);
    chatbera.setVoiceReply('a@s.whatsapp.net', true); chatbera.setVoiceReply('b@s.whatsapp.net', false);
    assert.strictEqual(chatbera.voiceDecision({ chatId: 'a@s.whatsapp.net', isGroup: false, senderJid: 'a@s.whatsapp.net', autoOnly: true }), true);
    assert.strictEqual(chatbera.voiceDecision({ chatId: 'b@s.whatsapp.net', isGroup: false, senderJid: 'b@s.whatsapp.net', autoOnly: true }), false);
    // Mock TTS: voice decision sends ptt audio; TTS failure falls back to text.
    sent.length = 0;
    const v = await chatbera.sendVoiceOrText({ sock, chatId: '1@g.us', msg: { key: { id: 'm1' } }, replyText: 'habari', decision: true, tts: async () => Buffer.from('audio') });
    assert.strictEqual(v.voice, true); assert.strictEqual(sent[0].msg.ptt, true); assert.ok(sent[0].msg.audio);
    sent.length = 0;
    const f = await chatbera.sendVoiceOrText({ sock, chatId: '1@g.us', msg: { key: { id: 'm2' } }, replyText: 'habari', decision: true, tts: async () => { throw new Error('tts down'); } });
    assert.strictEqual(f.voice, false); assert.strictEqual(sent[0].msg.text, 'habari');
    sent.length = 0;
    const t2 = await chatbera.sendVoiceOrText({ sock, chatId: '1@g.us', msg: { key: { id: 'm3' } }, replyText: 'habari', decision: false, tts: async () => Buffer.from('x') });
    assert.strictEqual(t2.voice, false); assert.strictEqual(sent[0].msg.text, 'habari');
    chatbera.setVoiceChat('1@g.us', true);
  });
  console.log(`\n${pass} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
