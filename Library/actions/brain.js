'use strict'

// ── Free-model brain: Gemini → Groq → OpenRouter → Casper ───────────────────
// Wired 2026-12-09 from the free-models deep research
// (research_notes/free-ai-models-in-training-20261209-0638). Bots stay
// stopped; this only changes which provider answers when they run again.
//
// Routing (order + caps set from live latency measurements 2026-12-09:
// Flash-Lite ~5.5s, Groq GPT-OSS-20B ~2.4s, Qwen-27B ~6.8s, Hydrogen
// ~7.4s but 503s under load, GPT-OSS-120B ~3.1s, Nemotron :free ~30s,
// Flint :free ~35s/empty, Casper ~6.4s — slow free models go last and
// every attempt is time-capped so failover is fast):
//   chat   (everyday)      Gemini Flash-Lite → Groq GPT-OSS-20B → Groq Qwen → Casper
//   hard   (reasoning)     Gemini Hydrogen → Groq 120B → OpenRouter Nemotron → Casper
//   coding (agent/build)   OpenRouter Flint → Gemini Hydrogen → Groq 120B → Nemotron → Casper
//
// opts.timeout is a TOTAL budget for the turn, not per provider: each
// attempt gets min(per-provider cap, time left), and ~8s is reserved
// for the Casper fallback so a slow free provider can never eat the
// whole minute the way the first live test did.
//   vision                 Gemini Flash-Lite → Groq Qwen (caller then falls back to Casper Qwen)
//   voice notes            Groq Whisper (caller falls back to Casper Whisper)
//
// Keys come from the environment only (GEMINI_API_KEY, GROQ_API_KEY,
// OPENROUTER_API_KEY). No key yet = that provider is skipped with a clear
// log line, never a crash. Kill switches: BERA_BRAIN_FREE=0 disables the
// whole free layer; BERA_BRAIN_GEMINI/GROQ/OPENROUTER=0 disable one each.
//
// Privacy: free-tier Gemini in Kenya may use prompts to improve Google
// products, and some OpenRouter free hosts may retain prompts. Callers pass
// { sensitive: true } for anything carrying stored private data (people
// memory, user secrets) and those turns go straight to the Casper chain,
// exactly as before this layer existed.
//
// Free-tier caps are small, so usage is counted per provider+model per day
// (in-memory; resets on restart, which only makes us more conservative
// after a crash-loop) and a 429 puts that model on cooldown instead of
// hammering it. Model IDs are env-overridable because free rosters churn.

const xcasper = require('./xcasper')

const env = (name, fallback) => {
    const v = process.env[name]
    return v == null || v === '' ? fallback : v
}

const MODELS = {
    geminiLite: () => env('BERA_MODEL_GEMINI_LITE', 'gemini-3.5-flash-lite'),
    geminiHard: () => env('BERA_MODEL_GEMINI_HARD', 'gemini-4-hydrogen'),
    // Vision on Flash-Lite, not Hydrogen: measured 2026-12-09, Hydrogen
    // vision timed out at 30s (overloaded, ~20 RPD) while Flash-Lite
    // answered the same image in 1.9s.
    geminiVision: () => env('BERA_MODEL_GEMINI_VISION', 'gemini-3.5-flash-lite'),
    groqChat: () => env('BERA_MODEL_GROQ_CHAT', 'qwen/qwen3.8-27b'),
    groqFast: () => env('BERA_MODEL_GROQ_FAST', 'openai/gpt-oss-20b'),
    groqHard: () => env('BERA_MODEL_GROQ_HARD', 'openai/gpt-oss-120b'),
    groqWhisper: () => env('BERA_MODEL_GROQ_WHISPER', 'whisper-large-v3-turbo'),
    openrouterCoding: () => env('BERA_MODEL_OPENROUTER_CODING', 'recursive/flint-v1.1:free'),
    openrouterHard: () => env('BERA_MODEL_OPENROUTER_HARD', 'nvidia/nemotron-3-ultra-550b-a55b:free')
}

// Conservative daily caps, under the researched free limits
// (Flash-Lite ~500 RPD, Hydrogen ~20 RPD, Groq 1,000 RPD/model,
// OpenRouter 50 RPD account-wide, Whisper 2,000 RPD).
const DAILY_CAPS = {
    'gemini:lite': 450,
    'gemini:hard': 18,
    'groq:chat': 900,
    'groq:fast': 900,
    'groq:hard': 900,
    'groq:whisper': 1800,
    'openrouter:coding': 40,
    'openrouter:hard': 40
}

const _usage = new Map() // "provider:slot:YYYY-MM-DD" -> count
const _cooldownUntil = new Map() // "provider:slot" -> epoch ms
let _fetch = (...args) => fetch(...args)
const _warnedNoKey = new Set()

const _dayKey = () => new Date().toISOString().slice(0, 10)

const _slotKey = (provider, slot) => `${provider}:${slot}`

const _capReached = (provider, slot) => {
    const cap = DAILY_CAPS[_slotKey(provider, slot)]
    if (!cap) return false
    return (_usage.get(`${_slotKey(provider, slot)}:${_dayKey()}`) || 0) >= cap
}

const _countUse = (provider, slot) => {
    const key = `${_slotKey(provider, slot)}:${_dayKey()}`
    _usage.set(key, (_usage.get(key) || 0) + 1)
}

const _onCooldown = (provider, slot) => (_cooldownUntil.get(_slotKey(provider, slot)) || 0) > Date.now()

const _coolDown = (provider, slot, retryAfterSec) => {
    const ms = Math.min(Math.max(Number(retryAfterSec) || 60, 5), 3600) * 1000
    _cooldownUntil.set(_slotKey(provider, slot), Date.now() + ms)
}

const providerEnabled = (provider) => {
    if (process.env.BERA_BRAIN_FREE === '0') return false
    if (process.env[`BERA_BRAIN_${provider.toUpperCase()}`] === '0') return false
    return true
}

const apiKey = (provider) => {
    const name = { gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY' }[provider]
    const key = process.env[name]
    if (!key && !_warnedNoKey.has(provider)) {
        _warnedNoKey.add(provider)
        console.log(`[BRAIN] ${name} not set — ${provider} free provider skipped (create the free key and set it in the environment to enable).`)
    }
    return key || null
}

const _timeoutSignal = (ms) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ms)
    return { signal: controller.signal, done: () => clearTimeout(timer) }
}

class ProviderError extends Error {
    constructor(provider, status, message) {
        super(message || `${provider} HTTP ${status}`)
        this.provider = provider
        this.status = status
    }
}

// ── Gemini (generateContent) ─────────────────────────────────────────────────
const _geminiContents = (messages) => {
    const system = messages.filter(m => m.role === 'system').map(m => String(m.content || '')).join('\n\n')
    const contents = messages
        .filter(m => m.role !== 'system')
        .map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: String(m.content || '') }]
        }))
    if (!contents.length) contents.push({ role: 'user', parts: [{ text: '' }] })
    return { system, contents }
}

const geminiChat = async (slot, messages, opts) => {
    const model = slot === 'hard' ? MODELS.geminiHard() : MODELS.geminiLite()
    const { system, contents } = _geminiContents(messages)
    const body = {
        contents,
        generationConfig: { maxOutputTokens: opts.maxTokens || 4096 }
    }
    if (system) body.systemInstruction = { parts: [{ text: system }] }
    const t = _timeoutSignal(opts.timeout || 30000)
    try {
        const res = await _fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey('gemini') },
                body: JSON.stringify(body),
                signal: t.signal
            }
        )
        const data = await res.json().catch(() => null)
        if (!res.ok) throw new ProviderError('gemini', res.status, data?.error?.message)
        const text = (data?.candidates?.[0]?.content?.parts || [])
            .map(p => p.text || '').join('').trim()
        if (!text) throw new ProviderError('gemini', 200, 'empty response')
        return { text, model: `gemini/${model}` }
    } finally { t.done() }
}

const geminiVision = async (buffer, question, mime, opts = {}) => {
    const model = MODELS.geminiVision()
    const body = {
        contents: [{
            role: 'user',
            parts: [
                { inlineData: { mimeType: mime || 'image/jpeg', data: buffer.toString('base64') } },
                { text: String(question || 'Describe this image in detail.') }
            ]
        }],
        generationConfig: { maxOutputTokens: 2048 }
    }
    const t = _timeoutSignal(Math.min(opts.timeout || 45000, 30000))
    try {
        const res = await _fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey('gemini') },
                body: JSON.stringify(body),
                signal: t.signal
            }
        )
        const data = await res.json().catch(() => null)
        if (!res.ok) throw new ProviderError('gemini', res.status, data?.error?.message)
        const text = (data?.candidates?.[0]?.content?.parts || [])
            .map(p => p.text || '').join('').trim()
        if (!text) throw new ProviderError('gemini', 200, 'empty response')
        return { text, model: `gemini/${model}` }
    } finally { t.done() }
}

// ── OpenAI-compatible chat (Groq, OpenRouter) ────────────────────────────────
const openAiChat = async (provider, slot, messages, opts) => {
    const model = provider === 'groq'
        ? { chat: MODELS.groqChat(), fast: MODELS.groqFast(), hard: MODELS.groqHard() }[slot]
        : { coding: MODELS.openrouterCoding(), hard: MODELS.openrouterHard() }[slot]
    const url = provider === 'groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions'
    const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey(provider)}`
    }
    if (provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://github.com/bera-tech-ai/cloud-bera'
        headers['X-Title'] = 'Bera AI'
    }
    const t = _timeoutSignal(opts.timeout || 30000)
    try {
        const res = await _fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model,
                messages: messages.map(m => ({ role: m.role || 'user', content: String(m.content || '') })),
                max_tokens: opts.maxTokens || 4096
            }),
            signal: t.signal
        })
        const data = await res.json().catch(() => null)
        if (!res.ok) {
            const err = new ProviderError(provider, res.status, data?.error?.message)
            err.retryAfter = res.headers?.get?.('retry-after')
            throw err
        }
        const text = String(data?.choices?.[0]?.message?.content || '').trim()
        if (!text) throw new ProviderError(provider, 200, 'empty response')
        return { text, model: `${provider}/${model}` }
    } finally { t.done() }
}

const groqVision = async (buffer, question, mime, opts = {}) => {
    const model = MODELS.groqChat()
    const t = _timeoutSignal(Math.min(opts.timeout || 45000, 25000))
    try {
        const res = await _fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey('groq')}` },
            body: JSON.stringify({
                model,
                max_tokens: 2048,
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'text', text: String(question || 'Describe this image in detail.') },
                        { type: 'image_url', image_url: { url: `data:${mime || 'image/jpeg'};base64,${buffer.toString('base64')}` } }
                    ]
                }]
            }),
            signal: t.signal
        })
        const data = await res.json().catch(() => null)
        if (!res.ok) throw new ProviderError('groq', res.status, data?.error?.message)
        const text = String(data?.choices?.[0]?.message?.content || '').trim()
        if (!text) throw new ProviderError('groq', 200, 'empty response')
        return { text, model: `groq/${model}` }
    } finally { t.done() }
}

// ── Routing ──────────────────────────────────────────────────────────────────
const ROUTES = {
    chat: [['gemini', 'lite'], ['groq', 'fast'], ['groq', 'chat']],
    hard: [['gemini', 'hard'], ['groq', 'hard'], ['openrouter', 'hard']],
    coding: [['openrouter', 'coding'], ['gemini', 'hard'], ['groq', 'hard'], ['openrouter', 'hard']]
}

// Per-attempt caps (ms). A provider that has not answered by its cap is
// abandoned for the next one instead of holding the reply hostage.
const ATTEMPT_CAPS = {
    'gemini:lite': 12000,
    'gemini:hard': 20000,
    'groq:fast': 8000,
    'groq:chat': 10000,
    'groq:hard': 12000,
    'groq:whisper': 30000,
    'openrouter:hard': 15000,
    'openrouter:coding': 20000
}
const attemptCap = (provider, slot) => ATTEMPT_CAPS[_slotKey(provider, slot)] || 15000

const _tryFree = async (provider, slot, run, kind = 'chat') => {
    const skip = (reason) => {
        console.log(`[BRAIN] kind=${kind} ${provider}/${slot} skipped (${reason})`)
        return { skipped: reason }
    }
    if (!providerEnabled(provider)) return skip('disabled')
    if (!apiKey(provider)) return skip('no-key')
    if (_capReached(provider, slot)) return skip('daily-cap')
    if (_onCooldown(provider, slot)) return skip('cooldown')
    _countUse(provider, slot)
    const t0 = Date.now()
    try {
        const result = await run()
        const latencyMs = Date.now() - t0
        console.log(`[BRAIN] kind=${kind} ${result.model || `${provider}/${slot}`} ok ${latencyMs}ms`)
        return { ok: true, ...result, provider, latencyMs }
    } catch (e) {
        const latencyMs = Date.now() - t0
        const reason = e.name === 'AbortError' || e.name === 'TimeoutError' ? 'timeout' : (e.status || e.name || 'error')
        console.log(`[BRAIN] kind=${kind} ${provider}/${slot} failed (${reason}) after ${latencyMs}ms — failing over`)
        if (e.status === 429) _coolDown(provider, slot, e.retryAfter)
        // 503 = provider overloaded (seen live on Hydrogen): brief
        // cooldown so the next turn goes straight to a working model.
        if (e.status === 503) _coolDown(provider, slot, 60)
        return { failed: `${provider}/${slot}: ${reason}`, latencyMs }
    }
}

// Same return shape as xcasper.chat: { success, text, model, provider }.
const chat = async (messages, opts = {}) => {
    const list = (Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages || '') }])
        .map(m => ({ role: m.role || 'user', content: String(m.content || '') }))
    const errors = []

    const kind = ROUTES[opts.kind] ? opts.kind : 'chat'
    const budget = Math.max(5000, opts.timeout || 30000)
    const deadline = Date.now() + budget
    // Reserve time for the Casper fallback; free attempts share the rest.
    const freeDeadline = Date.now() + Math.max(budget - 8000, Math.floor(budget * 0.6))

    if (!opts.sensitive) {
        for (const [index, [provider, slot]] of ROUTES[kind].entries()) {
            const remaining = freeDeadline - Date.now()
            if (remaining < 1500) {
                console.log(`[BRAIN] kind=${kind} free budget exhausted — falling back to Casper`)
                break
            }
            // One hanging provider must not eat the whole free budget:
            // while fallbacks remain, an attempt gets at most ~65% of
            // what is left (and never more than its absolute cap).
            const providersLeft = ROUTES[kind].length - index
            const share = providersLeft > 1 ? Math.floor(remaining * 0.65) : remaining
            const attemptOpts = {
                ...opts,
                timeout: Math.max(1500, Math.min(attemptCap(provider, slot), share)),
                maxTokens: opts.maxTokens || (kind === 'chat' ? 2048 : 4096)
            }
            const run = provider === 'gemini'
                ? () => geminiChat(slot, list, attemptOpts)
                : () => openAiChat(provider, slot, list, attemptOpts)
            const r = await _tryFree(provider, slot, run, kind)
            if (r.ok) return { success: true, text: r.text, model: r.model, provider, latencyMs: r.latencyMs }
            if (r.failed) errors.push(r.failed)
        }
    }

    const casperTimeout = Math.max(3000, deadline - Date.now())
    const casperT0 = Date.now()
    const fallback = await xcasper.chat(list, { ...opts, timeout: casperTimeout })
    console.log(`[BRAIN] kind=${kind} casper/${fallback.provider || 'chain'} ${fallback.success ? 'ok' : 'failed'} ${Date.now() - casperT0}ms`)
    if (fallback.success) return fallback
    return {
        success: false,
        error: errors.length
            ? `AI unavailable (free providers: ${errors.join('; ')}; ${fallback.error})`
            : fallback.error
    }
}

// Vision: Gemini Flash-Lite native → Groq Qwen, each with a hard attempt
// cap so a hanging provider cannot hold the reply hostage (Hydrogen vision
// burned 30s on 2026-12-09 before Groq answered in 1.1s). Returns failure
// so the caller (vision.js) can fall back to Casper Qwen exactly as before.
const vision = async (buffer, question, mime = 'image/jpeg', opts = {}) => {
    const attempts = [
        ['gemini', 'lite', () => geminiVision(buffer, question, mime, { ...opts, timeout: Math.min(opts.timeout || 12000, 12000) })],
        ['groq', 'chat', () => groqVision(buffer, question, mime, { ...opts, timeout: Math.min(opts.timeout || 15000, 15000) })]
    ]
    const errors = []
    for (const [provider, slot, run] of attempts) {
        const r = await _tryFree(provider, slot, run, 'vision')
        if (r.ok) return { success: true, result: r.text, provider: r.model, latencyMs: r.latencyMs }
        if (r.failed) errors.push(r.failed)
    }
    return { success: false, error: errors.join('; ') || 'free vision providers unavailable' }
}

// Voice notes: Groq Whisper. Failure shape matches beraai.transcribeAudio so
// the caller can fall back to Casper Whisper.
const transcribe = async (buffer, options = {}) => {
    const run = async () => {
        const mime = /^audio\/[\w.+-]+$/.test(String(options.mime || '')) ? options.mime : 'audio/ogg'
        const ext = mime.includes('mpeg') || mime.includes('mp3') ? 'mp3'
            : mime.includes('wav') ? 'wav'
            : mime.includes('m4a') || mime.includes('mp4') ? 'm4a' : 'ogg'
        const form = new FormData()
        form.append('file', new Blob([buffer], { type: mime }), `voice.${ext}`)
        form.append('model', MODELS.groqWhisper())
        form.append('response_format', 'json')
        if (options.language) form.append('language', String(options.language))
        const t = _timeoutSignal(Math.min(options.timeout || 60000, attemptCap('groq', 'whisper')))
        try {
            const res = await _fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey('groq')}` },
                body: form,
                signal: t.signal
            })
            const data = await res.json().catch(() => null)
            if (!res.ok) {
                const err = new ProviderError('groq', res.status, data?.error?.message)
                err.retryAfter = res.headers?.get?.('retry-after')
                throw err
            }
            const text = String(data?.text || '').trim()
            if (!text) throw new ProviderError('groq', 200, 'empty transcript')
            return { text, model: `groq/${MODELS.groqWhisper()}` }
        } finally { t.done() }
    }
    const r = await _tryFree('groq', 'whisper', run, 'voice')
    return r.ok
        ? { success: true, text: r.text, provider: r.model }
        : { success: false, error: r.failed || `groq whisper skipped (${r.skipped})` }
}

const brainStatus = () => ({
    freeLayerEnabled: process.env.BERA_BRAIN_FREE !== '0',
    providers: ['gemini', 'groq', 'openrouter'].map(p => ({
        provider: p,
        enabled: providerEnabled(p),
        keySet: Boolean(process.env[{ gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY' }[p]])
    })),
    usageToday: Object.fromEntries([..._usage.entries()].filter(([k]) => k.endsWith(_dayKey())))
})

module.exports = {
    chat,
    vision,
    transcribe,
    brainStatus,
    providerEnabled,
    ROUTES,
    ATTEMPT_CAPS,
    // Test hooks (mocked providers; no live calls in tests).
    _setFetchForTests: (fn) => { _fetch = fn },
    _resetForTests: () => { _usage.clear(); _cooldownUntil.clear(); _warnedNoKey.clear() }
}
