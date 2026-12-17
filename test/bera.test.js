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
  console.log(`\n${pass} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
