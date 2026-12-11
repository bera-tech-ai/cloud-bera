'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createPostgresAuthState } = require('../Library/lib/postgres-auth-state')

const fakeBaileys = {
    BufferJSON: {
        replacer: (_key, value) => Buffer.isBuffer(value)
            ? { type: 'Buffer', data: [...value] }
            : value,
        reviver: (_key, value) => value?.type === 'Buffer' && Array.isArray(value.data)
            ? Buffer.from(value.data)
            : value
    },
    initAuthCreds: () => ({ registered: false, noiseKey: { private: Buffer.from('fresh') } }),
    proto: { Message: { AppStateSyncKeyData: { fromObject: value => ({ ...value, revived: true }) } } }
}

const createFakePool = () => {
    const rows = new Map()
    const seenSql = []
    const keyFor = (sid, type, id) => `${sid}\u0000${type}\u0000${id}`
    const query = async (sql, params = []) => {
        seenSql.push(String(sql))
        // Phase 4: table names are schema-qualified ("berahost"."bera_whatsapp_auth").
        // Match on the table name with the qualifier and quoting stripped.
        const text = String(sql).trim().toUpperCase().replace(/"[^"]+"\./g, '').replace(/"/g, '')
        if (text.startsWith('CREATE TABLE')) return { rows: [] }
        if (text.startsWith('SELECT PAYLOAD')) {
            const row = rows.get(keyFor(...params))
            return { rows: row ? [{ payload: row.payload }] : [] }
        }
        if (text.startsWith('SELECT AUTH_TYPE, COUNT(')) {
            const [sid, types] = params
            const counts = new Map()
            for (const key of rows.keys()) {
                const [rowSid, rowType] = key.split('\u0000')
                if (rowSid === sid && types.includes(rowType)) counts.set(rowType, (counts.get(rowType) || 0) + 1)
            }
            return { rows: [...counts.entries()].map(([auth_type, n]) => ({ auth_type, n })) }
        }
        if (text.startsWith('SELECT AUTH_KEY, PAYLOAD')) {
            const [sid, type, ids] = params
            return { rows: ids.map(id => rows.get(keyFor(sid, type, id))).filter(Boolean).map(row => ({ auth_key: row.id, payload: row.payload })) }
        }
        if (text.startsWith('INSERT INTO BERA_WHATSAPP_AUTH')) {
            const [sid, type, id, payload] = params
            rows.set(keyFor(sid, type, id), { id, payload: typeof payload === 'string' ? JSON.parse(payload) : payload })
            return { rows: [] }
        }
        if (text.startsWith('DELETE FROM BERA_WHATSAPP_AUTH')) {
            if (params.length === 1) {
                for (const [key, row] of rows) if (key.startsWith(`${params[0]}\u0000`)) rows.delete(key)
            } else if (params.length === 2) {
                for (const [key] of rows) if (key.startsWith(`${params[0]}\u0000`) && !key.startsWith(`${params[0]}\u0000${params[1]}\u0000`)) rows.delete(key)
            } else rows.delete(keyFor(...params))
            return { rows: [] }
        }
        if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return { rows: [] }
        throw new Error(`Unexpected SQL in fake pool: ${sql}`)
    }
    return {
        rows,
        seenSql,
        query,
        connect: async () => ({ query, release() {} })
    }
}

const makeLegacyState = (creds = { registered: true, account: { id: 'legacy-account' } }, values = {}) => {
    const stored = new Map(Object.entries(values))
    return {
        creds,
        keys: {
            get: async (type, ids) => Object.fromEntries(ids.map(id => [id, stored.get(`${type}:${id}`) ?? null])),
            set: async data => {
                for (const [type, entries] of Object.entries(data || {})) {
                    for (const [id, value] of Object.entries(entries || {})) {
                        const mapKey = `${type}:${id}`
                        if (value == null) stored.delete(mapKey)
                        else stored.set(mapKey, value)
                    }
                }
            }
        },
        saveCreds: async () => {},
        stored
    }
}

const encryptionKey = 'unit-test-only-session-encryption-secret'

test('persists encrypted credentials and prefers database credentials on restart', async () => {
    const pool = createFakePool()
    const first = await createPostgresAuthState({ pool, encryptionKey, legacyState: makeLegacyState(), baileys: fakeBaileys })
    assert.equal(first.state.creds.account.id, 'legacy-account')
    await first.saveCreds()

    const storedRow = [...pool.rows.values()].find(row => row.id === '')
    assert.ok(storedRow)
    assert.equal(JSON.stringify(storedRow.payload).includes('legacy-account'), false)

    const localFallback = makeLegacyState({ registered: false, account: { id: 'new-local-state' } })
    const second = await createPostgresAuthState({
        pool,
        encryptionKey,
        legacyState: localFallback,
        baileys: fakeBaileys
    })
    assert.equal(second.state.creds.account.id, 'legacy-account')
    assert.equal(localFallback.creds.account.id, 'legacy-account')
})

test('lazily migrates missing legacy Signal keys and preserves binary values', async () => {
    const pool = createFakePool()
    const legacy = makeLegacyState(undefined, {
        'session:peer:1': { key: Buffer.from([1, 2, 3]) },
        'app-state-sync-key:sync-1': { keyData: Buffer.from([4, 5]) }
    })
    const auth = await createPostgresAuthState({ pool, encryptionKey, legacyState: legacy, baileys: fakeBaileys })

    const session = await auth.state.keys.get('session', ['peer:1'])
    assert.deepEqual(session['peer:1'].key, Buffer.from([1, 2, 3]))
    assert.ok(legacy.stored.has('session:peer:1'))

    const sync = await auth.state.keys.get('app-state-sync-key', ['sync-1'])
    assert.deepEqual(sync['sync-1'].keyData, Buffer.from([4, 5]))
    assert.equal(sync['sync-1'].revived, true)
})

test('persists key updates and deletions to PostgreSQL and the local fallback', async () => {
    const pool = createFakePool()
    const legacy = makeLegacyState()
    const auth = await createPostgresAuthState({ pool, encryptionKey, legacyState: legacy, baileys: fakeBaileys })
    await auth.state.keys.set({ session: { 'peer:1': { key: Buffer.from('persisted') } } })
    assert.equal((await auth.state.keys.get('session', ['peer:1']))['peer:1'].key.toString(), 'persisted')
    assert.ok(legacy.stored.has('session:peer:1'))

    await auth.state.keys.set({ session: { 'peer:1': null } })
    assert.equal((await auth.state.keys.get('session', ['peer:1']))['peer:1'], null)
    assert.equal(legacy.stored.has('session:peer:1'), false)
})

test('refuses database-backed auth storage without a strong encryption key', async () => {
    const pool = createFakePool()
    await assert.rejects(
        createPostgresAuthState({ pool, encryptionKey: 'short', legacyState: makeLegacyState(), baileys: fakeBaileys }),
        /BERA_SESSION_ENCRYPTION_KEY/
    )
})

test('one undecryptable row does not fail the whole key lookup', async () => {
    const pool = createFakePool()
    const legacy = makeLegacyState()
    const auth = await createPostgresAuthState({ pool, encryptionKey, legacyState: legacy, baileys: fakeBaileys })
    await auth.state.keys.set({ session: { 'peer:1': { key: Buffer.from('good') }, 'peer:2': { key: Buffer.from('bad') } } })
    // Remove the legacy copy too, so only the (corrupt) database row remains.
    legacy.stored.delete('session:peer:2')
    // Corrupt one stored row (e.g. written under a rotated encryption key).
    for (const row of pool.rows.values()) {
        if (row.id === 'peer:2') row.payload = { version: 99, iv: '', tag: '', data: '' }
    }
    const out = await auth.state.keys.get('session', ['peer:1', 'peer:2'])
    assert.equal(out['peer:1'].key.toString(), 'good')
    assert.equal(out['peer:2'], null)
})

test('a failing local-file mirror does not fail a database key write', async () => {
    const pool = createFakePool()
    const legacy = makeLegacyState()
    legacy.keys.set = async () => { throw new Error('local disk gone') }
    legacy.saveCreds = async () => { throw new Error('local disk gone') }
    const auth = await createPostgresAuthState({ pool, encryptionKey, legacyState: legacy, baileys: fakeBaileys })
    // Must resolve (database holds the data) even though the mirror throws.
    await auth.state.keys.set({ session: { 'peer:1': { key: Buffer.from('kept') } } })
    await auth.saveCreds()
    assert.equal((await auth.state.keys.get('session', ['peer:1']))['peer:1'].key.toString(), 'kept')
})

test('verifyAuthState lists missing key types for a registered session', async () => {
    const pool = createFakePool()
    const auth = await createPostgresAuthState({ pool, encryptionKey, legacyState: makeLegacyState(), baileys: fakeBaileys })
    // Registered creds, nothing stored yet: every required type is missing.
    const missing = await auth.verifyAuthState()
    assert.deepEqual(missing, ['pre-key', 'app-state-sync-key', 'app-state-sync-version', 'session', 'sender-key', 'identity-key'])

    await auth.state.keys.set({
        'pre-key': { '1': { key: Buffer.from('p') } },
        'app-state-sync-key': { 'AAAAABOb': { keyData: Buffer.from('s') } },
        'app-state-sync-version': { 'critical_block': { version: 1 } },
        session: { 'peer:1': { key: Buffer.from('x') } },
        'sender-key': { 'g1': { key: Buffer.from('k') } },
        'identity-key': { 'peer:1': { key: Buffer.from('i') } }
    })
    assert.deepEqual(await auth.verifyAuthState(), [])
})

test('verifyAuthState stays silent for a fresh unpaired session', async () => {
    const pool = createFakePool()
    const auth = await createPostgresAuthState({
        pool,
        encryptionKey,
        legacyState: makeLegacyState({ registered: false }),
        baileys: fakeBaileys
    })
    assert.deepEqual(await auth.verifyAuthState(), [])
})

test('Phase 4: auth table is schema-qualified (berahost), never bare public', async () => {
    const pool = createFakePool()
    await createPostgresAuthState({ pool, encryptionKey, legacyState: makeLegacyState(), baileys: fakeBaileys })
    assert.ok(pool.seenSql.some(sql => sql.includes('"berahost"."bera_whatsapp_auth"')),
        `expected a qualified auth table reference, saw: ${pool.seenSql.join(' | ').slice(0, 400)}`)
    assert.equal(pool.seenSql.some(sql => /(^|\s)bera_whatsapp_auth(\s|\(|$)/.test(sql) && !sql.includes('"berahost"')), false)
})
