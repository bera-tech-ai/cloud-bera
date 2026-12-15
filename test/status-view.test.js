'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { isStatusMessage, handleStatusMessage, _seen } = require('../Library/lib/status-view')

const msg = (id, fromMe = false) => ({
    key: { remoteJid: 'status@broadcast', participant: '254700000001@s.whatsapp.net', id, fromMe },
    message: { imageMessage: {} },
})
const fakeConn = () => {
    const calls = { read: [], sent: [] }
    return {
        calls,
        user: { id: '254700000002@s.whatsapp.net' },
        readMessages: async (keys) => { calls.read.push(keys) },
        sendMessage: async (...a) => { calls.sent.push(a) },
    }
}

test('views status by default, dedupes, skips own', async () => {
    _seen.clear()
    const conn = fakeConn()
    assert.equal(isStatusMessage(msg('A')), true)
    assert.equal(await handleStatusMessage(conn, msg('A'), {}, () => {}), true)
    assert.equal(conn.calls.read.length, 1)
    await handleStatusMessage(conn, msg('A'), {}, () => {})
    assert.equal(conn.calls.read.length, 1, 'duplicate not re-viewed')
    await handleStatusMessage(conn, msg('B', true), {}, () => {})
    assert.equal(conn.calls.read.length, 1, 'own status skipped')
    assert.equal(await handleStatusMessage(conn, { key: { remoteJid: 'x@s.whatsapp.net', id: 'C' } }, {}, () => {}), false)
})

test('toggle off = no view; like on = reacts', async () => {
    _seen.clear()
    const conn = fakeConn()
    const data = { settings: { autoStatusView: false, autoStatusLike: true } }
    await handleStatusMessage(conn, msg('D'), data, () => {})
    assert.equal(conn.calls.read.length, 0)
    assert.equal(conn.calls.sent.length, 1)
    assert.equal(conn.calls.sent[0][0], 'status@broadcast')
})

test('view failure is logged, not swallowed', async () => {
    _seen.clear()
    const logs = []
    const conn = fakeConn()
    conn.readMessages = async () => { throw new Error('boom') }
    await handleStatusMessage(conn, msg('E'), {}, (l) => logs.push(l))
    assert.ok(logs.some(l => l.includes('FAILED') && l.includes('boom')))
})
