'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.BERA_AGENT_STATE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bera-agent-state-')), 'state.json')
const agentOs = require('../Library/actions/agent-os.js')

const tmpProject = (files, extra = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bera-agent-db-'))
    for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content)
    }
    return { id: `test-${Math.random().toString(36).slice(2)}`, name: 'school-portal', dir, task: 'build a school portal with student login', repairs: [], events: [], ...extra }
}

test('briefNeedsDatabase: portals/CRUD/data briefs yes, brochure sites no', () => {
    assert.equal(agentOs.briefNeedsDatabase('build a school management system with admin, staff and student portals'), true)
    assert.equal(agentOs.briefNeedsDatabase('chama tracker: record monthly contributions, store data so it survives page refresh'), true)
    assert.equal(agentOs.briefNeedsDatabase('a booking system where customers login and book appointments'), true)
    assert.equal(agentOs.briefNeedsDatabase('a beautiful landing page for a coffee shop with photos and a menu'), false)
    assert.equal(agentOs.briefNeedsDatabase('personal portfolio website with about and contact sections'), false)
    assert.equal(agentOs.briefNeedsDatabase(''), false)
})

test('projectDbSchema: sanitized, stable, unique per project id', () => {
    const a = { id: 'school-portal-aaaa1111', name: 'Kitale National Polytechnic Portal!' }
    const b = { id: 'school-portal-bbbb2222', name: 'Kitale National Polytechnic Portal!' }
    const sa = agentOs.projectDbSchema(a)
    assert.match(sa, /^proj_[a-z0-9_]+$/)
    assert.ok(sa.length <= 63)
    assert.equal(agentOs.projectDbSchema(a), sa)
    assert.notEqual(agentOs.projectDbSchema(b), sa)
    // Recorded schema wins (edits/redeploys reuse the same schema).
    assert.equal(agentOs.projectDbSchema({ ...a, database: { schema: 'proj_existing_123456' } }), 'proj_existing_123456')
})

test('provisionProjectDatabase: creates schema via pg, records it, reuses on second call', async () => {
    const queries = []
    const factory = () => ({ query: async sql => { queries.push(sql) }, end: async () => {} })
    const record = tmpProject({})
    const db = await agentOs.provisionProjectDatabase(record, { pgPoolFactory: factory, databaseUrl: 'postgres://u:p@host/db' })
    assert.equal(db.provisioned, true)
    assert.match(db.schema, /^proj_school_portal_[a-f0-9]{6}$/)
    assert.deepEqual(queries, [`CREATE SCHEMA IF NOT EXISTS "${db.schema}"`])
    const again = await agentOs.provisionProjectDatabase(record, { pgPoolFactory: factory, databaseUrl: 'postgres://u:p@host/db' })
    assert.equal(again.schema, db.schema)
    assert.equal(queries.length, 1)
})

test('provisionProjectDatabase: static brief provisions nothing', async () => {
    const record = tmpProject({}, { task: 'landing page for a barber shop' })
    const db = await agentOs.provisionProjectDatabase(record, { pgPoolFactory: () => { throw new Error('must not connect') } })
    assert.equal(db, null)
    assert.equal(record.database, undefined)
})

test('provisionProjectDatabase: Neon failure degrades honestly to file store, secret scrubbed', async () => {
    const factory = () => ({ query: async () => { throw new Error('connect ECONNREFUSED postgres://user:secretpw@host/db') }, end: async () => {} })
    const record = tmpProject({})
    const db = await agentOs.provisionProjectDatabase(record, { pgPoolFactory: factory, databaseUrl: 'postgres://u:p@host/db' })
    assert.equal(db.provisioned, false)
    assert.equal(db.fallback, 'file')
    assert.doesNotMatch(db.reason, /secretpw/)
    assert.match(agentOs.databaseNote(record), /file store/)
})

test('databaseEnvVars: only when provisioned, carries schema', () => {
    const prev = process.env.DATABASE_URL
    process.env.DATABASE_URL = 'postgres://u:p@host/db'
    try {
        assert.deepEqual(agentOs.databaseEnvVars({ database: { provisioned: false } }), {})
        const env = agentOs.databaseEnvVars({ database: { provisioned: true, schema: 'proj_x_123456' } })
        assert.equal(env.DB_SCHEMA, 'proj_x_123456')
        assert.equal(env.DATABASE_URL, 'postgres://u:p@host/db')
    } finally {
        if (prev === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prev
    }
})

test('databaseContractText: env-based, names schema, no connection string', () => {
    const text = agentOs.databaseContractText({ id: 'x1', name: 'knp-portal' })
    assert.match(text, /process\.env\.DATABASE_URL/)
    assert.match(text, /DB_SCHEMA/)
    assert.match(text, /CREATE TABLE IF NOT EXISTS/)
    assert.doesNotMatch(text, /postgres:\/\//)
})

test('scrubConnectionStrings: hardcoded URL replaced with env lookup', () => {
    const record = tmpProject({
        'server.js': "const { Pool } = require('pg');\nconst pool = new Pool({ connectionString: 'postgres://user:secretpw@ep-host.neon.tech/db' });\n"
    })
    assert.equal(agentOs.scrubConnectionStrings(record), 1)
    const out = fs.readFileSync(path.join(record.dir, 'server.js'), 'utf8')
    assert.doesNotMatch(out, /secretpw/)
    assert.match(out, /connectionString: process\.env\.DATABASE_URL/)
})

test('ensureDatabaseWiring: injects SET search_path on connect + env connection string, idempotent', () => {
    const record = tmpProject({
        'server.js': "const { Pool } = require('pg');\nconst pool = new Pool({ max: 5 });\n"
    }, { database: { needed: true, provisioned: true, schema: 'proj_school_portal_abc123' } })
    assert.equal(agentOs.ensureDatabaseWiring(record), 1)
    const out = fs.readFileSync(path.join(record.dir, 'server.js'), 'utf8')
    assert.match(out, /SET search_path/)
    assert.match(out, /pool\.on\('connect'/)
    assert.match(out, /process\.env\.DB_SCHEMA \|\| 'proj_school_portal_abc123'/)
    assert.match(out, /connectionString: process\.env\.DATABASE_URL/)
    assert.equal(agentOs.ensureDatabaseWiring(record), 0)
})

test('databasePersistenceCheck: file-store code fails, pg code passes, unprovisioned is null', () => {
    const db = { needed: true, provisioned: true, schema: 'proj_school_portal_abc123' }
    const fileStore = tmpProject({ 'server.js': "const fs=require('fs'); const data=JSON.parse(fs.readFileSync('data/db.json'));\n" }, { database: db })
    const fail = agentOs.databasePersistenceCheck(fileStore)
    assert.equal(fail.success, false)
    assert.match(fail.output, /proj_school_portal_abc123/)
    const pgApp = tmpProject({
        'server.js': "const { Pool } = require('pg');\nconst DB_SCHEMA = process.env.DB_SCHEMA || 'proj_school_portal_abc123';\nconst pool = new Pool({ connectionString: process.env.DATABASE_URL });\npool.on('connect', c => c.query('SET search_path TO \"' + DB_SCHEMA + '\", public'));\n"
    }, { database: db })
    assert.equal(agentOs.databasePersistenceCheck(pgApp).success, true)
    assert.equal(agentOs.databasePersistenceCheck(tmpProject({})), null)
})

test('ensureDatabaseWiring: strips crashing options search_path startup parameter', () => {
    const record = tmpProject({
        'server.js': "const { Pool } = require('pg');\nconst pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=' + (process.env.DB_SCHEMA || 'proj_school_portal_abc123') });\n"
    }, { database: { needed: true, provisioned: true, schema: 'proj_school_portal_abc123' } })
    agentOs.ensureDatabaseWiring(record)
    const out = fs.readFileSync(path.join(record.dir, 'server.js'), 'utf8')
    assert.doesNotMatch(out, /options:/)
    assert.match(out, /SET search_path/)
    assert.equal(agentOs.databasePersistenceCheck(record).success, true)
})

test('dropProjectDatabase: owner gate enforced, drops only when authorized', async () => {
    const queries = []
    const factory = () => ({ query: async sql => { queries.push(sql) }, end: async () => {} })
    const record = tmpProject({}, { database: { needed: true, provisioned: true, schema: 'proj_school_portal_abc123' } })
    const denied = await agentOs.dropProjectDatabase(record, { pgPoolFactory: factory, databaseUrl: 'postgres://u:p@host/db' })
    assert.equal(denied.success, false)
    assert.equal(queries.length, 0)
    const dropped = await agentOs.dropProjectDatabase(record, { ownerAuthorized: true, pgPoolFactory: factory, databaseUrl: 'postgres://u:p@host/db' })
    assert.equal(dropped.success, true)
    assert.deepEqual(queries, ['DROP SCHEMA IF EXISTS "proj_school_portal_abc123" CASCADE'])
    assert.equal(record.database.provisioned, false)
})
