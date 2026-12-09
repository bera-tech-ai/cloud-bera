'use strict'
// Free-model brain routing/failover tests. All providers mocked — no live
// calls, no keys, no WhatsApp connection (bots stay stopped).

const test = require('node:test')
const assert = require('node:assert')

const xcasper = require('../Library/actions/xcasper')
let casperCalls = []
xcasper.chat = async (messages) => {
    casperCalls.push(messages)
    return { success: true, text: 'casper reply', model: 'xcasper/deepseek', provider: 'deepseek' }
}

const brain = require('../Library/actions/brain')

const KEYS = ['GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY',
    'BERA_BRAIN_FREE', 'BERA_BRAIN_GEMINI', 'BERA_BRAIN_GROQ', 'BERA_BRAIN_OPENROUTER']

const reset = (env = {}) => {
    for (const k of KEYS) delete process.env[k]
    Object.assign(process.env, env)
    brain._resetForTests()
    casperCalls = []
}

const jsonRes = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => headers[n.toLowerCase()] || null },
    json: async () => body
})

const geminiOk = (text) => jsonRes(200, { candidates: [{ content: { parts: [{ text }] } }] })
const openAiOk = (text) => jsonRes(200, { choices: [{ message: { content: text } }] })

test('no keys: skips free providers, Casper chain answers as before', async () => {
    reset()
    let fetched = 0
    brain._setFetchForTests(async () => { fetched++; throw new Error('should not fetch') })
    const r = await brain.chat([{ role: 'user', content: 'niaje' }])
    assert.equal(r.success, true)
    assert.equal(r.provider, 'deepseek')
    assert.equal(fetched, 0)
    assert.equal(casperCalls.length, 1)
})

test('everyday chat routes to Gemini Flash-Lite first', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' })
    const urls = []
    brain._setFetchForTests(async (url) => { urls.push(String(url)); return geminiOk('poa sana') })
    const r = await brain.chat([{ role: 'system', content: 'be brief' }, { role: 'user', content: 'niaje' }])
    assert.equal(r.text, 'poa sana')
    assert.match(r.model, /gemini-3\.5-flash-lite/)
    assert.equal(urls.length, 1)
    assert.equal(casperCalls.length, 0)
})

test('Gemini 429 fails over to Groq, then cooldown skips Gemini', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' })
    const hosts = []
    brain._setFetchForTests(async (url) => {
        hosts.push(new URL(url).host)
        return String(url).includes('googleapis')
            ? jsonRes(429, { error: { message: 'quota' } })
            : openAiOk('groq reply')
    })
    const r1 = await brain.chat([{ role: 'user', content: 'hi' }])
    assert.equal(r1.provider, 'groq')
    const r2 = await brain.chat([{ role: 'user', content: 'hi again' }])
    assert.equal(r2.provider, 'groq')
    assert.equal(hosts.filter(h => h.includes('googleapis')).length, 1, 'cooldown prevents hammering')
})

test('coding turns route to OpenRouter Flint first', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test', OPENROUTER_API_KEY: 'test' })
    let body = null
    brain._setFetchForTests(async (url, opts) => { body = JSON.parse(opts.body); return openAiOk('code') })
    const r = await brain.chat([{ role: 'user', content: 'build a site' }], { kind: 'coding' })
    assert.equal(r.provider, 'openrouter')
    assert.equal(body.model, 'recursive/flint-v1.1:free')
})

test('sensitive turns never touch free providers', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test', OPENROUTER_API_KEY: 'test' })
    let fetched = 0
    brain._setFetchForTests(async () => { fetched++; return geminiOk('leak') })
    const r = await brain.chat(
        [{ role: 'system', content: 'Stored memory: secret fact' }, { role: 'user', content: 'hi' }],
        { sensitive: true }
    )
    assert.equal(r.provider, 'deepseek')
    assert.equal(fetched, 0)
})

test('kill switch BERA_BRAIN_GEMINI=0 disables only Gemini', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test', BERA_BRAIN_GEMINI: '0' })
    brain._setFetchForTests(async (url) => {
        assert.ok(!String(url).includes('googleapis'))
        return openAiOk('groq only')
    })
    const r = await brain.chat([{ role: 'user', content: 'hi' }])
    assert.equal(r.provider, 'groq')
})

test('all free providers failing falls back honestly to Casper', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' })
    brain._setFetchForTests(async () => jsonRes(500, { error: { message: 'boom' } }))
    const r = await brain.chat([{ role: 'user', content: 'hi' }])
    assert.equal(r.success, true)
    assert.equal(r.provider, 'deepseek')
})

test('vision: Gemini native first, Groq on failure', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' })
    brain._setFetchForTests(async (url) => String(url).includes('googleapis')
        ? jsonRes(500, { error: { message: 'boom' } })
        : openAiOk('a red car'))
    const r = await brain.vision(Buffer.from('img'), 'what is this?', 'image/jpeg')
    assert.equal(r.success, true)
    assert.equal(r.result, 'a red car')
})

test('transcribe: Groq Whisper, honest failure without key', async () => {
    reset({ GROQ_API_KEY: 'test' })
    brain._setFetchForTests(async (url, opts) => {
        assert.match(String(url), /audio\/transcriptions/)
        assert.equal(opts.body.get('model'), 'whisper-large-v3-turbo')
        return jsonRes(200, { text: 'habari yako' })
    })
    const r = await brain.transcribe(Buffer.from('audio'), { mime: 'audio/ogg' })
    assert.equal(r.success, true)
    assert.equal(r.text, 'habari yako')

    reset()
    const r2 = await brain.transcribe(Buffer.from('audio'), { mime: 'audio/ogg' })
    assert.equal(r2.success, false)
    assert.match(r2.error, /no-key/)
})

test('route order reflects measured latency: slow free models last', () => {
    assert.deepEqual(brain.ROUTES.chat, [['gemini', 'lite'], ['groq', 'fast'], ['groq', 'chat']])
    assert.deepEqual(brain.ROUTES.hard, [['gemini', 'hard'], ['groq', 'hard'], ['openrouter', 'hard']])
    assert.ok(brain.ATTEMPT_CAPS['openrouter:hard'] <= 15000)
    assert.ok(brain.ATTEMPT_CAPS['gemini:lite'] <= 12000)
})

test('a hanging provider is capped and fails over within budget', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' })
    const hosts = []
    brain._setFetchForTests((url, opts) => {
        hosts.push(new URL(url).host)
        if (String(url).includes('googleapis')) {
            // Hang until the attempt timeout aborts us.
            return new Promise((_, reject) => {
                opts.signal.addEventListener('abort', () => {
                    const e = new Error('aborted'); e.name = 'AbortError'; reject(e)
                })
            })
        }
        return Promise.resolve(openAiOk('groq fast reply'))
    })
    const t0 = Date.now()
    // 10s total budget: free attempts share budget-8s reserve (min 60%),
    // so Gemini must be abandoned well before the old 30-60s behaviour.
    const r = await brain.chat([{ role: 'user', content: 'hi' }], { timeout: 10000 })
    const elapsed = Date.now() - t0
    assert.equal(r.provider, 'groq')
    assert.ok(elapsed < 9000, `failover took ${elapsed}ms`)
    assert.equal(hosts.filter(h => h.includes('googleapis')).length, 1)
})

test('Gemini 503 (overloaded) cools down and next turn skips it', async () => {
    reset({ GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' })
    const hosts = []
    brain._setFetchForTests(async (url) => {
        hosts.push(new URL(url).host)
        return String(url).includes('googleapis')
            ? jsonRes(503, { error: { message: 'high demand' } })
            : openAiOk('groq reply')
    })
    const r1 = await brain.chat([{ role: 'user', content: 'hi' }], { kind: 'hard' })
    assert.equal(r1.provider, 'groq')
    const r2 = await brain.chat([{ role: 'user', content: 'hi again' }], { kind: 'hard' })
    assert.equal(r2.provider, 'groq')
    assert.equal(hosts.filter(h => h.includes('googleapis')).length, 1, '503 cooldown prevents retrying overloaded model')
})
