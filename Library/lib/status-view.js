'use strict'

// Auto status view/like. Statuses arrive on status@broadcast, often in
// 'append' upsert batches (backlog on reconnect) — Connection/start.js
// must hand them here BEFORE the upsert filter, which drops non-fromMe
// appends and silently ate most statuses. Failures are logged, never
// swallowed: a silent catch made "not viewing" undiagnosable.
// Note: if the account's read-receipt privacy is off, Baileys sends
// 'read-self' and posters won't see the view — that's a WhatsApp
// privacy setting, not something code can override.

const { getToggle } = require('./bot-settings')

const seen = new Set()
const SEEN_MAX = 2000

const isStatusMessage = (msg) => msg?.key?.remoteJid === 'status@broadcast' && !!msg?.key?.id

// Returns true when the message was a status (handled or deliberately
// skipped) so the caller stops processing it as a chat message.
const handleStatusMessage = async (conn, msg, data, log = console.log) => {
    if (!isStatusMessage(msg)) return false
    const key = msg.key
    if (key.fromMe) return true // own status, nothing to view
    const dedupeId = `${key.participant || ''}:${key.id}`
    if (seen.has(dedupeId)) return true
    seen.add(dedupeId)
    if (seen.size > SEEN_MAX) seen.clear()

    const author = String(key.participant || '').split('@')[0].slice(-6)
    if (getToggle(data || {}, 'autoStatusView')) {
        try {
            await conn.readMessages([key])
            log(`[STATUS] viewed status from …${author}`)
        } catch (e) {
            log(`[STATUS] view FAILED for …${author}: ${e?.message || e}`)
        }
    }
    if (getToggle(data || {}, 'autoStatusLike')) {
        const settings = (data && data.settings) || {}
        const emojis = settings.statusLikeEmojis
        const emoji = Array.isArray(emojis) && emojis.length
            ? emojis[Math.floor(Math.random() * emojis.length)]
            : (settings.statusLikeEmoji || '❤️')
        try {
            await conn.sendMessage('status@broadcast',
                { react: { text: emoji, key } },
                { statusJidList: [key.participant, conn.user?.id].filter(Boolean) })
            log(`[STATUS] liked status from …${author}`)
        } catch (e) {
            log(`[STATUS] like FAILED for …${author}: ${e?.message || e}`)
        }
    }
    return true
}

module.exports = { isStatusMessage, handleStatusMessage, _seen: seen }
