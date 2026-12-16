'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')

const {
    isServerSyncNotification,
    buildNotificationAck,
    installServerSyncGuard
} = require('../Library/lib/server-sync-guard')

// Regression (2026-12-16, VPS bot after restart): a server_sync
// notification made Baileys rc.9 internally resyncAppState(), WhatsApp
// answered 429 rate-overlimit, the transaction rolled back, the stream
// errored out (disconnect 500), and the reconnected bot was online but
// silent — fresh commands queued behind the same pending notification
// in Baileys' offline-node queue. The bot consumes no app state, so
// server_sync is acked and dropped; everything else is forwarded.

const serverSyncNode = {
    tag: 'notification',
    attrs: { id: '123', from: 's.whatsapp.net', type: 'server_sync', t: '1797448075' },
    content: [{ tag: 'collection', attrs: { name: 'regular_low' } }]
}

const makeConn = () => {
    const ws = new EventEmitter()
    const seen = []
    const sent = []
    ws.on('CB:notification', async node => { seen.push(node) })
    const conn = { ws, sendNode: async node => { sent.push(node) } }
    return { conn, ws, seen, sent }
}

test('server_sync notification is dropped and acked, never forwarded', async () => {
    const { conn, ws, seen, sent } = makeConn()
    const logs = []
    assert.equal(installServerSyncGuard(conn, m => logs.push(m)), true)

    await ws.listeners('CB:notification')[0](serverSyncNode)

    assert.equal(seen.length, 0)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0], {
        tag: 'ack',
        attrs: { id: '123', to: 's.whatsapp.net', class: 'notification', type: 'server_sync' }
    })
    assert.match(logs[0], /regular_low/)
})

test('other notifications are forwarded to the original handler untouched', async () => {
    const { conn, ws, seen, sent } = makeConn()
    installServerSyncGuard(conn)

    const node = { tag: 'notification', attrs: { id: '9', from: '254700000000@s.whatsapp.net', type: 'encrypt' } }
    await ws.listeners('CB:notification')[0](node)

    assert.deepEqual(seen, [node])
    assert.equal(sent.length, 0)
})

test('guard installs once and refuses a socket with no listener', () => {
    const { conn, ws } = makeConn()
    assert.equal(installServerSyncGuard(conn), true)
    assert.equal(installServerSyncGuard(conn), true)
    assert.equal(ws.listeners('CB:notification').length, 1)

    assert.equal(installServerSyncGuard({ ws: new EventEmitter() }), false)
    assert.equal(installServerSyncGuard(null), false)
    assert.equal(installServerSyncGuard({}), false)
})

test('ack mirrors Baileys stanza shape incl. participant/recipient', () => {
    const ack = buildNotificationAck({
        tag: 'notification',
        attrs: { id: '1', from: 's.whatsapp.net', type: 'server_sync', participant: 'a@s.whatsapp.net', recipient: 'b@s.whatsapp.net' }
    })
    assert.deepEqual(ack.attrs, {
        id: '1', to: 's.whatsapp.net', class: 'notification',
        participant: 'a@s.whatsapp.net', recipient: 'b@s.whatsapp.net', type: 'server_sync'
    })
    assert.equal(isServerSyncNotification(serverSyncNode), true)
    assert.equal(isServerSyncNotification({ tag: 'message', attrs: { type: 'server_sync' } }), false)
    assert.equal(isServerSyncNotification(null), false)
})

test('start.js installs the guard on every socket', () => {
    const startSrc = fs.readFileSync(
        path.join(__dirname, '..', 'Connection', 'start.js'), 'utf8')
    assert.match(startSrc, /installServerSyncGuard\(conn/)
})
