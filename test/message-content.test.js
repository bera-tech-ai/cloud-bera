'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const { unwrapMessageContent, messageContentType, extractMessageText } = require('../Library/lib/message-content')
const { shouldProcessUpsertMessage } = require('../Library/lib/upsert-filter')

test('deviceSentMessage self-chat command unwraps to text', () => {
    const message = { deviceSentMessage: { destinationJid: '254700000000@s.whatsapp.net', message: { conversation: '.ping' } } }
    assert.strictEqual(extractMessageText(message), '.ping')
    assert.strictEqual(messageContentType(message), 'conversation')
})

test('nested ephemeral + deviceSent wrappers unwrap', () => {
    const message = { ephemeralMessage: { message: { deviceSentMessage: { message: { extendedTextMessage: { text: 'bera hi' } } } } } }
    assert.strictEqual(extractMessageText(message), 'bera hi')
})

test('protocolMessage has no text and reports its type', () => {
    const message = { protocolMessage: { type: 5 } }
    assert.strictEqual(extractMessageText(message), '')
    assert.strictEqual(messageContentType(message), 'protocolMessage')
})

test('append fromMe wrapped trigger within 30m window is processed', () => {
    const msg = {
        key: { fromMe: true, remoteJid: '123@lid' },
        messageTimestamp: Math.floor(Date.now() / 1000) - 600,
        message: { deviceSentMessage: { message: { conversation: '.ping' } } },
    }
    assert.strictEqual(shouldProcessUpsertMessage('append', msg), true)
})
