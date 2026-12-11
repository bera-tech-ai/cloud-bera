'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
    heartbeatSessionLeaseWithRetry,
    heartbeatRetryDelayMs,
    HEARTBEAT_MAX_RETRIES,
    HEARTBEAT_RETRY_DELAYS_MS
} = require('../Library/lib/session-lease')

// Fake sleep that records the delays instead of waiting, so the 31s of
// backoff costs nothing in the test run.
const recordingSleep = () => {
    const delays = []
    return { delays, sleepFn: async ms => { delays.push(ms) } }
}

const flakyHeartbeat = (failuresBeforeSuccess, result = true) => {
    let calls = 0
    return {
        calls: () => calls,
        fn: async () => {
            calls++
            if (calls <= failuresBeforeSuccess) throw new Error('query timeout')
            return result
        }
    }
}

test('heartbeat retry delays are 1s/2s/4s/8s/16s, capped at the last value', () => {
    assert.deepEqual(HEARTBEAT_RETRY_DELAYS_MS, [1000, 2000, 4000, 8000, 16000])
    assert.equal(HEARTBEAT_MAX_RETRIES, 5)
    assert.equal(heartbeatRetryDelayMs(0), 1000)
    assert.equal(heartbeatRetryDelayMs(4), 16000)
    assert.equal(heartbeatRetryDelayMs(99), 16000)
})

test('a healthy heartbeat returns alive on the first attempt with no sleep', async () => {
    const { delays, sleepFn } = recordingSleep()
    const hb = flakyHeartbeat(0)
    const result = await heartbeatSessionLeaseWithRetry(hb.fn, { sleepFn })
    assert.deepEqual(result, { outcome: 'alive', attempts: 1 })
    assert.deepEqual(delays, [])
    assert.equal(hb.calls(), 1)
})

test('a genuine lease loss (false) is never retried', async () => {
    const { delays, sleepFn } = recordingSleep()
    const hb = flakyHeartbeat(0, false)
    const result = await heartbeatSessionLeaseWithRetry(hb.fn, { sleepFn })
    assert.deepEqual(result, { outcome: 'lost', attempts: 1 })
    assert.deepEqual(delays, [])
    assert.equal(hb.calls(), 1)
})

test('transient DB timeouts are retried with backoff until the heartbeat succeeds', async () => {
    const { delays, sleepFn } = recordingSleep()
    const hb = flakyHeartbeat(2)
    const result = await heartbeatSessionLeaseWithRetry(hb.fn, { sleepFn })
    assert.deepEqual(result, { outcome: 'alive', attempts: 3 })
    assert.deepEqual(delays, [1000, 2000])
    assert.equal(hb.calls(), 3)
})

test('a heartbeat that keeps timing out gives up as transient after 5 retries — not as lost', async () => {
    const { delays, sleepFn } = recordingSleep()
    const hb = flakyHeartbeat(99)
    const result = await heartbeatSessionLeaseWithRetry(hb.fn, { sleepFn })
    assert.equal(result.outcome, 'transient')
    assert.equal(result.attempts, 6)
    assert.equal(result.error.message, 'query timeout')
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000])
    assert.equal(hb.calls(), 6)
})

test('a heartbeat that recovers on the last retry still counts as alive', async () => {
    const { delays, sleepFn } = recordingSleep()
    const hb = flakyHeartbeat(5)
    const result = await heartbeatSessionLeaseWithRetry(hb.fn, { sleepFn })
    assert.deepEqual(result, { outcome: 'alive', attempts: 6 })
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000])
})

test('maxRetries is honoured when overridden', async () => {
    const { delays, sleepFn } = recordingSleep()
    const hb = flakyHeartbeat(99)
    const result = await heartbeatSessionLeaseWithRetry(hb.fn, { sleepFn, maxRetries: 1 })
    assert.equal(result.outcome, 'transient')
    assert.equal(result.attempts, 2)
    assert.deepEqual(delays, [1000])
})
