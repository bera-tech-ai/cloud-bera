'use strict'

// App-state sync key recovery.
//
// After a fresh pairing the phone is supposed to send an
// APP_STATE_SYNC_KEY_SHARE protocol message; Baileys stores the key and
// resyncs any collections that parked on "failed to find key ... to
// decode mutation". When that share never arrives (deployment 7,
// 2026-12-13: key AAAAAPFG missing, every collection parked, bot online
// but app-state sync dead), nothing ever asks again — the collections
// stay parked forever.
//
// WhatsApp has a request for exactly this: ProtocolMessage type 7
// (APP_STATE_SYNC_KEY_REQUEST) carrying the missing key ids, sent as a
// peer message to our own account so the primary phone answers with a
// fresh APP_STATE_SYNC_KEY_SHARE. Baileys does not expose a helper for
// it (see the TODO on sendPeerDataOperationMessage), so we relay the
// protocol message ourselves with the same peer attributes Baileys
// uses for peer-data-operation requests.

const APP_STATE_SYNC_KEY_REQUEST = 7
const ALL_COLLECTIONS = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular']

const buildKeyRequestMessage = keyIds => ({
    protocolMessage: {
        type: APP_STATE_SYNC_KEY_REQUEST,
        appStateSyncKeyRequest: {
            keyIds: (keyIds || []).map(id => ({ keyId: Buffer.from(String(id), 'base64') }))
        }
    }
})

const requestAppStateSyncKeys = async (conn, keyIds) => {
    const ids = [...new Set((keyIds || []).map(String).filter(Boolean))]
    if (!conn || !ids.length) return false
    const meId = conn.user?.id
    if (!meId || typeof conn.relayMessage !== 'function') return false
    const { jidNormalizedUser } = require('@whiskeysockets/baileys')
    await conn.relayMessage(jidNormalizedUser(meId), buildKeyRequestMessage(ids), {
        additionalAttributes: {
            category: 'peer',
            push_priority: 'high_force'
        },
        additionalNodes: [
            {
                tag: 'meta',
                attrs: { appdata: 'default' }
            }
        ]
    })
    return true
}

// State machine: noteMissing(id) when the auth store reports a missing
// app-state-sync-key; after a grace delay (the phone may still share
// spontaneously right after pairing) ask the phone for the key, retry
// on an interval while it stays missing, and resync the parked
// collections when creds.update reports myAppStateKeyId.
//
// keyArrived must ONLY resync when that key was actually missing.
// The phone re-shares the app-state sync key on (nearly) every
// connect, so creds.update { myAppStateKeyId } fires on every restart
// even when the key was already in the restored session. Resyncing
// all five collections on every such event (the old behaviour) made
// WhatsApp answer 429 "rate-overlimit", the sync transaction rolled
// back (500), and — because Baileys' resyncAppState is a buffered
// function — inbound events sat in the event buffer while it ran.
// The working bera-ai bot never calls resyncAppState at all; Baileys
// itself only resyncs collections blocked on a missing key. Match
// that: no missing key, no resync. (2026-12-16, both VPS bots online
// with heartbeat but .ping never inbound after restart.)
const createAppStateKeyRecovery = ({
    getConn,
    hasKey,
    log = () => {},
    firstDelayMs = 15000,
    retryMs = 60000,
    maxAttempts = 10,
    // Minimum gap between resyncs, and the backoff before retrying a
    // resync WhatsApp rate-limited (429). A full resync is expensive
    // and rate-limited server-side; never hammer it.
    resyncCooldownMs = 5 * 60 * 1000,
    maxResyncRetries = 3,
    nowFn = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
} = {}) => {
    const missing = new Set()
    let timer = null
    let resyncTimer = null
    let attempts = 0
    let stopped = false
    let resyncInFlight = false
    let pendingResync = false
    let resyncRetries = 0
    let lastResyncAt = 0

    const schedule = delay => {
        if (stopped || timer || !missing.size) return
        timer = setTimeoutFn(() => {
            timer = null
            attempt().catch(error => log(`[SYNC-KEY] recovery attempt failed: ${error.message}`))
        }, delay)
        timer?.unref?.()
    }

    const scheduleResyncRetry = () => {
        if (stopped || resyncTimer || resyncRetries >= maxResyncRetries) return
        resyncRetries += 1
        resyncTimer = setTimeoutFn(() => {
            resyncTimer = null
            doResync().catch(() => {})
        }, resyncCooldownMs)
        resyncTimer?.unref?.()
    }

    // Single-flight, cooldown-gated resync of the parked collections.
    // Only ever runs when a key we noted missing has arrived
    // (pendingResync); a rate-limited (429) resync backs off for the
    // cooldown instead of retrying into the limit.
    const doResync = async () => {
        if (stopped || !pendingResync || resyncInFlight) return false
        const waitMs = lastResyncAt + resyncCooldownMs - nowFn()
        if (lastResyncAt && waitMs > 0) {
            scheduleResyncRetry()
            return false
        }
        const conn = getConn?.()
        if (!conn || typeof conn.resyncAppState !== 'function') return false
        resyncInFlight = true
        lastResyncAt = nowFn()
        try {
            await conn.resyncAppState(ALL_COLLECTIONS, false)
            pendingResync = false
            resyncRetries = 0
            log('[SYNC-KEY] App-state sync key received; parked collections resynced')
            return true
        } catch (error) {
            log(`[SYNC-KEY] Resync after key arrival failed: ${error.message}; backing off ${Math.round(resyncCooldownMs / 1000)}s before retry`)
            scheduleResyncRetry()
            return false
        } finally {
            resyncInFlight = false
        }
    }

    const attempt = async () => {
        if (stopped || !missing.size) return
        // Drop ids that have since landed in the store.
        if (typeof hasKey === 'function') {
            for (const id of [...missing]) {
                try {
                    if (await hasKey(id)) missing.delete(id)
                } catch {}
            }
            if (!missing.size) {
                attempts = 0
                // Key landed in the store without a creds.update we
                // saw — collections may still be parked on it.
                pendingResync = true
                await doResync()
                return
            }
        }
        attempts += 1
        const ids = [...missing]
        try {
            const sent = await requestAppStateSyncKeys(getConn?.(), ids)
            log(sent
                ? `[SYNC-KEY] Requested missing app-state sync key(s) ${ids.join(', ')} from the phone (attempt ${attempts}/${maxAttempts})`
                : `[SYNC-KEY] Could not request missing app-state sync key(s) ${ids.join(', ')} yet (attempt ${attempts}/${maxAttempts})`)
        } catch (error) {
            log(`[SYNC-KEY] Key request failed: ${error.message} (attempt ${attempts}/${maxAttempts})`)
        }
        if (attempts < maxAttempts) schedule(retryMs)
        else log('[SYNC-KEY] Giving up requesting the app-state sync key for now; a restart or re-pair will retry')
    }

    return {
        noteMissing(id) {
            if (!id) return
            const isNew = !missing.has(String(id))
            missing.add(String(id))
            if (isNew) {
                attempts = 0
                resyncRetries = 0
                log(`[SYNC-KEY] App-state sync key ${id} is missing; will ask the phone to share it`)
            }
            schedule(firstDelayMs)
        },
        // creds.update { myAppStateKeyId } — the share arrived and Baileys
        // stored the key. ONLY resync if this key was actually missing:
        // the phone re-shares it on every connect, and resyncing all
        // collections each time gets 429 rate-overlimit from WhatsApp
        // and buffers inbound events while it runs (2026-12-16).
        async keyArrived(id) {
            const wasMissing = id ? missing.delete(String(id)) : false
            if (!wasMissing) return false
            if (missing.size) return false
            attempts = 0
            if (timer) {
                clearTimeoutFn(timer)
                timer = null
            }
            pendingResync = true
            await doResync()
            return true
        },
        missingIds: () => [...missing],
        stop() {
            stopped = true
            if (timer) clearTimeoutFn(timer)
            if (resyncTimer) clearTimeoutFn(resyncTimer)
            timer = null
            resyncTimer = null
        }
    }
}

module.exports = { buildKeyRequestMessage, requestAppStateSyncKeys, createAppStateKeyRecovery, ALL_COLLECTIONS }
