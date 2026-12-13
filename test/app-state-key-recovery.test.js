'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
    buildKeyRequestMessage,
    requestAppStateSyncKeys,
    createAppStateKeyRecovery
} = require('../Library/lib/app-state-key-recovery')

test('buildKeyRequestMessage builds an APP_STATE_SYNC_KEY_REQUEST with raw key id bytes', () => {
    const msg = buildKeyRequestMessage(['AAAAAPFG'])
    assert.equal(msg.protocolMessage.type, 7)
    const keyIds = msg.protocolMessage.appStateSyncKeyRequest.keyIds
    assert.equal(keyIds.length, 1)
    assert.ok(Buffer.isBuffer(keyIds[0].keyId))
    assert.equal(keyIds[0].keyId.toString('base64'), 'AAAAAPFG')
})

test('requestAppStateSyncKeys relays a peer message to our own jid', async () => {
    const calls = []
    const conn = {
        user: { id: '254787527753:12@s.whatsapp.net' },
        relayMessage: async (jid, message, opts) => { calls.push({ jid, message, opts }) }
    }
    const sent = await requestAppStateSyncKeys(conn, ['AAAAAPFG', 'AAAAAPFG'])
    assert.equal(sent, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].jid, '254787527753@s.whatsapp.net')
    assert.equal(calls[0].opts.additionalAttributes.category, 'peer')
    assert.equal(calls[0].message.protocolMessage.appStateSyncKeyRequest.keyIds.length, 1)
})

test('requestAppStateSyncKeys refuses without a conn or ids', async () => {
    assert.equal(await requestAppStateSyncKeys(null, ['AAAAAPFG']), false)
    assert.equal(await requestAppStateSyncKeys({ user: { id: '1@s.whatsapp.net' }, relayMessage: async () => {} }, []), false)
})

const fakeTimers = () => {
    const pending = []
    return {
        pending,
        setTimeoutFn: (fn, ms) => {
            const handle = { fn, ms, unref() {} }
            pending.push(handle)
            return handle
        },
        clearTimeoutFn: handle => {
            const i = pending.indexOf(handle)
            if (i >= 0) pending.splice(i, 1)
        },
        async fireNext() {
            const handle = pending.shift()
            assert.ok(handle, 'expected a scheduled timer')
            await handle.fn()
            // attempt() is async behind the timer callback
            await new Promise(resolve => setImmediate(resolve))
        }
    }
}

test('recovery asks the phone after the grace delay and retries while missing', async () => {
    const timers = fakeTimers()
    const relayed = []
    const conn = {
        user: { id: '254787527753@s.whatsapp.net' },
        relayMessage: async (jid, message) => { relayed.push(message) },
        resyncAppState: async () => {}
    }
    const recovery = createAppStateKeyRecovery({
        getConn: () => conn,
        hasKey: async () => false,
        firstDelayMs: 15000,
        retryMs: 60000,
        maxAttempts: 3,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn
    })
    recovery.noteMissing('AAAAAPFG')
    assert.deepEqual(recovery.missingIds(), ['AAAAAPFG'])
    assert.equal(timers.pending[0].ms, 15000)
    await timers.fireNext()
    assert.equal(relayed.length, 1)
    assert.equal(timers.pending[0].ms, 60000)
    await timers.fireNext()
    assert.equal(relayed.length, 2)
    recovery.stop()
})

test('recovery stops asking once the key is in the store', async () => {
    const timers = fakeTimers()
    let stored = false
    const relayed = []
    const conn = {
        user: { id: '254787527753@s.whatsapp.net' },
        relayMessage: async () => { relayed.push(1) },
        resyncAppState: async () => {}
    }
    const recovery = createAppStateKeyRecovery({
        getConn: () => conn,
        hasKey: async () => stored,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn
    })
    recovery.noteMissing('AAAAAPFG')
    stored = true
    await timers.fireNext()
    assert.equal(relayed.length, 0)
    assert.deepEqual(recovery.missingIds(), [])
    recovery.stop()
})

test('keyArrived clears missing and resyncs parked collections', async () => {
    const timers = fakeTimers()
    const resynced = []
    const conn = {
        user: { id: '254787527753@s.whatsapp.net' },
        relayMessage: async () => {},
        resyncAppState: async collections => { resynced.push(collections) }
    }
    const recovery = createAppStateKeyRecovery({
        getConn: () => conn,
        hasKey: async () => false,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn
    })
    recovery.noteMissing('AAAAAPFG')
    const done = await recovery.keyArrived('AAAAAPFG')
    assert.equal(done, true)
    assert.deepEqual(recovery.missingIds(), [])
    assert.equal(resynced.length, 1)
    assert.ok(resynced[0].includes('regular_low'))
    assert.equal(timers.pending.length, 0)
    recovery.stop()
})
