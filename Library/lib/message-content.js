'use strict'

// ── WhatsApp message wrapper unwrapping ─────────────────────────────────────
// The owner's own phone messages — self-chat ("Message yourself") above
// all — do not always arrive as a bare conversation/extendedTextMessage.
// WhatsApp wraps them, most often in deviceSentMessage
// ({ destinationJid, message: { conversation: '.ping' } }), and also in
// ephemeralMessage / viewOnceMessage(V2) / documentWithCaptionMessage /
// editedMessage. Code that only reads message.conversation sees text=""
// for every such message, so the Handler's fromMe guard dropped the
// owner's self-chat commands as trigger-less chatter (deployment 21,
// 2026-12-14: repeated "[INBOUND] fromMe=true jid=lid text=\"\"" →
// "[HANDLER] dropped reason=fromMe-guard", ping never answered).
//
// unwrapMessageContent walks the wrappers (bounded, cycle-safe) and
// returns the innermost content object; extractMessageText pulls the
// user-visible text/caption out of it.

const WRAPPER_KEYS = [
    'deviceSentMessage',
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage',
]

const unwrapMessageContent = (message) => {
    let current = message || null
    for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
        const key = WRAPPER_KEYS.find((k) => current[k] && typeof current[k] === 'object' && current[k].message)
        if (!key) break
        current = current[key].message
    }
    return current || {}
}

// First meaningful content type of an (unwrapped) message object.
const messageContentType = (message) => {
    const content = unwrapMessageContent(message)
    return Object.keys(content).find((k) => k !== 'messageContextInfo') || ''
}

const extractMessageText = (message) => {
    const content = unwrapMessageContent(message)
    return String(
        content.conversation
        || content.extendedTextMessage?.text
        || content.imageMessage?.caption
        || content.videoMessage?.caption
        || content.documentMessage?.caption
        || ''
    )
}

module.exports = { unwrapMessageContent, messageContentType, extractMessageText, WRAPPER_KEYS }
