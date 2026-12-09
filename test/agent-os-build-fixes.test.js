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
