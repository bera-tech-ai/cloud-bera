'use strict'

// ── messages.upsert batch filter ────────────────────────────────────────────
// Baileys delivers the account owner's OWN phone messages — self-chat
// ("Message yourself") above all, including voice notes — to this
// linked-device bot with upsert type 'append', NOT 'notify'.
// Connection/start.js historically processed only 'notify', so the owner's
// self-chat voice notes were dropped before the Handler ever saw them
// (never transcribed, zero [VOICE LISTEN] activity) and self-chat messages
// typed on the phone were dropped too.
//
// 'append' batches also carry history sync: on (re)connect WhatsApp replays
// old messages in 'append' batches, and processing those would resurrect
// ancient commands and conversations. So an 'append' message is processed
// only when BOTH:
//   - it is the owner's own message (key.fromMe === true), and
//   - it is fresh — messageTimestamp (seconds) within APPEND_FRESH_MS of
//     now. A missing or non-numeric timestamp counts as NOT fresh: the
//     filter fails closed, never open.
// Everything else in an 'append' batch stays dropped, and 'notify' batches
// are processed whole, exactly as before.
//
// Downstream loop safety is unchanged: the Handler's fromMe trigger guard
// only lets owner messages with a prefix / 'bera' / 'agent' trigger act,
// and the bot-sent voice registry in Library/actions/voice-listen.js means
// the bot's own spoken replies are never transcribed back.

const APPEND_FRESH_MS = 120 * 1000
// Owner commands/triggers queued while the bot was down (restart, outage)
// are delivered on reconnect minutes later. Dropping them at 120s made
// "sent while restarting" indistinguishable from "bot dead" (2026-12-09,
// twice). Trigger-like fromMe appends get a 30-minute window; the
// Handler's duplicate-id set + fromMe trigger guard still apply, and
// plain chatter/history keeps the strict 120s window.
const APPEND_TRIGGER_FRESH_MS = 30 * 60 * 1000

const { extractMessageText } = require('./message-content')

const extractText = (msg) => extractMessageText(msg?.message).trim()

// A message the owner clearly addressed to the bot: command prefix or
// bera/agent trigger. Bot-sent cards/replies never match (they start
// with card framing), so ONLINE-card echoes stay dropped downstream.
const isOwnerTriggerText = (text) => /^[.!#\/]/.test(text) || /^(bera|agent)\b/i.test(text)

// messageTimestamp arrives in seconds; Baileys may hand it over as a
// number, a numeric string, or a protobuf Long ({ toNumber() }).
// Returns milliseconds since epoch, or NaN for anything unusable.
const messageTimestampMs = (msg) => {
    const raw = msg?.messageTimestamp
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw * 1000 : NaN
    if (typeof raw === 'string' && raw.trim() !== '') {
        const seconds = Number(raw)
        return Number.isFinite(seconds) ? seconds * 1000 : NaN
    }
    if (raw && typeof raw.toNumber === 'function') {
        const seconds = raw.toNumber()
        return Number.isFinite(seconds) ? seconds * 1000 : NaN
    }
    return NaN
}

const isFreshAppendMessage = (msg, now = Date.now(), isCommand = false) => {
    const tsMs = messageTimestampMs(msg)
    if (!Number.isFinite(tsMs)) return false
    // A timestamp slightly in the future (clock skew) yields a negative
    // age and counts as fresh; anything older than the window does not.
    const windowMs = isCommand || isOwnerTriggerText(extractText(msg)) ? APPEND_TRIGGER_FRESH_MS : APPEND_FRESH_MS
    const age = now - tsMs
    return age >= -APPEND_FRESH_MS && age <= windowMs
}

// Should this upsert message be handed to the Handler?
//   'notify' → always (unchanged behaviour, every message in the batch).
//   'append' → fresh owner messages, plus recent recognized commands when
//               the caller opts in with a command match.
//   anything else ('prepend', history notifications, …) → never.
const shouldProcessUpsertMessage = (type, msg, now = Date.now(), isCommand = false) => {
    if (type === 'notify') return true
    if (type !== 'append') return false
    if (msg?.key?.fromMe === true) return isFreshAppendMessage(msg, now, isCommand)
    const age = now - messageTimestampMs(msg)
    return isCommand && age >= -APPEND_FRESH_MS && age <= APPEND_FRESH_MS
}

module.exports = { shouldProcessUpsertMessage, isFreshAppendMessage, extractText, isOwnerTriggerText, APPEND_FRESH_MS, APPEND_TRIGGER_FRESH_MS }
