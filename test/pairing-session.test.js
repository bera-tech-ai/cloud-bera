'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
    PAIRING_ALPHABET,
    generatePairingCode,
    ensurePairingSession,
    saveCredsWithRetry,
    decideCloseAction
} = require('../Library/lib/pairing-session')

test('generatePairingCode returns an 8-char Crockford code Baileys accepts', () => {
    for (let i = 0; i < 50; i++) {
        const code = generatePairingCode()
        assert.equal(code.length, 8)
        for (const ch of code) assert.ok(PAIRING_ALPHABET.includes(ch), ch)
    }
})

test('pairing code is reused across reconnects until it expires', () => {
    const t0 = 1_000_000
    const first = ensurePairingSession(null, { now: t0 })
    assert.equal(first.reused, false)
    // Socket drops and reconnects 2 minutes later: same code.
    const second = ensurePairingSession(first.session, { now: t0 + 2 * 60 * 1000 })
    assert.equal(second.reused, true)
    assert.equal(second.session.code, first.session.code)
    // After the 10-minute window a fresh code is issued.
    const third = ensurePairingSession(first.session, { now: t0 + 11 * 60 * 1000 })
    assert.equal(third.reused, false)
    assert.notEqual(third.session.code, first.session.code)
})

test('saveCredsWithRetry retries transient DB failures then succeeds', async () => {
    let calls = 0
    const result = await saveCredsWithRetry(async () => {
        calls += 1
        if (calls < 3) throw new Error('pool unavailable')
    }, { sleep: async () => {} })
    assert.equal(result.ok, true)
    assert.equal(result.attempts, 3)
})

test('saveCredsWithRetry reports failure after bounded attempts', async () => {
    const result = await saveCredsWithRetry(async () => { throw new Error('db down') }, { attempts: 3, sleep: async () => {} })
    assert.equal(result.ok, false)
    assert.equal(result.attempts, 3)
    assert.match(result.error.message, /db down/)
})

test('515 after pairing is a fast reconnect, not a new code', () => {
    const action = decideCloseAction({ statusCode: 515, registered: true })
    assert.equal(action.action, 'reconnect-fast')
    // Zero delay: a ~32s 515→socket gap expired the registration
    // on deployment 5 (428, 428, 401). Reconnect immediately.
    assert.equal(action.delayMs, 0)
    assert.equal(action.reason, 'pairing-accepted')
})

test('loggedOut right after pairing retries without clearing the session', () => {
    const now = 5_000_000
    const action = decideCloseAction({ statusCode: 401, registered: true, pairedAt: now - 30000, everOpened: false, loggedOutRetries: 0, now })
    assert.equal(action.action, 'retry-no-clear')
})

test('loggedOut after retries, or long after pairing, clears the session', () => {
    const now = 5_000_000
    assert.equal(
        decideCloseAction({ statusCode: 401, registered: true, pairedAt: now - 30000, everOpened: false, loggedOutRetries: 2, now }).action,
        'clear-session'
    )
    assert.equal(
        decideCloseAction({ statusCode: 401, registered: true, pairedAt: now - 60 * 60 * 1000, everOpened: true, loggedOutRetries: 0, now }).action,
        'clear-session'
    )
    assert.equal(
        decideCloseAction({ statusCode: 401, registered: false, pairedAt: null, everOpened: false, loggedOutRetries: 0, now }).action,
        'clear-session'
    )
})

test('408 during pairing reconnects quickly so the same code re-registers', () => {
    const action = decideCloseAction({ statusCode: 408, registered: false })
    assert.equal(action.action, 'reconnect')
    assert.ok(action.delayMs <= 3000)
    assert.equal(action.reason, 'pairing-timeout')
})
