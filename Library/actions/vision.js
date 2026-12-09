'use strict'

// ── Image vision / analysis (spec §16) ───────────────────────────────────────
// TRUE VISION is provided by Casper's Qwen endpoint, verified live from this
// environment on 2026-11-26 and re-verified 2026-11-27:
//   POST https://apiz.xcasper.space/api/ai/qwen
//   body { imageBase64: 'data:image/jpeg;base64,...', query: '<question>' }
//   → { success: true, data: { model: 'qwen/qwen3.8-27b', reply: '...' } }
// No API key, no cost. (The endpoint's own error hints "?query=" — the field
// belongs in the JSON body; the URL-param form is rejected, both verified.)
//
// The older /api/ai/vision endpoint stays dead (its own auth returns
// HTTP 500, verified 2026-11-24) and is only attempted when
// BERA_VISION_FORCE_ENABLE=1, as before.
//
// Behaviour:
// - Qwen is the default path. BERA_VISION_QWEN=0 disables it (kill switch),
//   restoring the previous unavailable behaviour.
// - If Qwen fails, callers get an honest error that names the failure and
//   points at the working alternative: OCR (.ocr) for reading text.
// - Nothing here ever invents a description.

const VISION_CHECKED_AT = '2026-11-27'
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const VISION_UNAVAILABLE_MESSAGE =
    'Image analysis is unavailable right now: every vision provider (Gemini, Groq, Casper Qwen) failed or could not be reached, so this may be temporary. ' +
    'Alternative: use .ocr to read text from the image.'

const qwenEnabled = () => process.env.BERA_VISION_QWEN !== '0'

// ── Most-recent image per chat ───────────────────────────────────────────────
// "Agent whats this" sent right after an unquoted photo carries no image of
// its own. Remember each chat's latest image message (key + raw message, so
// bytes can be downloaded on demand) for a short window; the image-question
// dispatch falls back to it when nothing is quoted or attached.
const RECENT_IMAGE_TTL_MS = 10 * 60 * 1000
const recentImages = new Map()

const rememberRecentImage = (chat, entry) => {
    if (!chat || !entry?.key || !entry?.message) return
    recentImages.set(chat, { ...entry, at: Date.now() })
    if (recentImages.size > 200) recentImages.delete(recentImages.keys().next().value)
}

const getRecentImage = (chat, maxAgeMs = RECENT_IMAGE_TTL_MS) => {
    const hit = recentImages.get(chat)
    if (!hit) return null
    if (Date.now() - hit.at > maxAgeMs) { recentImages.delete(chat); return null }
    return hit
}

const _resetRecentImages = () => recentImages.clear()

// Free-model vision (Gemini native → Groq Qwen) runs first when keys exist;
// Casper Qwen remains the fallback. BERA_VISION_QWEN=0 still disables the
// Casper Qwen leg exactly as before.
const freeVision = async (buffer, question, mime) => {
    try {
        const brain = require('./brain')
        const r = await brain.vision(buffer, question, mime)
        if (r.success) return r
        if (r.error) console.error('[VISION] Free providers failed:', r.error)
    } catch (e) {
        console.error('[VISION] Free providers failed:', e.message)
    }
    return null
}

const visionStatus = () => ({
    available: qwenEnabled(),
    checkedAt: VISION_CHECKED_AT,
    provider: 'gemini/groq free vision, fallback xcasper qwen (/api/ai/qwen, qwen/qwen3.8-27b)',
    message: qwenEnabled() ? 'Vision is available via Casper Qwen.' : VISION_UNAVAILABLE_MESSAGE
})

const qwenVision = async (buffer, question, mime = 'image/jpeg') => {
    const xcasper = require('./xcasper')
    const data = await xcasper.requestPost('/api/ai/qwen', {
        imageBase64: `data:${mime};base64,${buffer.toString('base64')}`,
        query: question
    }, 60000)
    if (data?.success === false) {
        return { success: false, error: `Qwen vision error: ${data?.error || 'unknown provider error'}` }
    }
    const reply = data?.data?.reply || data?.reply || xcasper.textFrom?.(data)
    return reply
        ? { success: true, result: String(reply).trim(), provider: 'qwen' }
        : { success: false, error: 'Qwen vision returned no text' }
}

const legacyVision = async (dataUriOrUrl, question) => {
    const xcasper = require('./xcasper')
    const result = await xcasper.vision(dataUriOrUrl, question)
    return result.success ? { success: true, result: result.text, provider: 'legacy-vision' } : { success: false, error: result.error }
}

const analyzeImageFromBuffer = async (buffer, question = 'Describe this image in detail.', mime = 'image/jpeg') => {
    if (!buffer || !Buffer.isBuffer(buffer)) return { success: false, error: 'No image supplied.' }
    if (buffer.length > MAX_IMAGE_BYTES) return { success: false, error: 'Image is too large to analyse (over 8 MB).' }
    const safeMime = /^image\/[\w.+-]+$/.test(String(mime || '')) ? mime : 'image/jpeg'

    const free = await freeVision(buffer, question, safeMime)
    if (free) return free

    if (qwenEnabled()) {
        const t0 = Date.now()
        try {
            const result = await qwenVision(buffer, question, safeMime)
            console.log(`[BRAIN] kind=vision casper/qwen ${result.success ? 'ok' : 'failed'} ${Date.now() - t0}ms`)
            if (result.success) return result
            console.error('[VISION] Qwen failed:', result.error)
        } catch (e) {
            console.log(`[BRAIN] kind=vision casper/qwen failed (${e.response?.status || e.name || 'error'}) after ${Date.now() - t0}ms`)
            console.error('[VISION] Qwen failed:', e.response?.status || e.message)
        }
    }

    if (process.env.BERA_VISION_FORCE_ENABLE === '1') {
        const legacy = await legacyVision(`data:image/jpeg;base64,${buffer.toString('base64')}`, question)
        if (legacy.success) return legacy
    }

    return { success: false, error: VISION_UNAVAILABLE_MESSAGE }
}

const analyzeImageFromUrl = async (imageUrl, question = 'Describe this image in detail.') => {
    if (!imageUrl) return { success: false, error: 'No image URL supplied.' }
    // Kill switch on and no legacy force-enable: don't download what we
    // would not analyse anyway.
    if (!qwenEnabled() && process.env.BERA_VISION_FORCE_ENABLE !== '1'
        && !process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY) {
        return { success: false, error: VISION_UNAVAILABLE_MESSAGE }
    }
    // Qwen takes base64, not URLs (the URL-based endpoint is the dead one),
    // so download the image ourselves and run the same Qwen call.
    try {
        const axios = require('axios')
        const res = await axios.get(imageUrl, {
            responseType: 'arraybuffer',
            timeout: 20000,
            maxContentLength: MAX_IMAGE_BYTES,
            headers: { 'User-Agent': 'BeraAI/Vision/1.0' }
        })
        const buffer = Buffer.from(res.data)
        const mime = String(res.headers?.['content-type'] || 'image/jpeg').split(';')[0].trim()
        const free = await freeVision(buffer, question, mime.startsWith('image/') ? mime : 'image/jpeg')
        if (free) return free
        if (qwenEnabled()) {
            const result = await qwenVision(buffer, question, mime.startsWith('image/') ? mime : 'image/jpeg')
            if (result.success) return result
            console.error('[VISION] Qwen failed (url):', result.error)
        }
        return { success: false, error: VISION_UNAVAILABLE_MESSAGE }
    } catch (e) {
        if (process.env.BERA_VISION_FORCE_ENABLE === '1') {
            const legacy = await legacyVision(imageUrl, question)
            if (legacy.success) return legacy
        }
        return { success: false, error: `Could not fetch that image to analyse it (${e.message}). ` + VISION_UNAVAILABLE_MESSAGE }
    }
}

module.exports = { analyzeImageFromBuffer, analyzeImageFromUrl, visionStatus, VISION_UNAVAILABLE_MESSAGE, VISION_CHECKED_AT, rememberRecentImage, getRecentImage, _resetRecentImages }
