'use strict'

const crypto = require('crypto')

// Pairing-code stability (deployment 5, 2026-12-12).
//
// What actually happened there: Bera DID enter the code — WhatsApp
// answered stream error 515 ("restart required", the normal signal
// that pairing was accepted) ~30-140s after each code was issued.
// The bot then took 1-3 minutes to reconnect (full initDb + version
// fetch + lease re-acquire on every start, DB pool timeouts), the
// fire-and-forget creds save raced the socket close, and by the time
// the socket returned the half-registered device had expired
// server-side: "No session — pairing code mode" and a NEW code, then
// a 401 "Logged out" that cleared the session entirely. Bera could
// never finish linking.
//
// Fixes that live here (pure, testable):
//  1. One pairing code per pairing session, reused across reconnects.
//     Baileys accepts a custom 8-char code in requestPairingCode, so
//     a reconnect re-registers the SAME code instead of invalidating
//     the one Bera is typing.
//  2. Creds saves are awaited with retry, and flushed before the
//     post-pairing (515) reconnect — the paired creds must be in the
//     database before the socket that earned them goes away.
//  3. A loggedOut that lands seconds after pairing (before the bot
//     ever reached 'open') is the expired-registration race, not a
//     real logout: retry the reconnect a couple of times before
//     clearing the session.

// Same Crockford base32 alphabet Baileys uses for generated codes.
const PAIRING_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000

const generatePairingCode = (randomBytes = crypto.randomBytes) => {
    const bytes = randomBytes(8)
    let code = ''
    for (let i = 0; i < 8; i++) code += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length]
    return code
}

// Returns the live pairing session, creating one if none exists or the
// previous code expired. `existing` is the module-level session object
// (or null); the returned object is what the caller should keep.
const ensurePairingSession = (existing, { now = Date.now(), ttlMs = PAIRING_CODE_TTL_MS, generate = generatePairingCode } = {}) => {
    if (existing && existing.code && now < existing.expiresAt) {
        return { session: existing, reused: true }
    }
    const session = { code: generate(), issuedAt: now, expiresAt: now + ttlMs }
    return { session, reused: false }
}

// Await a creds save with bounded retry. saveCreds writes through to
// Postgres; a transient pool timeout must not silently drop the
// paired credentials (deployment 5's "[FATAL] PostgreSQL pool is
// unavailable" landed mid-pairing).
const saveCredsWithRetry = async (saveCreds, { attempts = 4, baseDelayMs = 500, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) => {
    let lastError = null
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            await saveCreds()
            return { ok: true, attempts: attempt }
        } catch (error) {
            lastError = error
            if (attempt < attempts) await sleep(baseDelayMs * 2 ** (attempt - 1))
        }
    }
    return { ok: false, attempts, error: lastError }
}

// Decide what a connection close means during/after pairing.
// Returns { action, delayMs, reason } where action is one of:
//  'reconnect-fast'  — 515 restart-required: flush creds, reconnect now
//  'reconnect'       — ordinary transient disconnect
//  'retry-no-clear'  — loggedOut right after pairing, before first
//                      'open': keep the session and retry
//  'clear-session'   — genuine logout: clear and re-pair
const decideCloseAction = ({ statusCode, registered = false, pairedAt = null, everOpened = false, loggedOutRetries = 0, now = Date.now() } = {}) => {
    if (statusCode === 515) {
        // No delay: deployment 5 (2026-12-12) took ~32s from 515 to
        // the new socket and WhatsApp expired the registration
        // (428, 428, then 401 logged out). Reconnect immediately.
        return { action: 'reconnect-fast', delayMs: 0, reason: registered ? 'pairing-accepted' : 'restart-required' }
    }
    if (statusCode === 401) { // DisconnectReason.loggedOut
        const pairedRecently = pairedAt && now - pairedAt < 5 * 60 * 1000
        if (pairedRecently && !everOpened && loggedOutRetries < 2) {
            return { action: 'retry-no-clear', delayMs: 2000, reason: 'logged-out-after-pairing' }
        }
        return { action: 'clear-session', delayMs: 3000, reason: 'logged-out' }
    }
    if (statusCode === 408) {
        return { action: 'reconnect', delayMs: 3000, reason: registered ? 'timeout' : 'pairing-timeout' }
    }
    return { action: 'reconnect', delayMs: null, reason: 'transient' }
}

module.exports = {
    PAIRING_ALPHABET,
    PAIRING_CODE_TTL_MS,
    generatePairingCode,
    ensurePairingSession,
    saveCredsWithRetry,
    decideCloseAction
}
