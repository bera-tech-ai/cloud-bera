'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const promoLib = require('../Library/actions/scheduled-promo')
const { detectIntent } = require('../Library/router')
const agentDispatch = require('../Library/lib/agent-dispatch')
const waActions = require('../Library/lib/wa-actions')
const waagent = require('../Plugins/waagent')

const OWNER = '254700000001@s.whatsapp.net'
const DEAL = '🚨🔥 *HOT DEAL* ➡️ *29/- = 1GB – 24Hrs* 🔥\n\n❤️ Pata Data Hata Ukiwa Na Okoa!\n🛒 BUY GOODS TILL: 3139500'
// 2026-12-15 14:00 Africa/Nairobi
const NOW = Date.parse('2026-12-15T11:00:00Z')

const resetDb = () => {
    global.db = {
        data: { scheduledPromos: [], pendingConfirmations: [] },
        write: async () => {},
    }
    waActions._pending.clear()
}

function fakeConn(groups, failFor = new Set()) {
    const sent = []
    return {
        sent,
        groupFetchAllParticipating: async () => Object.fromEntries(groups.map((g) => [g, {}])),
        sendMessage: async (jid, content) => {
            if (failFor.has(jid)) throw new Error('send failed')
            sent.push({ jid, content })
            return { key: { id: 'x' } }
        },
    }
}

// ── Parsing ─────────────────────────────────────────────────────────────────

test('after X minutes parses relative to now, instruction stripped', () => {
    const parsed = promoLib.parsePromoInstruction('Agent send this promo to all my groups after 6 minutes, slowly: ' + DEAL, NOW)
    assert.equal(parsed.fireAt, NOW + 6 * 60000)
    assert.equal(parsed.caption, DEAL)
    assert.equal(parsed.paceMs, promoLib.SLOW_PACE_MS)
})

test('tomorrow 8am is Africa/Nairobi time (UTC+3), caption lines preserved', () => {
    const parsed = promoLib.parsePromoInstruction(`Agent send this promo to all my groups tomorrow 8am slowly\n\n${DEAL}`, NOW)
    assert.equal(new Date(parsed.fireAt).toISOString(), '2026-12-16T05:00:00.000Z')
    assert.equal(parsed.caption, DEAL)
})

test('at 8pm today, and at 9am rolls to tomorrow once past', () => {
    const evening = promoLib.parsePromoInstruction('send this to all groups at 8pm\nDEAL', NOW)
    assert.equal(new Date(evening.fireAt).toISOString(), '2026-12-15T17:00:00.000Z')
    const morning = promoLib.parsePromoInstruction('send this to all groups at 9am\nDEAL', NOW)
    assert.equal(new Date(morning.fireAt).toISOString(), '2026-12-16T06:00:00.000Z')
})

test('explicit pace "every 5 seconds" wins over slowly default', () => {
    const parsed = promoLib.parsePromoInstruction('send this promo to all groups in 2 hours, one group every 5 seconds\nDEAL', NOW)
    assert.equal(parsed.paceMs, 5000)
    assert.equal(parsed.caption, 'DEAL')
})

test('immediate broadcast and named-person send are not scheduled promos', () => {
    assert.equal(promoLib.parsePromoInstruction('send to all groups: hello everyone', NOW), null)
    assert.equal(promoLib.parsePromoInstruction('send hello to babe', NOW), null)
    assert.notEqual(detectIntent('send to all groups: hello'), 'scheduled_promo')
})

test('schedule without a time is an error, not a silent fallthrough', () => {
    const parsed = promoLib.parsePromoInstruction('schedule this promo to all my groups', NOW)
    assert.match(parsed.error, /When should I send it/)
})

test('router routes scheduled promo before send_pm; list/cancel parse', () => {
    assert.equal(detectIntent('send this promo to all my groups tomorrow 8am slowly'), 'scheduled_promo')
    assert.equal(detectIntent('list scheduled promos'), 'promo_list')
    assert.equal(detectIntent('cancel scheduled promo promo-abc123'), 'promo_cancel')
    assert.deepEqual(promoLib.parsePromoManage('cancel scheduled promo promo-abc123'), { action: 'cancel', id: 'promo-abc123' })
    assert.deepEqual(promoLib.parsePromoManage('agent list scheduled promos'), { action: 'list' })
})

// ── Preview + confirmation ──────────────────────────────────────────────────

test('owner instruction previews with token; confirm schedules; token is single-use', async () => {
    resetDb()
    const conn = fakeConn(['1@g.us', '2@g.us'])
    const replies = []
    const handled = await agentDispatch.dispatch({
        conn, sender: OWNER, isOwner: true, access: {}, chat: OWNER,
        m: { type: 'imageMessage', mtype: 'imageMessage', mimetype: 'image/jpeg', download: async () => Buffer.from('poster-bytes') },
        intent: 'scheduled_promo',
        text: `send this promo to all my groups after 6 minutes slowly\n${DEAL}`,
        reply: async (t) => replies.push(String(t)),
        react: async () => {},
        path: 'natural',
    })
    assert.equal(handled, true)
    assert.equal(conn.sent.length, 0, 'nothing sent before confirmation')
    assert.match(replies[0], /Scheduled promo preview/)
    assert.match(replies[0], /all 2 group\(s\)/)
    assert.ok(replies[0].includes(DEAL), 'preview shows exact caption')
    const token = replies[0].match(/\.wact confirm ([A-F0-9]{8})/)[1]

    const confirmReplies = []
    const ctx = {
        conn, args: ['confirm', token], text: `confirm ${token}`, command: 'wact',
        reply: async (t) => confirmReplies.push(String(t)), isOwner: true, sender: OWNER,
    }
    await waagent({}, ctx)
    assert.match(confirmReplies[0], /Promo scheduled/)
    assert.equal(global.db.data.scheduledPromos.length, 1)
    const promo = global.db.data.scheduledPromos[0]
    assert.equal(promo.status, 'scheduled')
    assert.equal(promo.caption, DEAL)
    assert.equal(Buffer.from(promo.imageBase64, 'base64').toString(), 'poster-bytes')
    assert.equal(promo.paceMs, promoLib.SLOW_PACE_MS)

    // Same token again: single-use, no second promo.
    await waagent({}, ctx)
    assert.match(confirmReplies[1], /invalid, expired/)
    assert.equal(global.db.data.scheduledPromos.length, 1)
})

test('non-owner is refused; quoted poster caption becomes the deal text', async () => {
    resetDb()
    const conn = fakeConn(['1@g.us'])
    const replies = []
    await agentDispatch.dispatch({
        conn, sender: '254700000002@s.whatsapp.net', isOwner: false, access: {}, chat: OWNER,
        m: {}, intent: 'scheduled_promo',
        text: 'send this promo to all my groups tomorrow 8am\nDEAL',
        reply: async (t) => replies.push(String(t)), react: async () => {}, path: 'natural',
    })
    assert.match(replies[0], /owner-only/)
    assert.equal(global.db.data.scheduledPromos.length, 0)

    const ownerReplies = []
    await agentDispatch.dispatch({
        conn, sender: OWNER, isOwner: true, access: {}, chat: OWNER,
        m: { mtype: 'extendedTextMessage', quoted: { mtype: 'imageMessage', mimetype: 'image/jpeg', text: DEAL, download: async () => Buffer.from('quoted-poster') } },
        intent: 'scheduled_promo',
        text: 'send this promo to all my groups tomorrow 8am',
        reply: async (t) => ownerReplies.push(String(t)), react: async () => {}, path: 'natural',
    })
    assert.ok(ownerReplies[0].includes(DEAL), 'quoted caption used as deal text')
})

// ── Delivery: dedupe, resume, failure, report ───────────────────────────────

test('due promo sends once per group, records failure, reports, clears image', async () => {
    resetDb()
    const promo = await promoLib.createScheduledPromo({
        owner: OWNER, chat: OWNER, fireAt: NOW - 1000, caption: DEAL,
        imageBase64: Buffer.from('poster').toString('base64'), paceMs: 800,
    })
    const conn = fakeConn(['1@g.us', '2@g.us', '3@g.us'], new Set(['2@g.us']))
    const { fired } = await promoLib.deliverDuePromos(conn, NOW, { sleep: async () => {} })
    assert.equal(fired, 1)
    const groupSends = conn.sent.filter((s) => s.jid.endsWith('@g.us'))
    assert.deepEqual(groupSends.map((s) => s.jid), ['1@g.us', '3@g.us'])
    for (const { content } of groupSends) {
        assert.equal(content.image.toString(), 'poster')
        assert.equal(content.caption, DEAL)
    }
    const stored = global.db.data.scheduledPromos[0]
    assert.equal(stored.id, promo.id)
    assert.equal(stored.status, 'done')
    assert.deepEqual(stored.sentGroups, ['1@g.us', '3@g.us'])
    assert.equal(stored.failedGroups.length, 1)
    assert.equal(stored.failedGroups[0].jid, '2@g.us')
    assert.equal(stored.imageBase64, null)
    const report = conn.sent.find((s) => s.jid === OWNER)
    assert.match(report.content.text, /Sent: 2\/3 groups/)
    assert.match(report.content.text, /Failed: 1/)

    // A second tick never re-sends a finished promo.
    await promoLib.deliverDuePromos(conn, NOW + 60000, { sleep: async () => {} })
    assert.equal(conn.sent.filter((s) => s.jid.endsWith('@g.us')).length, 2)
})

test('restart mid-blast resumes remaining groups without duplicates', async () => {
    resetDb()
    // Simulate a promo claimed before a restart: 1@g.us already sent.
    global.db.data.scheduledPromos.push({
        id: 'promo-resume1', owner: OWNER, chat: OWNER, fireAt: NOW - 3600000,
        caption: DEAL, imageBase64: null, imageMimetype: null, paceMs: 800,
        status: 'sending', groups: ['1@g.us', '2@g.us'], sentGroups: ['1@g.us'],
        failedGroups: [], skippedGroups: [], cancelRequested: false,
        createdAt: NOW - 7200000, startedAt: NOW - 3600000, finishedAt: null, lastError: null,
    })
    const conn = fakeConn(['1@g.us', '2@g.us', '9@g.us'])
    await promoLib.deliverDuePromos(conn, NOW, { sleep: async () => {} })
    const groupSends = conn.sent.filter((s) => s.jid.endsWith('@g.us'))
    assert.deepEqual(groupSends.map((s) => s.jid), ['2@g.us'], 'only the unsent group, snapshot list honoured')
    assert.equal(groupSends[0].content.text, DEAL)
    assert.equal(groupSends[0].content.raw, true)
    assert.equal(global.db.data.scheduledPromos[0].status, 'done')
})

test('overdue promo fires on first tick and report says it was late', async () => {
    resetDb()
    await promoLib.createScheduledPromo({
        owner: OWNER, chat: OWNER, fireAt: NOW - 2 * 3600000, caption: 'DEAL', paceMs: 800,
    })
    const conn = fakeConn(['1@g.us'])
    await promoLib.deliverDuePromos(conn, NOW, { sleep: async () => {} })
    const report = conn.sent.find((s) => s.jid === OWNER)
    assert.match(report.content.text, /sent late/)
    assert.match(report.content.text, /Sent: 1\/1/)
})

test('cancel before firing prevents sending; list shows pending promos', async () => {
    resetDb()
    const promo = await promoLib.createScheduledPromo({
        owner: OWNER, chat: OWNER, fireAt: NOW + 3600000, caption: 'DEAL', paceMs: 800,
    })
    assert.equal(promoLib.listScheduledPromos(OWNER).length, 1)
    const result = promoLib.cancelScheduledPromo(promo.id, OWNER)
    assert.equal(result.success, true)
    const conn = fakeConn(['1@g.us'])
    await promoLib.deliverDuePromos(conn, NOW + 7200000, { sleep: async () => {} })
    assert.equal(conn.sent.length, 0)
    assert.equal(promoLib.listScheduledPromos(OWNER).length, 0)
})

test('oversized poster is rejected at schedule time', async () => {
    resetDb()
    const big = Buffer.alloc(promoLib.MAX_SCHEDULED_IMAGE_BYTES + 1).toString('base64')
    await assert.rejects(
        promoLib.createScheduledPromo({ owner: OWNER, chat: OWNER, fireAt: NOW + 60000, caption: 'DEAL', imageBase64: big }),
        /too large to schedule/,
    )
    assert.equal(global.db.data.scheduledPromos.length, 0)
})
