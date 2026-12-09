'use strict'
// Vision routing (2026-12-09 live failure): Bera sent a photo then
// "Agent whats this" — bot answered about an earlier riddle, never saw the
// image. Quoted "Agent what do you see" dumped OCR text plus a stale
// "vision provider is down (its own login fails, checked today)" message.
// Image turns must reach true vision (Gemini → Groq → Casper Qwen) with the
// actual bytes: quoted image, caption image, or the chat's recent image.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const downloads = []
const baileysPath = require.resolve('@whiskeysockets/baileys', { paths: [path.join(__dirname, '..', 'Library', 'actions')] })
require.cache[baileysPath] = {
    id: baileysPath, filename: baileysPath, loaded: true,
    exports: {
        downloadMediaMessage: async (target) => {
            downloads.push(target)
            return Buffer.from('fake-jpeg-bytes')
        }
    }
}

const visionCalls = []
let visionResult = { success: true, result: 'A woman with blonde hair wearing a dark blazer.', provider: 'gemini/gemini-4-hydrogen' }
const recent = new Map()
const visionPath = require.resolve('../Library/actions/vision')
require.cache[visionPath] = {
    id: visionPath, filename: visionPath, loaded: true,
    exports: {
        analyzeImageFromBuffer: async (buf, question, mime) => {
            visionCalls.push({ buf, question, mime })
            return visionResult
        },
        rememberRecentImage: (chat, entry) => recent.set(chat, entry),
        getRecentImage: (chat) => recent.get(chat) || null
    }
}

const tesseractPath = require.resolve('tesseract.js', { paths: [path.join(__dirname, '..', 'Library', 'actions')] })
require.cache[tesseractPath] = {
    id: tesseractPath, filename: tesseractPath, loaded: true,
    exports: { recognize: async () => ({ data: { text: '' } }) }
}

const { _preDispatch } = require('../Library/actions/beraai')
const { parseImageQuestion } = require('../Library/actions/command-intent')

const chat = '254787527753@s.whatsapp.net'
const reset = () => {
    downloads.length = 0
    visionCalls.length = 0
    recent.clear()
    visionResult = { success: true, result: 'A woman with blonde hair wearing a dark blazer.', provider: 'gemini/gemini-4-hydrogen' }
}

test('bare image questions parse: whats this / what is that / unaona nini', () => {
    assert.deepEqual(parseImageQuestion('Agent whats this'), { question: 'whats this' })
    assert.deepEqual(parseImageQuestion('what is that?'), { question: 'what is that?' })
    assert.deepEqual(parseImageQuestion('Agent, what do you see?'), { question: 'what do you see?' })
    assert.deepEqual(parseImageQuestion('unaona nini'), { question: 'unaona nini' })
    assert.equal(parseImageQuestion('what is the weather'), null)
    assert.equal(parseImageQuestion('whats up'), null)
})

test('quoted image question routes bytes to vision, not OCR', async () => {
    reset()
    const m = {
        chat, sender: chat, isGroup: false,
        message: { extendedTextMessage: { text: 'Agent what do you see' } },
        quoted: {
            mimetype: 'image/jpeg',
            key: { remoteJid: chat, id: 'IMG1' },
            message: { imageMessage: { mimetype: 'image/jpeg' } }
        }
    }
    const r = await _preDispatch('what do you see', m, null)
    assert.equal(r.success, true)
    assert.match(r.reply, /woman with blonde hair/)
    assert.equal(visionCalls.length, 1)
    assert.equal(downloads[0].key.id, 'IMG1')
    assert.doesNotMatch(r.reply, /vision provider is down|login fails/)
})

test('caption image question routes bytes to vision', async () => {
    reset()
    const m = {
        chat, sender: chat, isGroup: false,
        key: { remoteJid: chat, id: 'IMG2' },
        message: { imageMessage: { mimetype: 'image/jpeg', caption: 'Agent, what do you see?' } },
        quoted: null
    }
    const r = await _preDispatch('what do you see?', m, null)
    assert.equal(r.success, true)
    assert.match(r.reply, /woman with blonde hair/)
    assert.equal(downloads[0].key.id, 'IMG2')
})

test('"whats this" after an unquoted photo uses the recent image', async () => {
    reset()
    recent.set(chat, {
        key: { remoteJid: chat, id: 'IMG3' },
        message: { imageMessage: { mimetype: 'image/jpeg' } },
        mimetype: 'image/jpeg'
    })
    const m = { chat, sender: chat, isGroup: false, message: { conversation: 'Agent whats this' }, quoted: null }
    const r = await _preDispatch('whats this', m, null)
    assert.equal(r.success, true)
    assert.match(r.reply, /woman with blonde hair/)
    assert.equal(downloads[0].key.id, 'IMG3')
})

test('no image anywhere: image question does not hijack the turn', async () => {
    reset()
    const m = { chat, sender: chat, isGroup: false, message: { conversation: 'whats this' }, quoted: null }
    const r = await _preDispatch('whats this', m, null)
    assert.equal(visionCalls.length, 0)
    assert.ok(!r || !/woman with blonde hair/.test(r.reply || ''))
})

test('all vision providers failing: honest message, no stale login story', async () => {
    reset()
    visionResult = { success: false, error: 'all providers failed' }
    const m = {
        chat, sender: chat, isGroup: false,
        key: { remoteJid: chat, id: 'IMG4' },
        message: { imageMessage: { mimetype: 'image/jpeg', caption: 'Agent, what do you see?' } },
        quoted: null
    }
    const r = await _preDispatch('what do you see?', m, null)
    assert.doesNotMatch(r.reply, /vision provider is down|login fails|checked today|can't truly see/)
    assert.match(r.reply, /vision provider/i)
})

test('stale vision-down message is gone from the codebase', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'Library', 'actions', 'beraai.js'), 'utf8')
    assert.doesNotMatch(src, /vision provider is down/)
    assert.doesNotMatch(src, /its own login fails/)
})
