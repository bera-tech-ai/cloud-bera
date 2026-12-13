'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { extractBroadcastImage, splitCaption, broadcastToGroups, CAPTION_LIMIT } = require('../Library/xadon-pack/src/lib/broadcast')
const bossblast = require('../Library/xadon-pack/src/commands/boss/bossblast')
const announceall = require('../Library/xadon-pack/src/commands/owner/announceall')

const DEAL = '🚨🔥 *HOT DEAL* ➡️ *29/- = 1GB – 24Hrs* 🔥\n\n❤️ Pata Data Hata Ukiwa Na Okoa!\n\n🚀 BINGWA DATA DEALS\n⚡ 22/- = 1GB 1Hr\n🛒 BUY GOODS TILL: 3139500'
const ui = { notice: (kind, title, body) => `${title}: ${body}` }

function fakeSock(groups, failFor = new Set()) {
  const sent = []
  return {
    sent,
    groupFetchAllParticipating: async () => Object.fromEntries(groups.map((g) => [g, {}])),
    sendMessage: async (jid, content) => {
      if (failFor.has(jid)) throw new Error('send failed')
      sent.push({ jid, content })
    },
  }
}

test('poster image on the command message broadcasts image + exact caption', async () => {
  const poster = Buffer.from('poster-bytes')
  const sock = fakeSock(['1@g.us', '2@g.us'])
  let reply = ''
  await bossblast.run({
    text: DEAL, rawText: DEAL, ui, sock,
    m: { type: 'imageMessage', mimetype: 'image/jpeg', download: async () => poster },
    reply: async (v) => { reply = String(v) },
    fail: async (t, v) => { reply = `${t}: ${v}` },
  })
  assert.equal(sock.sent.length, 2)
  for (const { content } of sock.sent) {
    assert.equal(content.image, poster)
    assert.equal(content.caption, DEAL) // exact, line breaks preserved, no header/card
    assert.equal(content.text, undefined)
  }
  assert.match(reply, /Delivered poster \+ caption to 2\/2 groups/)
})

test('replying to a poster image broadcasts it with the typed caption', async () => {
  const poster = Buffer.from('quoted-poster')
  const sock = fakeSock(['1@g.us'])
  await announceall.run({
    text: DEAL, rawText: DEAL, ui, sock,
    m: { type: 'extendedTextMessage', quoted: { mtype: 'imageMessage', mimetype: 'image/jpeg', download: async () => poster } },
    reply: async () => {},
  })
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].content.image, poster)
  assert.equal(sock.sent[0].content.caption, DEAL)
})

test('text-only broadcast is raw and exactly as typed (no card, no header)', async () => {
  const sock = fakeSock(['1@g.us', '2@g.us'], new Set(['2@g.us']))
  let reply = ''
  await bossblast.run({
    text: DEAL, rawText: DEAL, ui, sock, m: { type: 'conversation' },
    reply: async (v) => { reply = String(v) },
    fail: async (t, v) => { reply = `${t}: ${v}` },
  })
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].content.text, DEAL)
  assert.equal(sock.sent[0].content.raw, true) // card wrapper must skip it
  assert.match(reply, /Delivered message to 1\/2 groups, 1 failed/)
})

test('caption over the WhatsApp limit overflows as raw follow-up text', async () => {
  const long = `${'line one\n'.repeat(120)}END`
  assert.ok(long.length > CAPTION_LIMIT)
  const { caption, overflow } = splitCaption(long)
  assert.ok(caption.length <= CAPTION_LIMIT)
  assert.match(overflow, /END$/)
  const sock = fakeSock(['1@g.us'])
  const result = await broadcastToGroups({ sock, groups: ['1@g.us'], text: long, image: Buffer.from('x'), paceMs: 0 })
  assert.equal(result.overflowed, true)
  assert.equal(sock.sent[0].content.caption, caption)
  assert.equal(sock.sent[1].content.text, overflow)
  assert.equal(sock.sent[1].content.raw, true)
})

test('image download failure is reported, nothing is blasted', async () => {
  const sock = fakeSock(['1@g.us'])
  let reply = ''
  await bossblast.run({
    text: DEAL, rawText: DEAL, ui, sock,
    m: { type: 'imageMessage', download: async () => { throw new Error('gone') } },
    reply: async (v) => { reply = String(v) },
    fail: async (t, v) => { reply = `${t}: ${v}` },
  })
  assert.equal(sock.sent.length, 0)
  assert.match(reply, /Poster failed/)
  assert.equal(await extractBroadcastImage({ type: 'conversation' }), null)
})

test('bridge preserves multiline command text instead of collapsing it', async () => {
  const bridge = require('../Library/lib/xadon-bridge')
  const sock = fakeSock(['1@g.us'])
  let reply = ''
  await bridge.wrapped.get('boss/bossblast.js')(
    { key: { remoteJid: 'owner@s.whatsapp.net' }, message: { conversation: `.bossblast ${DEAL}` } },
    {
      command: 'bossblast', args: DEAL.split(/\s+/), text: DEAL, prefix: '.',
      isOwner: true, isGroup: false, conn: sock,
      chat: 'owner@s.whatsapp.net', sender: 'owner@s.whatsapp.net',
      reply: async (v) => { reply = String(v) },
    },
  )
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].content.text, DEAL)
  assert.equal(sock.sent[0].content.raw, true)
  assert.match(reply, /Delivered message to 1\/1 groups/)
})
