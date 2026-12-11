'use strict'

// Session-lease heartbeat with bounded retries.
//
// heartbeatSessionLease (Database/index.js) has three outcomes:
//   true  — the lease is held (heartbeat written, or reacquired after the
//           row vanished). The bot is fine.
//   false — the lease was reacquired by ANOTHER holder. This is genuine
//           lease loss: the bot must stop or WhatsApp will close the
//           session with error 440.
//   throw — a transient DB/network failure (e.g. a heartbeat query
//           timeout). The lease is NOT proven lost.
//
// The old Connection/start.js heartbeat treated a throw exactly like a
// loss: it cleared the timer and called process.exit(1). A single DB
// timeout therefore killed a healthy bot, and the platform's unlimited
// auto-restart looped the re-pairing bot straight into WhatsApp 429s
// (deployment 4, 2026-12-11: timeouts at 15:11:36, 16:29:46, 17:19:20 UTC).
//
// This helper retries only the throw case, with backoff, and reports the
// outcome so the caller can decide: 'alive' / 'lost' / 'transient'.
// A 'transient' result (still failing after all retries) must NEVER exit
// the process — the timer keeps running and the next interval tries again.

const HEARTBEAT_MAX_RETRIES = 5
const HEARTBEAT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000]

const heartbeatRetryDelayMs = (attempt) => HEARTBEAT_RETRY_DELAYS_MS[
    Math.min(Math.max(0, attempt), HEARTBEAT_RETRY_DELAYS_MS.length - 1)
]

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// heartbeatFn: () => Promise<boolean> — true = lease held, false = lost to
// another holder, throws = transient failure. Returns
// { outcome: 'alive' | 'lost' | 'transient', attempts, error? }.
// 'lost' is never retried: another holder already owns the lease, so
// retrying would only delay the (correct) shutdown.
const heartbeatSessionLeaseWithRetry = async (heartbeatFn, {
    maxRetries = HEARTBEAT_MAX_RETRIES,
    delays = HEARTBEAT_RETRY_DELAYS_MS,
    sleepFn = defaultSleep
} = {}) => {
    let lastError = null
    for (let attempt = 0; ; attempt++) {
        try {
            const alive = await heartbeatFn()
            return { outcome: alive ? 'alive' : 'lost', attempts: attempt + 1 }
        } catch (error) {
            lastError = error
            if (attempt >= maxRetries) {
                return { outcome: 'transient', attempts: attempt + 1, error: lastError }
            }
            await sleepFn(delays[Math.min(attempt, delays.length - 1)])
        }
    }
}

module.exports = {
    heartbeatSessionLeaseWithRetry,
    heartbeatRetryDelayMs,
    HEARTBEAT_MAX_RETRIES,
    HEARTBEAT_RETRY_DELAYS_MS
}
