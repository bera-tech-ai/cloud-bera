'use strict'
// Validated BeraHost key resolution: a stale settings/userSecrets key must
// not shadow a valid env key (2026-12-09 deploy 401 root cause).
const test = require('node:test')
const assert = require('node:assert/strict')
const berahost = require('../Library/actions/berahost')

const withEnv = async (db, env, fn) => {
    const prevDb = global.db
    const saved = {}
    for (const k of ['BH_API_KEY', 'BERAHOST_API_KEY']) { saved[k] = process.env[k]; delete process.env[k] }
    Object.assign(process.env, env)
    global.db = { data: db }
    try { return await fn() } finally {
        global.db = prevDb
        for (const k of ['BH_API_KEY', 'BERAHOST_API_KEY']) {
            if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
        }
    }
}

test('stale settings key falls through to valid env key', async () => {
    await withEnv({ settings: { bhApiKey: 'bh_stale' } }, { BH_API_KEY: 'bh_live' }, async () => {
        const probe = async key => key === 'bh_live'
        const r = await berahost.resolveKeyFor('shared', probe)
        assert.equal(r.key, 'bh_live')
        assert.equal(r.source, 'BH_API_KEY env')
    })
})

test('valid settings key still wins (setbhkey rotation preserved)', async () => {
    await withEnv({ settings: { bhApiKey: 'bh_rotated' } }, { BH_API_KEY: 'bh_env' }, async () => {
        const r = await berahost.resolveKeyFor('shared', async () => true)
        assert.equal(r.key, 'bh_rotated')
    })
})

test('all keys rejected reports sources plainly', async () => {
    await withEnv({ settings: { bhApiKey: 'bh_stale' } }, { BH_API_KEY: 'bh_dead' }, async () => {
        const r = await berahost.resolveKeyFor('shared', async () => false)
        assert.equal(r.key, null)
        assert.match(r.error, /rejected every configured API key/)
        assert.match(r.error, /bot settings key/)
        assert.match(r.error, /BH_API_KEY env/)
    })
})

test('network-unknown probe does not block deploy', async () => {
    await withEnv({ settings: { bhApiKey: 'bh_maybe' } }, {}, async () => {
        const r = await berahost.resolveKeyFor('shared', async () => null)
        assert.equal(r.key, 'bh_maybe')
    })
})

test('non-owner without own key gets no candidates', async () => {
    await withEnv({ settings: { bhApiKey: 'bh_owner' }, userSecrets: {} }, { BH_API_KEY: 'bh_env' }, async () => {
        const r = await berahost.resolveKeyFor('254700000099@s.whatsapp.net', async () => true)
        assert.equal(r.key, null)
        assert.equal(r.error, null)
    })
})
