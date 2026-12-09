'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.BERA_AGENT_STATE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bera-agent-state-')), 'state.json')
const agentOs = require('../Library/actions/agent-os.js')

const tmpProject = files => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bera-agent-build-fix-'))
    for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content)
    }
    return { id: `test-${Math.random().toString(36).slice(2)}`, name: 'test-app', dir, task: 'build a tracker web app', repairs: [], events: [] }
}

test('ensureResponsiveHtml injects viewport and @media when missing (ChamaSave shape)', () => {
    const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>body{margin:0}</style></head><body><main>Hi</main></body></html>'
    const { html: out, changed } = agentOs.ensureResponsiveHtml(html)
    assert.equal(changed, true)
    assert.match(out, /@media \(max-width:860px\)/)
    assert.match(out, /@media \(max-width:520px\)/)
    assert.match(out, /<main>Hi<\/main>/)
})

test('ensureResponsiveHtml adds viewport when absent and is idempotent', () => {
    const html = '<html><head><title>x</title></head><body><main>Hi</main></body></html>'
    const once = agentOs.ensureResponsiveHtml(html)
    assert.match(once.html, /name="viewport"/)
    assert.match(once.html, /@media/)
    const twice = agentOs.ensureResponsiveHtml(once.html)
    assert.equal(twice.changed, false)
    assert.equal(twice.html, once.html)
})

test('ensureResponsiveDesign heals an existing project so responsive check passes', () => {
    const record = tmpProject({
        'public/index.html': '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"></head><body><main>Chama</main></body></html>'
    })
    assert.equal(agentOs.responsiveDesignCheck(record).success, false)
    assert.equal(agentOs.ensureResponsiveDesign(record), 1)
    assert.equal(agentOs.responsiveDesignCheck(record).success, true)
    assert.equal(agentOs.ensureResponsiveDesign(record), 0)
})

test('executeStep writes HTML that already passes the responsive check', async () => {
    const record = tmpProject({})
    const result = await agentOs.executeStep(record, {
        action: 'write_file',
        path: 'public/index.html',
        content: '<!doctype html><html><head><title>App</title></head><body><main>App</main></body></html>'
    })
    assert.equal(result.success, true)
    assert.equal(agentOs.responsiveDesignCheck(record).success, true)
})

test('ensureEntrypointFile is a no-op when the start target exists or is not node', async () => {
    const ok = tmpProject({
        'package.json': JSON.stringify({ scripts: { start: 'node server.js' } }),
        'server.js': 'console.log(1)'
    })
    assert.equal(await agentOs.ensureEntrypointFile(ok), null)
    const statik = tmpProject({
        'package.json': JSON.stringify({ scripts: { start: 'npx serve .' } })
    })
    assert.equal(await agentOs.ensureEntrypointFile(statik), null)
})

test('repair limit message says what remains broken in plain words', async () => {
    const record = tmpProject({})
    record.repairs = [{}, {}]
    const result = await agentOs.repair(record, 'responsive-design: Site is not mobile-friendly: public/index.html is missing CSS @media queries', {})
    assert.equal(result.success, false)
    assert.match(result.error, /Repair limit reached\. Still broken: responsive-design/)
})

test('dependency guard declares packages the code requires but package.json forgot (KNP shape)', () => {
    const record = tmpProject({
        'package.json': JSON.stringify({ name: 'knp', scripts: { start: 'node server.js' }, dependencies: { express: '^4.19.2', bcryptjs: '^2.4.3' } }),
        'server.js': "const express = require('express')\nconst session = require('express-session')\nconst fs = require('fs')\nconst path = require('node:path')\nconst db = require('./db')\n"
    })
    assert.deepEqual(agentOs.findMissingDependencies(record), ['express-session'])
    assert.deepEqual(agentOs.ensureProjectDependencies(record), ['express-session'])
    const pkg = JSON.parse(fs.readFileSync(path.join(record.dir, 'package.json'), 'utf8'))
    assert.equal(pkg.dependencies['express-session'], '^1.18.0')
    assert.equal(pkg.dependencies.express, '^4.19.2')
    // Idempotent: nothing left to add.
    assert.deepEqual(agentOs.ensureProjectDependencies(record), [])
})

test('dependency guard ignores builtins, relative paths, comments and public/ browser code', () => {
    const record = tmpProject({
        'package.json': JSON.stringify({ name: 'x', dependencies: {} }),
        'server.js': "// const x = require('left-pad')\n/* require('also-fake') */\nconst http = require('http')\nconst fsp = require('fs/promises')\nconst local = require('./lib/util')\nconst url = 'https://example.com/require(\\'nope\\')'\n",
        'public/app.js': "const y = require('browser-only-pkg')\n"
    })
    assert.deepEqual(agentOs.findMissingDependencies(record), [])
    assert.deepEqual(agentOs.ensureProjectDependencies(record), [])
})

test('dependency guard handles scoped packages and subpath requires', () => {
    const record = tmpProject({
        'package.json': JSON.stringify({ name: 'x', dependencies: {} }),
        'server.js': "const io = require('socket.io')\nconst client = require('@supabase/supabase-js')\nconst sub = require('lodash/fp')\nimport thing from 'some-esm-pkg'\n"
    })
    assert.deepEqual(agentOs.findMissingDependencies(record), ['@supabase/supabase-js', 'lodash', 'socket.io', 'some-esm-pkg'])
    const added = agentOs.ensureProjectDependencies(record)
    assert.deepEqual(added, ['@supabase/supabase-js', 'lodash', 'socket.io', 'some-esm-pkg'])
    const pkg = JSON.parse(fs.readFileSync(path.join(record.dir, 'package.json'), 'utf8'))
    assert.equal(pkg.dependencies['socket.io'], '^4.7.5')
    assert.equal(pkg.dependencies['@supabase/supabase-js'], '*')
})

test('boot failure heal declares the exact missing module, ignores relative paths', () => {
    const record = tmpProject({
        'package.json': JSON.stringify({ name: 'x', dependencies: { express: '^4.19.2' } }),
        'server.js': "const session = require('express-session')\n"
    })
    const failure = "boot — Server exited during boot (code 1): Error: Cannot find module 'express-session'\nRequire stack:\n- /workspace/x/server.js"
    assert.equal(agentOs.fixMissingModuleDependencies(record, failure), 1)
    const pkg = JSON.parse(fs.readFileSync(path.join(record.dir, 'package.json'), 'utf8'))
    assert.equal(pkg.dependencies['express-session'], '^1.18.0')
    assert.equal(agentOs.fixMissingModuleDependencies(record, "Cannot find module './db'"), 0)
})

test('packages npm proved nonexistent are removed and never re-added by the guard', () => {
    const record = tmpProject({
        'package.json': JSON.stringify({ name: 'x', dependencies: { 'invented-pkg-xyz': '*', '@scope/invented': '*' } }),
        'server.js': "const a = require('invented-pkg-xyz')\nconst b = require('@scope/invented')\n"
    })
    const npmFailure = "npm error 404 Not Found - GET https://registry.npmjs.org/invented-pkg-xyz - Not found\nnpm error 404 'invented-pkg-xyz@*' is not in this registry.\nnpm error 404 '@scope/invented@*' is not in this registry."
    assert.equal(agentOs.fixUnresolvableDependencies(record, npmFailure), 2)
    const pkg = JSON.parse(fs.readFileSync(path.join(record.dir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dependencies, {})
    // Guard must not resurrect them from the requires still in the code.
    assert.deepEqual(agentOs.ensureProjectDependencies(record), [])
    assert.equal(agentOs.fixMissingModuleDependencies(record, "Cannot find module 'invented-pkg-xyz'"), 0)
})

test('auth guard injection defines undefined role middleware routes use (KNP shape)', () => {
    const record = tmpProject({
        'package.json': JSON.stringify({ name: 'knp', scripts: { start: 'node server.js' }, dependencies: { express: '^4.19.2' } }),
        'server.js': [
            "const express = require('express')",
            'const app = express()',
            'function requireRole(role) { return (req, res, next) => next() }',
            "app.post('/api/login', (req, res) => res.json({}))",
            "app.post('/api/admissions/approve', isAdmin, (req, res) => res.json({}))",
            "app.get('/api/students', isAdminOrStaff, (req, res) => res.json([]))",
            "app.get('/student', isStudent, (req, res) => res.send('ok'))",
            "app.get('/staff', requireRole('staff'), (req, res) => res.send('ok'))"
        ].join('\n')
    })
    assert.deepEqual(agentOs.findUndefinedAuthGuards(fs.readFileSync(path.join(record.dir, 'server.js'), 'utf8')), ['isAdmin', 'isAdminOrStaff', 'isStudent'])
    assert.deepEqual(agentOs.ensureAuthMiddlewareAliases(record), ['isAdmin', 'isAdminOrStaff', 'isStudent'])
    const out = fs.readFileSync(path.join(record.dir, 'server.js'), 'utf8')
    assert.match(out, /const isAdmin = \(req, res, next\)/)
    assert.match(out, /\['admin', 'staff'\]\.includes\(req\.session\.user\.role\)/)
    // Injected before the first route, and idempotent afterwards.
    assert.ok(out.indexOf('const isAdmin') < out.indexOf("app.post('/api/login'"))
    assert.deepEqual(agentOs.ensureAuthMiddlewareAliases(record), [])
})

test('auth guard injection leaves defined guards and unknown names alone', () => {
    const record = tmpProject({
        'server.js': [
            'const isAdmin = (req, res, next) => next()',
            "app.get('/admin', isAdmin, (req, res) => res.send('ok'))",
            "app.get('/x', isWizard, (req, res) => res.send('ok'))",
            "app.get('/y', someHandler, (req, res) => res.send('ok'))"
        ].join('\n')
    })
    assert.deepEqual(agentOs.ensureAuthMiddlewareAliases(record), [])
})
