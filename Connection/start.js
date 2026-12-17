// Connection copied EXACTLY in behaviour from the working ainick bot
// (lordeagle-tech/ainick src/whatsapp/connection.js, approved by Bera
// 2026-12-17): @lordeagle21/baileys 4.0.2 + libsignal 6.0.0, socket
// options, pairing grace, reconnect/backoff/conflict rules, presence
// keepalive, WS ping watchdog, repo-relative session dir and clean
// shutdown are ainick's. The only cloud-bera hooks kept are outside
// the socket: BERA_SESSION_DIR (Railway volume), env-settings seeding,
// pending-confirmation restore, persistent reminders/cron, scheduled
// promos, monitor restore, fresh-append self-chat routing (ainick only
// handles 'notify'; owner's own phone commands arrive as 'append'),
// status view/like, toggle-aware autobio/anti-call, bot image and the
// online card. Deliberate difference: the libsignal noise filter below
// does NOT hide 'Bad MAC' / 'Failed to decrypt' lines (ainick hides
// them) so session damage stays visible in pm2 logs for diagnosis.
try { require('../setenv') } catch (_) { /* setenv.js is optional — env vars may be injected by host */ }

const http = require('http')

const baileys = require('@lordeagle21/baileys')
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestWaWebVersion,
    jidNormalizedUser
} = baileys
const makeCacheableSignalKeyStore = baileys.makeCacheableSignalKeyStore || ((keys) => keys)
const pino = require('pino')
const fs = require('fs')
const path = require('path')
const chalk = require('chalk')
const readline = require('node:readline/promises')

const axios = require('axios')
const { initDb } = require('../Database')
const { handleMessage, handleGroupEvents, handleAntiDelete, handleAntiEdit } = require('../Handler')
const { shouldProcessUpsertMessage } = require('../Library/lib/upsert-filter')
const config = require('../Config')

// ── Session dir pinned repo-relative (ainick) ─────────────────────────────
// PM2 may be started from any directory; a cwd-relative './session' used
// to create a fresh empty session and lose the real one. BERA_SESSION_DIR
// (Railway volume) still wins. Legacy ./sessions/<id> adoption is kept
// only when the default session has no creds, also repo-relative.
const REPO_ROOT = path.join(__dirname, '..')
let SESSION_DIR = process.env.BERA_SESSION_DIR
    ? path.resolve(process.env.BERA_SESSION_DIR)
    : path.join(REPO_ROOT, 'session')
try {
    if (!process.env.BERA_SESSION_DIR && !fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) {
        const legacyBase = path.join(REPO_ROOT, 'sessions')
        const legacy = fs.existsSync(legacyBase)
            ? fs.readdirSync(legacyBase).map(d => path.join(legacyBase, d))
                .find(d => fs.existsSync(path.join(d, 'creds.json')))
            : null
        if (legacy) { console.log(`[SESSION] Adopting legacy auth dir ${legacy}`); SESSION_DIR = legacy }
    }
} catch {}
const PHONE_FILE = path.join(SESSION_DIR, '.phone')

if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true })

// ── Message store for getMessage (ainick) ─────────────────────────────────
const msgStore = new Map()
const MSG_STORE_MAX = 2000

function rememberMessage(msg) {
    try {
        const id = msg?.key?.id
        if (!id) return
        msgStore.set(id, msg)
        if (msgStore.size > MSG_STORE_MAX) {
            const first = msgStore.keys().next().value
            msgStore.delete(first)
        }
    } catch {}
}

// ── Socket lifecycle state (ainick) — single socket, single timer ────────
let reconnectAttempts = 0
let reconnectTimer = null
let activeSocket = null
let connectInProgress = false
let pairingRequested = false
let pairingInFlight = false
/** Timestamp when a pairing code was issued; no replacement is requested during its grace window. */
let pairingCodeIssuedAt = 0
/** Last pairing code, retained for grace-window state and diagnostics. */
let lastPairingCode = null
/** Pairing number resolved from env/config/prompt for this process. */
let pairingPhone = ''
/** Cached WA web version — fetched once per process to avoid repeated lookups. */
let cachedVersion = null
/** Set while the process is shutting down — suppress reconnect timers. */
let shuttingDown = false
let _bannerShown = false

function closeActiveSocket() {
    const sock = activeSocket
    activeSocket = null
    if (!sock) return Promise.resolve()
    try {
        if (sock.__keepAliveTimer) { clearInterval(sock.__keepAliveTimer); sock.__keepAliveTimer = null }
        if (sock.__pingTimer) { clearInterval(sock.__pingTimer); sock.__pingTimer = null }
    } catch {}
    try {
        const r = typeof sock.end === 'function' ? sock.end() : null
        return Promise.resolve(r).catch(() => {})
    } catch { return Promise.resolve() }
}

function beginShutdown() {
    shuttingDown = true
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
}

const PING_INTERVAL_MS = Number(process.env.WS_PING_INTERVAL_MS || 45000)
const PING_TIMEOUT_MS = Number(process.env.WS_PING_TIMEOUT_MS || 25000)
/** How long (ms) to wait for the user to enter the pairing code on their phone before allowing a new code. Default 3 minutes. */
const PAIRING_GRACE_MS = Number(process.env.PAIRING_GRACE_MS || 180000)
/** Connect timeout while waiting for pairing — give WhatsApp more time. */
const PAIRING_CONNECT_TIMEOUT_MS = Number(process.env.PAIRING_CONNECT_TIMEOUT_MS || 120000)

// Single reconnect timer (ainick): every reconnect path goes through
// here so two sockets can never fight over the same Signal keys.
function scheduleReconnect(delayMs) {
    if (shuttingDown || reconnectTimer) return
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null
        if (shuttingDown) return
        await closeActiveSocket()
        try {
            await startBot()
        } catch (e) {
            console.error('[BOT] Reconnect failed:', e.message)
            scheduleReconnect(30000)
        }
    }, delayMs)
}

function normalizedPhoneNumber(value) {
    const phone = String(value || '').replace(/\D/g, '')
    return phone.length >= 8 && phone.length <= 15 ? phone : ''
}

async function ensurePairingNumber(creds) {
    if (creds?.registered) return

    // Cloud hook: WHATSAPP_PAIRING_NUMBER wins, else the owner number
    // from config (how pairing on the VPS has always worked).
    const configuredPhone = normalizedPhoneNumber(process.env.WHATSAPP_PAIRING_NUMBER)
        || normalizedPhoneNumber(config.owner !== '0000000000' ? config.owner : '')
    if (configuredPhone) {
        pairingPhone = configuredPhone
        return
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        // Under PM2 there is no terminal, so prompting is impossible.
        // Do not exit fatally: the reconnect timer retries, so the bot
        // stays alive and can connect once WHATSAPP_PAIRING_NUMBER is
        // set in .env / the PM2 env, or the session is restored.
        const err = new Error('WhatsApp pairing number is not set (WHATSAPP_PAIRING_NUMBER) and there is no interactive terminal under PM2. Set WHATSAPP_PAIRING_NUMBER in .env or the PM2 env, or run the bot once in a terminal to pair.')
        err.code = 'PAIRING_NUMBER_REQUIRED'
        throw err
    }

    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
        for (let attempt = 1; attempt <= 3; attempt++) {
            const answer = await prompt.question(
                'Enter the WhatsApp phone number to link, including country code (not a session ID): '
            )
            const phone = normalizedPhoneNumber(answer)
            if (phone) {
                pairingPhone = phone
                return
            }
            console.log('Enter 8–15 digits including the country code, for example 254712345678.')
        }
        throw new Error('A valid WhatsApp phone number is required to request a pairing code.')
    } finally {
        prompt.close()
    }
}

function isInPairingGrace() {
    return pairingRequested && pairingCodeIssuedAt > 0 && (Date.now() - pairingCodeIssuedAt) < PAIRING_GRACE_MS
}

function archiveDeadSession(reason) {
    const dir = SESSION_DIR
    if (!fs.existsSync(dir)) return false
    try {
        const files = fs.readdirSync(dir).filter((f) => f !== '.' && f !== '..')
        if (!files.length) return false
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const bak = path.join(path.dirname(dir), `session_dead_${stamp}`)
        fs.renameSync(dir, bak)
        fs.mkdirSync(dir, { recursive: true })
        console.log(chalk.yellow(`[BOT] Archived dead WhatsApp session (${reason}) to ${bak} — next start will pair fresh`))
        return true
    } catch (e) {
        // Never delete the session as a fallback: a failed rename must not
        // destroy creds that a retry could still use.
        console.error(`[BOT] Could not archive dead session (${reason}): ${e.message} — keeping session intact`)
        return false
    }
}

const showPairingCode = (code) => {
    const fmt = code.match(/.{1,4}/g)?.join('-') || code
    console.log(chalk.green('\n  ┌──────────────────────────────────────────┐'))
    console.log(chalk.green('  │') + chalk.white.bold(`   PAIRING CODE: ${fmt.padEnd(24)}`) + chalk.green('│'))
    console.log(chalk.green('  ├──────────────────────────────────────────┤'))
    console.log(chalk.green('  │  Open WhatsApp → Settings                │'))
    console.log(chalk.green('  │  → Linked Devices → Link a Device        │'))
    console.log(chalk.green('  │  → Link with phone number instead        │'))
    console.log(chalk.green('  │  → Enter the code above                  │'))
    console.log(chalk.green(`  │  You have ~${Math.round(PAIRING_GRACE_MS / 1000)}s — the bot will WAIT.`.padEnd(43) + '│'))
    console.log(chalk.green('  │  Do NOT restart. Just enter the code.    │'))
    console.log(chalk.green('  └──────────────────────────────────────────┘\n'))
}

async function requestPairing(sock) {
    // Never request a new code while one is already in flight or while we are still
    // inside the grace window after a successful issue (user may still be typing it).
    if (pairingInFlight) return
    if (isInPairingGrace()) {
        console.log(`[BOT] Pairing code still valid (${Math.round((PAIRING_GRACE_MS - (Date.now() - pairingCodeIssuedAt)) / 1000)}s left) — waiting for you to link on phone (not requesting a new one)`)
        return
    }
    if (pairingRequested && !isInPairingGrace()) {
        // Grace expired — allow a fresh code on next successful request.
        pairingRequested = false
    }
    if (!pairingPhone) {
        console.error('[BOT] WhatsApp pairing number is missing; cannot request a pairing code.')
        pairingInFlight = false
        return
    }
    if (sock?.authState?.creds?.registered) return

    pairingInFlight = true
    const phone = String(pairingPhone).replace(/\D/g, '')
    if (phone.length < 8 || phone.length > 15) {
        console.error('[BOT] WhatsApp pairing number looks invalid (need 8–15 digits including country code)')
        pairingInFlight = false
        return
    }

    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            // Small delay so the socket is fully ready (Baileys pair-device stanza).
            await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 3000))
            if (!sock || sock.ws?.readyState === 3) break
            if (sock.authState?.creds?.registered) {
                pairingInFlight = false
                return
            }

            const code = await sock.requestPairingCode(phone)
            pairingRequested = true
            pairingCodeIssuedAt = Date.now()
            lastPairingCode = code

            showPairingCode(code)
            console.log(`[BOT] Pairing code issued for ${phone} — waiting for link`)
            pairingInFlight = false
            return
        } catch (e) {
            console.log(chalk.yellow(`[BOT] Pairing code request failed (attempt ${attempt}): ${e.message}`))
            if (/logged out|401|already in progress/i.test(e.message)) break
        }
    }
    pairingInFlight = false
}

async function resolveVersion() {
    if (cachedVersion) return cachedVersion
    try {
        if (typeof fetchLatestWaWebVersion !== 'function') {
            throw new Error('Installed Baileys package does not provide fetchLatestWaWebVersion')
        }

        const latest = await fetchLatestWaWebVersion()
        const version = latest?.version
        const valid = Array.isArray(version)
            && version.length === 3
            && version.every((part) => Number.isInteger(part) && part > 0)
        if (!valid) {
            throw new Error(latest?.error?.message || 'WhatsApp Web did not return a current version')
        }
        if (latest?.isLatest !== true) {
            console.log(chalk.yellow(`[BOT] WhatsApp Web version ${version.join('.')} is not flagged latest — using the returned version instead of refusing to connect`))
        }

        cachedVersion = version
        console.log(chalk.yellow(`[BOT] Using WA version ${cachedVersion.join('.')}`))
        return cachedVersion
    } catch (e) {
        // A transient version-endpoint failure must not kill a registered
        // session on restart. Fall back to the Baileys bundled version
        // (makeWASocket with no version) and retry on the next reconnect.
        console.log(chalk.yellow(`[BOT] Could not fetch latest WhatsApp Web version (${e.message}); continuing with bundled fallback`))
        return null
    }
}

// ── Suppress libsignal-protocol session dump noise ────────────────────────
// The Signal Protocol library logs full session objects (key buffers,
// chain data, etc.) on every session rotation. This is completely normal
// behaviour but floods the logs with thousands of useless lines.
// We intercept console.log/warn/error and silently drop these lines.
// NOTE: 'Bad MAC' / 'Failed to decrypt' are deliberately NOT filtered
// (ainick filters them) so session damage stays visible for diagnosis.
const _signalNoise = [
    'Closing session:', 'Closing open session', 'Decrypted message with closed session',
    '_chains:', 'registrationId:', 'currentRatchet:', 'ephemeralKeyPair:',
    'pubKey: <Buffer', 'privKey: <Buffer', 'lastRemoteEphemeralKey:',
    'previousCounter:', 'rootKey: <Buffer', 'indexInfo:', 'baseKey: <Buffer',
    'baseKeyType:', 'remoteIdentityKey:', 'pendingPreKey:', 'signedKeyId:',
    'preKeyId:', 'closed: -1', 'used: 17', 'created: 17', 'messageKeys: {}',
    'chainKey: [Object]', 'chainType:', 'SessionEntry {',
]
const _isSignalNoise = (args) => {
    // Scan every argument: libsignal dumps session objects as a second
    // argument, which leaked Signal key material into pm2 logs.
    const s = args.map(a => {
        if (typeof a === 'string') return a
        try { return JSON.stringify(a) || '' } catch { return '' }
    }).join(' ')
    return _signalNoise.some(p => s.includes(p)) || s.includes('"privKey"') || s.includes('Closing session')
}
const _origLog   = console.log.bind(console)
const _origWarn  = console.warn.bind(console)
const _origError = console.error.bind(console)
console.log   = (...a) => { if (!_isSignalNoise(a)) _origLog(...a) }
console.warn  = (...a) => { if (!_isSignalNoise(a)) _origWarn(...a) }
console.error = (...a) => { if (!_isSignalNoise(a)) _origError(...a) }

// ── Catch the aesDecryptGCM / noise-handler crypto error ──────────────────
// This crash happens when an old socket and new socket share the same
// Signal keys — the single-socket/single-timer rules above prevent it,
// but we also catch it here as a last resort to avoid a silent death.
// Cloud behaviour kept: reconnect in-process (ainick exits for its
// supervisor); routed through the same single reconnect timer.
process.on('uncaughtException', (err) => {
    if (shuttingDown) return
    const msg = err?.message || ''
    if (msg.includes('Unsupported state') || msg.includes('authenticate data') || msg.includes('aesDecryptGCM')) {
        console.log(chalk.red('[BOT] Crypto/noise error — scheduling clean reconnect in 6s...'))
        scheduleReconnect(6000)
        return
    }
    console.error(chalk.red('[UNCAUGHT]'), err.message)
    scheduleReconnect(8000)
})

process.on('unhandledRejection', (reason) => {
    if (shuttingDown) return
    const msg = reason?.message || String(reason)
    if (msg.includes('Unsupported state') || msg.includes('authenticate data')) {
        console.log(chalk.red('[BOT] Unhandled crypto rejection — reconnecting in 6s...'))
        scheduleReconnect(6000)
        return
    }
    console.error(chalk.yellow('[UNHANDLED REJECTION]'), msg.slice(0, 200))
})

const printBanner = () => {
    console.log(chalk.cyan(`
  ███╗   ██╗██╗ ██████╗██╗  ██╗
  ████╗  ██║██║██╔════╝██║ ██╔╝
  ██╔██╗ ██║██║██║     █████╔╝ 
  ██║╚██╗██║██║██║     ██╔═██╗ 
  ██║ ╚████║██║╚██████╗██║  ██╗
  ╚═╝  ╚═══╝╚═╝ ╚═════╝╚═╝  ╚═╝
    `))
    console.log(chalk.green(`  🤖 ${config.botName} Bot | @lordeagle21/baileys`))
    console.log(chalk.gray(`  Prefix: ${config.prefix} | Owner: ${config.owner}`))
    console.log(chalk.gray(`  AI Endpoint: ${config.nickApiEndpoint}`))
    console.log('')
}

const applyBotImage = async (conn, botJid) => {
    const src = config.botImage?.trim()
    if (!src) return

    let buffer
    try {
        if (src.startsWith('http')) {
            const res = await axios.get(src, { responseType: 'arraybuffer', timeout: 15000 })
            buffer = Buffer.from(res.data)
        } else if (fs.existsSync(src)) {
            buffer = fs.readFileSync(src)
        } else {
            console.log(chalk.yellow(`[BOT] BOT_IMAGE not found: ${src}`))
            return
        }
        // @lordeagle21/baileys uses updateProfilePicture(jid, { url }) or (jid, buffer)
        if (typeof conn.updateProfilePicture === 'function') {
            await conn.updateProfilePicture(botJid, buffer)
        } else if (typeof conn.pp === 'function') {
            await conn.pp(botJid, buffer)
        } else {
            console.log(chalk.yellow('[BOT] updateProfilePicture not available in this build'))
            return
        }
        console.log(chalk.green('[BOT] ✅ Bot profile picture updated'))
    } catch (e) {
        console.log(chalk.yellow(`[BOT] Profile picture update failed: ${e.message}`))
    }
}

const resolveBioVars = (template) => {
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
    const date = `${days[now.getDay()]}, ${now.getDate()} ${months[now.getMonth()]} ${now.getFullYear()}`
    const users = Object.keys(global.db?.data?.users || {}).filter(j => !j.includes('@newsletter')).length
    const cmds = global.db?.data?.stats?.totalCommands || 0
    return template
        .replace(/\{time\}/gi, time)
        .replace(/\{date\}/gi, date)
        .replace(/\{users\}/gi, users)
        .replace(/\{commands\}/gi, cmds)
        .replace(/\{botname\}/gi, config.botName)
}

let bioLoopStarted = false

const startBioLoop = (conn) => {
    if (bioLoopStarted) return
    bioLoopStarted = true
    console.log(chalk.gray('[BOT] Auto-bio loop started'))

    const applyBio = async () => {
        try {
            const s = global.db?.data?.settings
            const { getToggle } = require('../Library/lib/bot-settings')
            if (!getToggle(global.db?.data || {}, 'autobio')) return
            const bios = s.bios || []
            if (!bios.length) return

            const idx = (s.currentBioIndex || 0) % bios.length
            const bio = resolveBioVars(bios[idx])
            await conn.updateProfileStatus(bio)
            s.currentBioIndex = (idx + 1) % bios.length
            await global.db.write()
        } catch {}
    }

    applyBio()
    setInterval(applyBio, 60 * 60 * 1000) // rotate every hour
}

let reminderLoopStarted = false

const startReminderLoop = (conn) => {
    if (reminderLoopStarted) return
    reminderLoopStarted = true
    console.log(chalk.gray('[BOT] Reminder loop started'))

    try {
        const { restoreCronJobs } = require('../Library/actions/scheduler')
        const restored = restoreCronJobs(conn)
        if (restored.restored) console.log(chalk.gray(`[BOT] Restored ${restored.restored} cron job(s)`))
        if (restored.skipped) console.log(chalk.yellow(`[BOT] Skipped ${restored.skipped} saved cron job(s) (invalid expression)`))
    } catch (e) { console.error('[REMINDER] Could not restore cron jobs:', e.message) }

    try {
        const { startPersistentReminderLoop } = require('../Library/actions/reminders')
        startPersistentReminderLoop(conn)
    } catch (e) { console.error('[REMINDER] Reminder loop failed to start:', e.message) }
}

const startBot = async () => {
    if (shuttingDown) return activeSocket
    if (activeSocket && activeSocket.ws?.readyState === 1) return activeSocket
    if (connectInProgress) return activeSocket
    connectInProgress = true

    try {
        if (!_bannerShown) { printBanner(); _bannerShown = true }
        await initDb()

        try {
            const { seedFromEnv } = require('../Library/lib/bot-settings')
            const filled = seedFromEnv(global.db.data, process.env)
            const allFilled = [...filled.toggles, ...filled.identity]
            if (allFilled.length) {
                await global.db.write()
                console.log(`[BOT] Seeded settings from env: ${allFilled.join(', ')}`)
            }
        } catch (error) { console.error('[BOT] Could not apply env settings defaults:', error.message) }

        try {
            const { loadPendingFromDb } = require('../Library/lib/wa-actions')
            const restored = loadPendingFromDb()
            if (restored) console.log(`[DB] Restored ${restored} pending confirmation token(s)`)
        } catch (error) { console.error('[DB] Could not restore pending confirmations:', error.message) }

        fs.mkdirSync(SESSION_DIR, { recursive: true })
        const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
        console.log(`[BOT] WhatsApp session loaded dir=${SESSION_DIR} registered=${!!state.creds?.registered} cwd=${process.cwd()}`)
        await ensurePairingNumber(state.creds)

        const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' })
        const needsPairing = !state.creds?.registered
        const version = await resolveVersion()

        const conn = makeWASocket({
            ...(version ? { version } : {}),
            // We manage reconnects ourselves (pairing grace / backoff). Disable the
            // fork's built-in autoReconnect to avoid double connections/conflicts.
            autoReconnect: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, baileysLogger)
            },
            browser: Browsers.ubuntu('Chrome'),
            logger: baileysLogger,
            printQRInTerminal: false,
            syncFullHistory: false,
            markOnlineOnConnect: true,
            emitOwnEvents: true,
            // Longer timeout while pairing so the socket does not die before you type the code.
            connectTimeoutMs: needsPairing || isInPairingGrace() ? PAIRING_CONNECT_TIMEOUT_MS : 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            retryRequestDelayMs: 2000,
            shouldSyncHistoryMessage: () => false,
            getMessage: async (key) => {
                const id = key?.id
                if (id && msgStore.has(id)) {
                    const msg = msgStore.get(id)
                    return msg?.message || undefined
                }
                return undefined
            }
        })

        // Only reset pairing flags when we truly have no session (fresh start).
        // Do NOT reset if we are still inside the grace window from a previous code.
        if (!conn.authState.creds.registered && !isInPairingGrace()) {
            pairingRequested = false
        }

        conn.ev.on('creds.update', saveCreds)

        conn.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update

            // Request pairing code when the `qr` event fires (readiness signal) or as a
            // fallback when connecting/open without a registered session.
            if (!conn.authState.creds.registered) {
                if (qr) {
                    requestPairing(conn).catch(() => {})
                } else if ((connection === 'connecting' || connection === 'open') && !pairingRequested && !pairingInFlight) {
                    requestPairing(conn).catch(() => {})
                }
            }

            if (connection === 'open') {
                if (fs.existsSync(PHONE_FILE)) fs.unlinkSync(PHONE_FILE)
                // Only stamp first-ever connect — do NOT reset on reconnects, or the
                // message-age guard in Handler/index.js will drop messages that were
                // sent just before a reconnect cycle.
                if (!global.botReadyAt) global.botReadyAt = Math.floor(Date.now() / 1000)
                const botJid = jidNormalizedUser(conn.user?.id || '')
                console.log(chalk.green(`\n[BOT] ✅ Connected as ${conn.user?.name || 'Bera AI'} (${botJid})`))
                console.log(chalk.green(`[BOT] 🤖 ${config.botName} is online and ready!\n`))
                reconnectAttempts = 0
                pairingRequested = true
                pairingInFlight = false
                pairingCodeIssuedAt = 0
                lastPairingCode = null

                // Presence keepalive (ainick): stay visibly available.
                try {
                    if (conn.__keepAliveTimer) clearInterval(conn.__keepAliveTimer)
                    conn.__keepAliveTimer = setInterval(() => {
                        try {
                            if (activeSocket !== conn) return
                            conn.sendPresenceUpdate('available').catch(() => {})
                        } catch {}
                    }, 25000)
                } catch {}

                // WS ping watchdog (ainick): a silently-dead socket that
                // never emits 'close' is forced to reconnect after 2
                // missed pongs.
                try {
                    if (conn.__pingTimer) clearInterval(conn.__pingTimer)
                    let pingPending = false
                    conn.__pingTimer = setInterval(() => {
                        try {
                            if (activeSocket !== conn || !conn.ws) return
                            if (pingPending) {
                                conn.__missedPongs = (conn.__missedPongs || 0) + 1
                                if (conn.__missedPongs >= 2) {
                                    console.log(chalk.yellow(`[BOT] Ping watchdog: no pong x2, forcing reconnect`))
                                    try { conn.end(new Error('WebSocket watchdog timeout — no pong received')) } catch {}
                                    return
                                }
                                console.log(chalk.yellow(`[BOT] Ping watchdog: missed pong, will retry before reconnect`))
                            } else {
                                conn.__missedPongs = 0
                            }
                            pingPending = true
                            try { if (typeof conn.ws.ping === 'function') conn.ws.ping() } catch {}
                            setTimeout(() => { pingPending = false }, PING_TIMEOUT_MS)
                        } catch {}
                    }, PING_INTERVAL_MS)
                } catch {}

                startReminderLoop(conn)
                startBioLoop(conn)
                try {
                    const { startScheduledPromoLoop } = require('../Library/actions/scheduled-promo')
                    startScheduledPromoLoop(conn)
                } catch (e) { console.error('[PROMO] Promo loop failed to start:', e.message) }
                global._conn = conn
                try {
                    const monitorEnabled = global.db?.data?.settings?.monitorEnabled
                    const monitorChat    = global.db?.data?.settings?.monitorChat
                    if (monitorEnabled && monitorChat) {
                        const { init: initMon } = require('../Library/lib/monitor')
                        initMon(conn)
                        console.log(chalk.green('[BOT] 📊 Server monitor restored'))
                    }
                } catch (me) { console.log(chalk.yellow('[BOT] Monitor restore skipped:', me.message)) }
                applyBotImage(conn, botJid).catch(() => {})
                // Send connection message to owner
                try {
                    const ownerJid = config.owner.replace(/[^0-9]/g, '') + '@s.whatsapp.net'
                    const prefix = global.db?.data?.settings?.prefix || config.prefix
                    const now = new Date()
                    const time = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })
                    const date = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
                    await conn.sendMessage(ownerJid, {
                        text: [
                            '━━━━━━━━━━━━━━━━━━━━━',
                            '🤖 *BERA AI — ONLINE*',
                            '━━━━━━━━━━━━━━━━━━━━━',
                            '',
                            '✅ Successfully connected to WhatsApp.',
                            '',
                            `📅 *Date:* ${date}`,
                            `🕐 *Time:* ${time}`,
                            `⚡ *Prefix:* ${prefix}`,
                            `🔖 *Version:* 2.0.0`,
                            '',
                            `💬 Chat with me: *${prefix}bera hello*`,
                            `📋 Full command list: *${prefix}menu*`,
                            '',
                            '━━━━━━━━━━━━━━━━━━━━━',
                            '_Bera AI is ready and at your service._',
                            '━━━━━━━━━━━━━━━━━━━━━'
                        ].join('\n')
                    })
                } catch (e) {
                    console.log(chalk.yellow('[BOT] Could not send connection message: ' + e.message))
                }
            } else if (connection === 'close') {
                if (shuttingDown) return
                if (activeSocket && activeSocket !== conn) return
                activeSocket = null
                try {
                    if (conn.__keepAliveTimer) { clearInterval(conn.__keepAliveTimer); conn.__keepAliveTimer = null }
                    if (conn.__pingTimer) { clearInterval(conn.__pingTimer); conn.__pingTimer = null }
                } catch {}

                const statusCode = lastDisconnect?.error?.output?.statusCode
                    ?? lastDisconnect?.error?.output?.payload?.statusCode
                    ?? lastDisconnect?.error?.status
                const errMsg = lastDisconnect?.error?.message || ''
                // Only a verified 401 / DisconnectReason.loggedOut is a real logout.
                // Do not treat a message containing "logged out" as a logout.
                const loggedOut = statusCode === DisconnectReason.loggedOut
                    || statusCode === 401
                const timedOut = statusCode === DisconnectReason.timedOut
                    || statusCode === 408
                    || /timed out|timeout/i.test(errMsg)
                const restartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515
                const badSession = statusCode === DisconnectReason.badSession || statusCode === 500

                console.log(chalk.red(`[BOT] Disconnected — code: ${statusCode} loggedOut=${loggedOut} timedOut=${timedOut} restartRequired=${restartRequired} badSession=${badSession} inGrace=${isInPairingGrace()} ${errMsg}`))

                // ----- PAIRING GRACE WINDOW -----
                // If we already gave the user a code and they haven't finished linking yet,
                // do NOT clear the session and do NOT request a brand-new code immediately.
                // Just wait a bit and reconnect while keeping the same code state.
                if (isInPairingGrace() && !loggedOut) {
                    const remaining = Math.max(5000, PAIRING_GRACE_MS - (Date.now() - pairingCodeIssuedAt))
                    const delay = Math.min(remaining, timedOut ? 15000 : 10000)
                    console.log(chalk.yellow(`[BOT] Still in pairing grace — reconnecting in ${delay / 1000}s, SAME code stays valid. Enter it on your phone now.`))
                    scheduleReconnect(delay)
                    return
                }

                const clearOnLogout = process.env.CLEAR_SESSION_ON_LOGOUT !== 'false'
                if (loggedOut && clearOnLogout) {
                    console.log(chalk.red('[BOT] WhatsApp session logged out (401). Archiving session so a NEW pairing code can be issued on next connect.'))
                    archiveDeadSession(`logout_${statusCode || '401'}`)
                    pairingRequested = false
                    pairingCodeIssuedAt = 0
                    lastPairingCode = null
                    reconnectAttempts = 0
                    scheduleReconnect(5000)
                    return
                }

                // 500 / badSession is transient, not a logout: keep the session and
                // reconnect with backoff below, exactly like any other close.

                if (/conflict/i.test(errMsg) || statusCode === DisconnectReason.connectionReplaced) {
                    console.log(chalk.yellow('[BOT] Session conflict/replaced — wait 45s (stop other bot instances / WhatsApp Web using this number).'))
                    scheduleReconnect(45000)
                    return
                }

                // Restart required (515): reconnect immediately as Baileys expects.
                if (restartRequired) {
                    console.log(chalk.yellow('[BOT] Restart required by WhatsApp — reconnecting now.'))
                    scheduleReconnect(1500)
                    return
                }

                // Normal reconnect (not in pairing grace).
                reconnectAttempts = Math.min(reconnectAttempts + 1, 6)
                const delay = Math.min(3000 * Math.pow(2, reconnectAttempts - 1), 90000)
                console.log(chalk.yellow(`[BOT] Reconnecting in ${delay / 1000}s (attempt ${reconnectAttempts})...`))
                scheduleReconnect(delay)
            }
        })

        conn.ev.on('messages.upsert', async ({ messages, type }) => {
            for (const msg of messages || []) rememberMessage(msg)
            // 'notify' whole; owner's own phone messages arrive as 'append'
            // (fresh fromMe only — see Library/lib/upsert-filter.js).
            if (type !== 'notify' && type !== 'append') return
            for (const msg of messages) {
                if (msg.key?.remoteJid === 'status@broadcast') {
                    const { handleStatusMessage } = require('../Library/lib/status-view')
                    await handleStatusMessage(conn, msg, global.db?.data || {}).catch(e =>
                        console.log('[STATUS] handler error:', e?.message || e))
                    continue
                }
                if (!shouldProcessUpsertMessage(type, msg)) continue
                const _mtype = msg.message ? Object.keys(msg.message).find(k => k !== 'messageContextInfo') : ''
                if (_mtype === 'protocolMessage' || _mtype === 'senderKeyDistributionMessage') continue
                await handleMessage(conn, msg).catch(e => console.error('[MSG ERROR]', e.message))
            }
        })

        conn.ev.on('group-participants.update', async (event) => {
            await handleGroupEvents(conn, { 'group-participants.update': [event] }).catch(() => {})
        })

        // ── Anti-Delete: intercept message deletions ───────────────────────────
        conn.ev.on('messages.delete', async (deleteEvent) => {
            await handleAntiDelete(conn, deleteEvent).catch(() => {})
        })

        // ── Anti-Edit: intercept message edits ────────────────────────────────
        conn.ev.on('messages.update', async (updates) => {
            await handleAntiEdit(conn, { updates }).catch(() => {})
        })

        // ── Anti-Call: auto-reject all incoming calls ──────────────────────────
        conn.ev.on('call', async (callEvents) => {
            const { getToggle } = require('../Library/lib/bot-settings')
            if (!getToggle(global.db?.data || {}, 'antiCall')) return
            for (const callEvent of callEvents) {
                if (callEvent.status !== 'offer') continue
                try {
                    await conn.rejectCall(callEvent.id, callEvent.from)
                    await conn.sendMessage(callEvent.from, {
                        text: '📵 *Anti-Call is enabled.*\nVoice and video calls are automatically rejected by this bot.'
                    })
                    console.log('[ANTICALL] Rejected call from:', callEvent.from)
                } catch (e) {
                    console.log('[ANTICALL] Could not reject call:', e.message)
                }
            }
        })

        activeSocket = conn
        global.conn = conn
        return conn
    } finally {
        connectInProgress = false
    }
}

// ── Clean shutdown (ainick) ───────────────────────────────────────────────
// Close the socket before exiting so no second instance is left running
// (that caused 440 conflicts). The .restart command uses process.exit(0)
// directly and does not pass through here, so pm2 autorestart after
// .restart is unaffected.
for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
        if (shuttingDown) return
        console.log(`[BOT] Received ${sig}, closing WhatsApp and exiting...`)
        beginShutdown()
        await Promise.race([
            closeActiveSocket(),
            new Promise((r) => setTimeout(r, 5000))
        ])
        process.exit(0)
    })
}

// Minimal HTTP server required by Replit Autoscale deployments
const PORT = process.env.PORT || 3000
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('Bera AI Bot is running 🤖')
}).listen(PORT, '0.0.0.0', () => {
    console.log(chalk.gray(`[BOT] Health server listening on port ${PORT}`))
})

startBot().catch(e => {
    console.error('[FATAL]', e.message)
    scheduleReconnect(10000)
})
