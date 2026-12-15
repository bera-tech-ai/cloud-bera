'use strict'

const crypto = require('crypto')
const low = require('lowdb')
const FileSync = require('lowdb/adapters/FileSync')
const path = require('path')
const fs = require('fs')
const { resolveDbSchema, qualified, quoteIdent } = require('../Library/lib/db-schema')
const { recordWriteSuccess, recordWriteFailure, getWriteHealth } = require('../Library/lib/db-health')
const { resolveTenantId } = require('../Library/lib/tenant')

const dbDir = path.resolve('./Database')
const dbPath = path.join(dbDir, 'db.json')
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true })

// Phase 4 — explicit PostgreSQL schema (spec §20). See Library/lib/db-schema.js:
// the old code set no search_path and used unqualified table names, so under
// the default path it read/wrote public.bera_state (legacy, no tenant_id)
// while the tenant-isolated rows live in berahost.bera_state. Every table
// below is schema-qualified through q(), and the pool also opens with an
// explicit search_path for the same schema.
const dbSchema = resolveDbSchema()
const q = table => qualified(dbSchema, table)
const beraStateTable = q('bera_state')
const sessionLeasesTable = q('bera_session_leases')

// Phase 4 — tenant allocation (spec §20). No manual env var per customer:
// an explicit BERA_TENANT_ID still wins, BERA_AUTH_SESSION_ID is the
// backwards-compatible fallback, otherwise the ID from a previous
// auto-generation is re-used from the marker file, and only a fresh install
// generates one (persisted once, so restarts never orphan state).
const tenantMarkerPath = path.join(dbDir, '.tenant-id')
const tenantResolution = resolveTenantId({
    readMarker: () => fs.existsSync(tenantMarkerPath) ? fs.readFileSync(tenantMarkerPath, 'utf8') : '',
    writeMarker: value => fs.writeFileSync(tenantMarkerPath, `${value}\n`, 'utf8')
})
const tenantId = tenantResolution.tenantId
if (tenantResolution.generated) {
    console.log(`[DB] No tenant configured — generated tenant ${tenantId} (saved to ${tenantMarkerPath}). Set BERA_TENANT_ID to pin it.`)
}

const defaultData = {
    users: {},
    groups: {},
    projects: {},
    projectSupport: { projects: {}, cases: {}, activeByUser: {}, activeByChat: {} },
    deployments: {},
    chatbera: { enabled: {}, languagePreferences: {}, voiceReplies: {} },
    audit: [],
    keys: {},
    settings: {
        // NOTE: toggle defaults live in Library/lib/bot-settings.js, NOT
        // here. A toggle key that is undefined in the DB reads its module
        // default — and only an undefined key can be seeded from a
        // deploy-time env var. Putting shipped defaults here would make
        // every key "set", so env seeding could never take effect on a
        // fresh install and initDb would have to force values (the old
        // bug: autoStatusView/autoTyping forced true on every boot).
        // Identity fields seeded from env land here too (see seedFromEnv).
        welcome: false,
        prefix: '',
        autoReplies: {},
        schedules: [],
        bios: [],
        currentBioIndex: 0
    },
    stats: { totalCommands: 0, startedAt: Date.now() },
    reminders: [],
    // Scheduled group promos (Library/actions/scheduled-promo.js): poster
    // image stored base64 (size-guarded, cleared on completion) plus
    // per-group sent/failed progress, so a restart resumes mid-blast
    // without re-sending. Persisted via the same lowdb JSON + Postgres
    // bera_state snapshot as reminders.
    scheduledPromos: [],
    cronJobs: [],
    // Pending WhatsApp confirmation tokens (Library/lib/wa-actions.js):
    // { token, owner, action, createdAt, expiresAt }. Written on every
    // stage/consume/cancel and pruned of expired entries on boot, so a
    // staged send/story survives a restart but never outlives its 2-minute
    // TTL. Persisted with the rest of this state (lowdb JSON + Postgres
    // bera_state snapshot) by global.db.write().
    pendingConfirmations: [],
    pendingCreds: {},
    sessions: {}
}

let _db
let _pool = null
let _provider = 'json'
let _persistQueue = Promise.resolve()
const leaseOwnerId = String(process.env.BERA_INSTANCE_ID || `${process.pid}-${crypto.randomUUID()}`)
const leaseTtlSeconds = Math.max(30, Number(process.env.BERA_SESSION_LEASE_TTL || 90))
// Generation fencing: the platform injects a fresh, increasing
// BERA_LEASE_GENERATION on every deployment start. A start with a higher
// generation takes the lease over immediately, even if the previous
// instance is still heartbeating — that instance may be a zombie on a
// different host instance that no local process kill can reach
// (deployment 7, 2026-12-13: heartbeat 10-15 s old through attempts
// 3-5/20 after republish). The zombie's next heartbeat then matches no
// owner row, its reacquire fails against the fresh heartbeat, and it
// exits itself. No generation (local runs) = 0 = old behaviour.
const leaseGeneration = Math.max(0, Math.floor(Number(process.env.BERA_LEASE_GENERATION || 0)) || 0)

const mergeDefaults = (base, value) => {
    if (Array.isArray(base)) return Array.isArray(value) ? value : base
    if (base && typeof base === 'object') {
        const result = { ...base }
        for (const [key, val] of Object.entries(value || {})) result[key] = key in result ? mergeDefaults(result[key], val) : val
        return result
    }
    return value === undefined ? base : value
}

const ensureSessionLeaseTable = async () => {
    if (!_pool) return false
    await _pool.query(`
        CREATE TABLE IF NOT EXISTS ${sessionLeasesTable} (
            session_id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            generation BIGINT NOT NULL DEFAULT 0
        )
    `)
    await _pool.query(
        `ALTER TABLE ${sessionLeasesTable} ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0`
    )
    return true
}

const acquireSessionLease = async (sessionId) => {
    if (!_pool) return { acquired: true, ownerId: leaseOwnerId, provider: 'local' }
    const sid = String(sessionId || tenantId).trim() || tenantId
    await ensureSessionLeaseTable()
    const result = await _pool.query(
        `INSERT INTO ${sessionLeasesTable} (session_id, owner_id, acquired_at, heartbeat_at, generation)
         VALUES ($1, $2, NOW(), NOW(), $4)
         ON CONFLICT (session_id) DO UPDATE
         SET owner_id = EXCLUDED.owner_id,
             generation = GREATEST(${sessionLeasesTable}.generation, EXCLUDED.generation),
             acquired_at = CASE
                 WHEN ${sessionLeasesTable}.owner_id = EXCLUDED.owner_id
                   OR ${sessionLeasesTable}.heartbeat_at < NOW() - ($3 * INTERVAL '1 second')
                   OR EXCLUDED.generation > ${sessionLeasesTable}.generation
                 THEN NOW() ELSE ${sessionLeasesTable}.acquired_at END,
             heartbeat_at = CASE
                 WHEN ${sessionLeasesTable}.owner_id = EXCLUDED.owner_id
                   OR ${sessionLeasesTable}.heartbeat_at < NOW() - ($3 * INTERVAL '1 second')
                   OR EXCLUDED.generation > ${sessionLeasesTable}.generation
                 THEN NOW() ELSE ${sessionLeasesTable}.heartbeat_at END
         WHERE ${sessionLeasesTable}.owner_id = EXCLUDED.owner_id
            OR ${sessionLeasesTable}.heartbeat_at < NOW() - ($3 * INTERVAL '1 second')
            OR EXCLUDED.generation > ${sessionLeasesTable}.generation
         RETURNING owner_id, heartbeat_at`,
        [sid, leaseOwnerId, leaseTtlSeconds, leaseGeneration]
    )
    const row = result.rows[0]
    if (row && row.owner_id === leaseOwnerId) {
        return {
            acquired: true,
            ownerId: row.owner_id,
            sessionId: sid,
            ttlSeconds: leaseTtlSeconds,
            provider: 'postgresql'
        }
    }
    // Blocked: report how fresh the holder's heartbeat is. A heartbeat only
    // seconds old means a live (possibly zombie) process is still holding
    // the lease and it will NOT expire on its own; an old one would have
    // been taken over above. Without this the log cannot distinguish them.
    let heartbeatAgeSeconds = null
    try {
        const existing = await _pool.query(
            `SELECT owner_id, EXTRACT(EPOCH FROM (NOW() - heartbeat_at)) AS age_seconds
             FROM ${sessionLeasesTable} WHERE session_id = $1`,
            [sid]
        )
        const held = existing.rows[0]
        if (held) heartbeatAgeSeconds = Math.max(0, Math.round(Number(held.age_seconds)))
        return {
            acquired: false,
            ownerId: held?.owner_id || null,
            heartbeatAgeSeconds,
            sessionId: sid,
            ttlSeconds: leaseTtlSeconds,
            provider: 'postgresql'
        }
    } catch {
        return {
            acquired: false,
            ownerId: row?.owner_id || null,
            heartbeatAgeSeconds,
            sessionId: sid,
            ttlSeconds: leaseTtlSeconds,
            provider: 'postgresql'
        }
    }
}

const heartbeatSessionLease = async (sessionId) => {
    if (!_pool) return true
    const sid = String(sessionId || tenantId).trim() || tenantId
    await ensureSessionLeaseTable()
    const result = await _pool.query(
        `UPDATE ${sessionLeasesTable} SET heartbeat_at = NOW()
         WHERE session_id = $1 AND owner_id = $2 RETURNING session_id`,
        [sid, leaseOwnerId]
    )
    if (result.rowCount === 1) return true

    // The table may have been recreated or the lease may have been cleared by
    // an administrator. Reacquire this process's lease rather than killing a
    // healthy bot and making it appear offline.
    const reacquired = await acquireSessionLease(sid)
    return reacquired.acquired
}

const releaseSessionLease = async (sessionId) => {
    if (!_pool) return
    const sid = String(sessionId || tenantId).trim() || tenantId
    await _pool.query(
        `DELETE FROM ${sessionLeasesTable} WHERE session_id = $1 AND owner_id = $2`,
        [sid, leaseOwnerId]
    )
}

// PostgreSQL jsonb rejects two things JSON.stringify happily emits:
// \u0000 escapes (a NUL inside any stored string - e.g. binary junk that
// leaked into a build error message) and unpaired surrogate escapes.
// One poisoned string must never block EVERY state write, so the
// serialized snapshot is cleaned before it is sent: NULs and lone
// surrogates become U+FFFD. (Seen live 2026-11-26: a PNG header parsed
// as text in a build record froze all persistence for ~an hour.)
const sanitizeSnapshotJson = (json) => json
    .replace(/\\u0000/g, '\\ufffd')
    .replace(/\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})/g, '\\ufffd')
    .replace(/(?<!\\u[dD][89abAB][0-9a-fA-F]{2})\\u[dD][c-fC-F][0-9a-fA-F]{2}/g, '\\ufffd')

const persistPostgres = () => {
    if (!_pool || !_db) return Promise.resolve()
    const snapshot = sanitizeSnapshotJson(JSON.stringify(_db.getState()))
    // Phase 4 — a failed write must not silently discard state (spec §20).
    // The promise still resolves (callers must not crash the bot on a
    // transient outage), but the failure is now recorded in the write-health
    // alarm (Library/lib/db-health.js) instead of only being console-logged:
    // check getWriteHealth() / global.db.writeHealth before trusting that
    // PostgreSQL holds the latest state.
    _persistQueue = _persistQueue.then(async () => {
        await _pool.query(
            `INSERT INTO ${beraStateTable} (tenant_id, data, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (tenant_id)
             DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
            [tenantId, snapshot]
        )
        recordWriteSuccess()
    }).catch(error => {
        const health = recordWriteFailure(error)
        console.error(`[DB] PostgreSQL write failed (${health.consecutiveFailures} consecutive):`, error.message)
    })
    return _persistQueue
}

const migrateStateTable = async () => {
    // Phase 4: the schema is created explicitly first — a fresh database has
    // no berahost schema, and the old code relied on the default search_path.
    await _pool.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(dbSchema)}`)
    await _pool.query(`
        CREATE TABLE IF NOT EXISTS ${beraStateTable} (
            tenant_id TEXT PRIMARY KEY,
            data JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `)

    const columns = await _pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = $1
          AND table_name = 'bera_state'
    `, [dbSchema])
    const names = new Set(columns.rows.map(row => row.column_name))

    // Migrate the original or partially migrated schema:
    //   id INTEGER PRIMARY KEY, data JSONB, updated_at TIMESTAMPTZ
    // The existing global row is assigned to the current tenant so its data is
    // preserved. The advisory lock prevents two bot processes from changing
    // this shared table at the same time.
    const client = await _pool.connect()
    try {
        await client.query('BEGIN')
        await client.query("SELECT pg_advisory_xact_lock(hashtext('bera_state_tenant_migration'))")

        const lockedColumns = await client.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name = 'bera_state'
        `, [dbSchema])
        const lockedNames = new Set(lockedColumns.rows.map(row => row.column_name))
        const hasId = lockedNames.has('id')
        const hasTenantId = lockedNames.has('tenant_id')

        if (hasId && !hasTenantId) {
            await client.query(`ALTER TABLE ${beraStateTable} ADD COLUMN tenant_id TEXT`)
        }

        if (hasId || hasTenantId) {
            await client.query(
                `UPDATE ${beraStateTable} SET tenant_id = $1 WHERE tenant_id IS NULL`,
                [tenantId]
            )
            await client.query(`ALTER TABLE ${beraStateTable} ALTER COLUMN tenant_id SET NOT NULL`)

            // Keep the legacy id column for compatibility with old tooling,
            // but make it nullable because new tenant rows do not use it.
            if (hasId) await client.query(`ALTER TABLE ${beraStateTable} ALTER COLUMN id DROP NOT NULL`)

            // Drop whichever primary-key constraint the old table used, then
            // make tenant_id the sole identity for application state. The
            // constraint is looked up by schema + table name (a DO block
            // cannot take query parameters, and 'bera_state'::regclass
            // would resolve through search_path instead of explicitly).
            const pk = await client.query(`
                SELECT c.conname
                FROM pg_constraint c
                JOIN pg_class t ON t.oid = c.conrelid
                JOIN pg_namespace n ON n.oid = t.relnamespace
                WHERE n.nspname = $1 AND t.relname = 'bera_state' AND c.contype = 'p'
            `, [dbSchema])
            if (pk.rows[0]) {
                await client.query(`ALTER TABLE ${beraStateTable} DROP CONSTRAINT ${quoteIdent(pk.rows[0].conname)}`)
            }
            await client.query(`ALTER TABLE ${beraStateTable} ADD CONSTRAINT bera_state_pkey PRIMARY KEY (tenant_id)`)
        }

        await client.query('COMMIT')
        if (hasId || hasTenantId) console.log(`[DB] Ensured bera_state tenant schema for: ${tenantId}`)
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
    } finally {
        client.release()
    }
}

const initPostgres = async () => {
    if (!process.env.DATABASE_URL) return false
    let Pool
    try { ({ Pool } = require('pg')) } catch (error) {
        console.error('[DB] DATABASE_URL is set but pg is unavailable:', error.message)
        return false
    }
    try {
        _pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            max: Number(process.env.DB_POOL_MAX || 5),
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 30000,
            // NOTE (2026-11-25): do NOT pass search_path as a Pool `options`
            // startup parameter — the Neon pooler rejects it outright
            // ("unsupported startup parameter in options: search_path"),
            // which made every boot fall back to JSON storage. Tenant
            // isolation does not need it: every table name in this file is
            // schema-qualified via qualified()/beraStateTable, so no query
            // can silently resolve to public.bera_state.
            ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false }
        })

        await migrateStateTable()
        const result = await _pool.query(
            `SELECT data FROM ${beraStateTable} WHERE tenant_id = $1`,
            [tenantId]
        )
        if (result.rows[0]?.data) _db.setState(mergeDefaults(defaultData, result.rows[0].data)).write()
        await persistPostgres()
        _provider = 'postgresql'
        console.log(`[DB] PostgreSQL persistence enabled for tenant: ${tenantId} (schema: ${dbSchema})`)
        return true
    } catch (error) {
        console.error('[DB] PostgreSQL unavailable; using JSON fallback:', error.message)
        try { await _pool?.end() } catch {}
        _pool = null
        return false
    }
}

const initDb = async () => {
    const adapter = new FileSync(dbPath)
    _db = low(adapter)
    _db.defaults(defaultData).write()
    await initPostgres()
    // Unified settings (Library/lib/bot-settings.js): deploy-time env vars
    // seed toggles + identity fields that are still unset — never force a
    // value here. (The old code forced autoStatusView/autoTyping to true
    // on EVERY boot, silently clobbering the owner's toggles and any
    // deploy-time env.)
    try {
        const { seedFromEnv } = require('../Library/lib/bot-settings')
        const filled = seedFromEnv(_db.getState(), process.env)
        const allFilled = [...filled.toggles, ...filled.identity]
        if (allFilled.length) {
            writeState()
            console.log(`[DB] Seeded settings from env: ${allFilled.join(', ')}`)
        }
    } catch (error) {
        console.error('[DB] Could not apply env settings defaults:', error.message)
    }

    global.db = {
        get data() { return _db.getState() },
        write: () => writeState(),
        get provider() { return _provider },
        get tenantId() { return tenantId },
        get tenantSource() { return tenantResolution.source },
        get dbSchema() { return dbSchema },
        get writeHealth() { return getWriteHealth() },
        get ready() { return Boolean(_db) },
        get pool() { return _pool }
    }
    console.log('[DB] Database initialized using', _provider, _provider === 'json' ? `at ${dbPath}` : `with tenant ${tenantId} and local JSON cache`)
    return global.db
}

const writeState = () => {
    _db.write()
    return persistPostgres()
}

const getUser = sender => {
    const state = _db.getState()
    if (!state.users[sender]) {
        state.users[sender] = { name: '', banned: false, premium: false, limit: 10, limitReset: '', exp: 0, level: 0, registered: false, lastclaim: 0, commandCount: 0, nickHistory: [], nickMsgIds: [], createdAt: Date.now() }
        writeState()
    }
    if (state.users[sender].commandCount === undefined) state.users[sender].commandCount = 0
    if (state.users[sender].limitReset === undefined) state.users[sender].limitReset = ''
    return state.users[sender]
}

const getGroup = jid => {
    if (!jid) return null
    const state = _db.getState()
    if (!state.groups[jid]) {
        state.groups[jid] = { jid, enabled: true, beraTrigger: true, autoReply: false, tagReply: true, language: 'en', createdAt: Date.now(), updatedAt: Date.now() }
        writeState()
    }
    return state.groups[jid]
}

const saveProject = (id, project) => {
    if (!id) throw new Error('Project id is required')
    const state = _db.getState()
    state.projects[id] = { ...(state.projects[id] || {}), ...project, id, updatedAt: Date.now() }
    writeState()
    return state.projects[id]
}
const getProject = id => _db.getState().projects?.[id] || null
const listProjects = owner => Object.values(_db.getState().projects || {}).filter(p => !owner || p.owner === owner || p.userId === owner)

const saveDeployment = (id, deployment) => {
    if (!id) throw new Error('Deployment id is required')
    const state = _db.getState()
    state.deployments[id] = { ...(state.deployments[id] || {}), ...deployment, id, updatedAt: Date.now() }
    writeState()
    return state.deployments[id]
}

const saveSession = (id, session) => {
    if (!id) throw new Error('Session id is required')
    const state = _db.getState()
    state.sessions[id] = { ...(state.sessions[id] || {}), ...session, id, updatedAt: Date.now() }
    writeState()
    return state.sessions[id]
}
const getSession = id => _db.getState().sessions?.[id] || null

const recordAudit = event => {
    const state = _db.getState()
    state.audit = Array.isArray(state.audit) ? state.audit : []
    state.audit.push({ ...event, at: Date.now() })
    if (state.audit.length > 1000) state.audit = state.audit.slice(-1000)
    writeState()
    return state.audit[state.audit.length - 1]
}

const closeDb = async () => { try { await _pool?.end() } finally { _pool = null } }

module.exports = {
    sanitizeSnapshotJson,
    initDb,
    closeDb,
    acquireSessionLease,
    heartbeatSessionLease,
    releaseSessionLease,
    getUser,
    getGroup,
    saveProject,
    getProject,
    listProjects,
    saveDeployment,
    saveSession,
    getSession,
    recordAudit,
    // Phase 4: explicit schema + failed-write alarm (spec §20).
    get dbSchema() { return dbSchema },
    get tenantId() { return tenantId },
    get tenantSource() { return tenantResolution.source },
    getWriteHealth
}
