// Connection parity with the working bera-ai bot (deployment 23, verified
// 2026-12-14: pairs, stays online, .ping answers, zero Bad MAC). The socket
// lifecycle here intentionally matches bera-ai exactly: plain file auth
// state (useMultiFileAuthState), fetchLatestBaileysVersion, no proxy agent,
// no DB auth snapshot/lease, no watchdog, no event-buffer flushing, no
// assertSessions/resyncAppState self-heal, no Signal-session clearing, and
// bera-ai's simple reconnect delays (401 clear+3s, 515 8s, 408 6s, else 5s).
// Baileys is pinned to 7.0.0-rc.9, the exact version the working
// bera-ai bot runs: on rc14 both VPS bots repeatedly went online after
// restart but received no fresh commands (2026-12-16), while bera-ai on
// rc.9 answered .ping on the same hosts/numbers.
// Cloud-bera's extra machinery around that socket (Postgres bot state,
// reminders, monitor, online card, inbound logging, fresh append self-chat)
// is kept; it does not touch the connection. NOTE: file auth means a fresh
// deployment directory needs a fresh pairing code — the old DB-stored
// session is no longer read.
try { require('../setenv') } catch (_) { /* setenv.js is optional — env vars may be injected by host */ }

const http = require('http')

const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    jidNormalizedUser
} = require('@whiskeysockets/baileys')
const { Boom } = require('@hapi/boom')
const pino = require('pino')
const fs = require('fs')
const path = require('path')
const chalk = require('chalk')
const readline = require('readline')

const axios = require('axios')
const { initDb } = require('../Database')
const { handleMessage, handleGroupEvents, handleAntiDelete, handleAntiEdit } = require('../Handler')
const { shouldProcessUpsertMessage } = require('../Library/lib/upsert-filter')
const { createAppStateKeyRecovery } = require('../Library/lib/app-state-key-recovery')
const { installServerSyncGuard } = require('../Library/lib/server-sync-guard')
const config = require('../Config')

let SESSION_DIR = path.resolve(process.env.BERA_SESSION_DIR || config.sessionDir || './session')
// One-time migration: older builds stored auth in ./sessions/<bot-id>/.
// If ./session has no creds yet but a legacy dir does, adopt it so the
// bot does not need re-pairing after this change.
try {
    if (!fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) {
        const legacyBase = path.resolve('./sessions')
        const legacy = fs.existsSync(legacyBase)
            ? fs.readdirSync(legacyBase).map(d => path.join(legacyBase, d))
                .find(d => fs.existsSync(path.join(d, 'creds.json')))
            : null
        if (legacy) { console.log(`[SESSION] Adopting legacy auth dir ${legacy}`); SESSION_DIR = legacy }
    }
} catch {}
// Baileys logger: 'silent' hid decrypt failures (Bad MAC / no session),
// making "online but receiving nothing" undiagnosable (2026-12-09).
// Default warn so crypto/delivery failures surface; BERA_WA_LOG_LEVEL
// overrides (silent|error|warn|info|debug).
// Default warn (not silent): silent hid decrypt failures, so a bot that
// was online but receiving nothing looked identical to a healthy bot
// (2026-12-16, both VPS bots after pm2 restart). BERA_WA_LOG_LEVEL=silent
// restores the old quiet behaviour.
const logger = pino({ level: process.env.BERA_WA_LOG_LEVEL || 'warn' })

// Some BeraHost runtimes expose /persistent in configuration but mount it
// read-only or not at all. Prefer the configured directory, then fall back to
// the deployed working directory instead of crashing before the socket starts.
try {
    fs.mkdirSync(SESSION_DIR, { recursive: true })
} catch (error) {
    const fallback = path.resolve(process.cwd(), 'session')
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) throw error
    console.warn(`[SESSION] Cannot use ${SESSION_DIR} (${error.code}); falling back to ${fallback}`)
    SESSION_DIR = fallback
    fs.mkdirSync(SESSION_DIR, { recursive: true })
}

const PHONE_FILE = path.join(SESSION_DIR, '.phone')

// ── Socket lifecycle tracking — prevents dual-socket crypto conflicts ──────
let _activeConn    = null
let _reconnecting  = false
let _isOnline      = false
let _lastConnActivityAt = Date.now()
let _authKeys      = null
// Sent-message cache for Baileys getMessage: when a peer fails to
// decrypt one of our messages it asks for a resend; without getMessage
// Baileys cannot answer and the retry chain dies silently.
const _sentMsgCache = new Map()

// Restart-only command failure (2026-12-14, deployment 28): first pair
// works, after restart the bot connects and sends the online card but
// fresh commands never arrive — only old append replay, then silence.
// PR #95's bera-ai parity removed the app-state sync-key recovery and
// the event-buffer safety flush. On a restored session the sync key
// can be missing (archive saved before the phone shared it), every
// sync collection parks, Baileys keeps events buffered, and nothing
// asks the phone for the key or flushes the buffer. Restore both
// pieces only; the socket lifecycle stays bera-ai-simple.
const _appStateKeyRecovery = createAppStateKeyRecovery({
    getConn: () => _activeConn,
    hasKey: async id => {
        if (!_authKeys) return false
        const found = await _authKeys.get('app-state-sync-key', [id])
        return found?.[id] != null
    },
    log: msg => console.log(chalk.yellow(msg))
})


const closeActiveConn = async () => {
    if (!_activeConn) return
    const c = _activeConn
    _activeConn = null
    try { c.ev.removeAllListeners() } catch {}
    try { c.ws?.terminate?.() }       catch {}
    try { c.end?.() }                 catch {}
    // give signal store time to flush before we create a new socket
    await new Promise(r => setTimeout(r, 800))
}


const scheduleReconnect = (delayMs = 5000) => {
    if (_reconnecting) return
    _reconnecting = true
    setTimeout(async () => {
        _reconnecting = false
        await closeActiveConn()
        startBot().catch(e => {
            console.error('[FATAL]', e.message)
            setTimeout(() => startBot().catch(() => {}), 10000)
        })
    }, delayMs)
}

// Heartbeat + buffer-flush timer — started BEFORE makeWASocket so a
// restored-session socket freeze is visible: if [HEARTBEAT] lines keep
// firing the process is alive and the handshake is stalled; if they stop,
// the process itself froze (host). Deployment 30, 2026-12-15.
const ensureHeartbeatTimer = () => {
    if (global._beraFlushTimer) return
    let _hbTick = 0
    global._beraFlushTimer = setInterval(() => {
        try {
            const c = _activeConn
            if (c?.ev?.isBuffering?.()) {
                const flushed = c.ev.flush()
                console.log(`[BUFFER] safety flush released buffered events: ${flushed}`)
            }
            _hbTick += 1
            if (_hbTick % 4 === 0) {
                const ageS = Math.round((Date.now() - _lastConnActivityAt) / 1000)
                console.log(`[HEARTBEAT] online=${_isOnline} lastActivityAge=${ageS}s buffering=${!!c?.ev?.isBuffering?.()}`)
                if (_isOnline && c) {
                    // Probe the socket, don't just trust the online flag:
                    // a half-open NAT connection never fires
                    // connection.update close, so the bot stayed
                    // "online" receiving nothing (2026-12-16). Presence
                    // with a 10s timeout; failure/hang = dead socket,
                    // reconnect clean instead of sitting silent.
                    Promise.race([
                        c.sendPresenceUpdate('available'),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('presence probe timeout')), 10000))
                    ]).catch(e => {
                        if (_activeConn !== c || !_isOnline) return
                        console.log(`[HEARTBEAT] socket probe failed (${e.message}) — reconnecting`)
                        _isOnline = false
                        scheduleReconnect(3000)
                    })
                }
            }
        } catch {}
    }, 15000)
    global._beraFlushTimer.unref?.()
}

// ── Suppress all internal crypto / pre-key / baileys noise ───────────────
// Filters out Signal Protocol session dumps, pre-key uploads, key bundle
// exchanges and any other internal chatter that isn't useful at runtime.
const _noisePatterns = [
    // Signal Protocol session objects
    // No trailing colon: rc.9 libsignal logs bare 'Closing session'
    // (seen in pm2 logs 2026-12-16) and the session object follows.
    'Closing session', 'Closing open session', 'Decrypted message with closed session',
    '"privKey"', '"rootKey"', '"ephemeralKeyPair"', '"remoteIdentityKey"',
    '_chains:', 'registrationId:', 'currentRatchet:', 'ephemeralKeyPair:',
    'pubKey: <Buffer', 'privKey: <Buffer', 'lastRemoteEphemeralKey:',
    'previousCounter:', 'rootKey: <Buffer', 'indexInfo:', 'baseKey: <Buffer',
    'baseKeyType:', 'remoteIdentityKey:', 'pendingPreKey:', 'signedKeyId:',
    'preKeyId:', 'closed: -1', 'used: 17', 'created: 17', 'messageKeys: {}',
    'chainKey: [Object]', 'chainType:', 'SessionEntry {',
    // Pre-key upload / refresh noise
    'pre key', 'prekey', 'pre-key', 'uploading pre', 'need to generate',
    'generating pre', 'key bundle', 'key count', 'uploading keys',
    'count of pre keys', 'refilling keys', 'upload pre', 'refreshing keys',
    'sending key bundle', 'identity key', 'signed pre key', 'one-time pre',
    // Baileys internal noise
    'recv', 'send node', 'got ping', 'send ping', 'keep alive', 'keepalive',
    'noise handshake', 'decrypt', 'encrypt node', 'connecting to WA',
    'connect to WA', 'message retry', 'waiting for', 'decrypt message',
    'frame noise', 'frame encode', 'frame decode', 'WA noise',
]
const _isNoise = (args) => {
    // Scan every argument, not just the first: libsignal dumps session
    // objects as a second argument ('Closing session:', { privKey: … }),
    // which leaked Signal key material into pm2 logs (2026-12-16).
    const s = args.map(a => {
        if (typeof a === 'string') return a
        try { return JSON.stringify(a) || '' } catch { return '' }
    }).join(' ').toLowerCase()
    return _noisePatterns.some(p => s.includes(p.toLowerCase()))
}
const _origLog   = console.log.bind(console)
const _origWarn  = console.warn.bind(console)
const _origError = console.error.bind(console)
console.log   = (...a) => { if (!_isNoise(a)) _origLog(...a) }
console.warn  = (...a) => { if (!_isNoise(a)) _origWarn(...a) }
console.error = (...a) => { if (!_isNoise(a)) _origError(...a) }

// ── Hacker-style logger ───────────────────────────────────────────────────
const _ts = () => {
    const n = new Date()
    const p = v => String(v).padStart(2, '0')
    return chalk.dim(`${p(n.getHours())}:${p(n.getMinutes())}:${p(n.getSeconds())}`)
}

const _msgCount = { in: 0, out: 0 }

const beraLog = {
    recv: (from, name, text) => {
        _msgCount.in++
        const tag   = chalk.bgGreen.black.bold(' RECV ')
        const who   = chalk.greenBright(from.padEnd(18))
        const alias = name ? chalk.dim.green(`(${name}) `) : '          '
        const bar   = chalk.dim.green('│')
        const msg   = chalk.white(text.slice(0, 90))
        _origLog(`${_ts()} ${tag} ${who} ${alias}${bar} ${msg}`)
    },
    sent: (to, text) => {
        _msgCount.out++
        const tag = chalk.bgCyan.black.bold(' SENT ')
        const who = chalk.cyan(to.padEnd(18))
        const bar = chalk.dim.cyan('│')
        const msg = chalk.dim.white(text.slice(0, 90))
        _origLog(`${_ts()} ${tag} ${who}           ${bar} ${msg}`)
    },
    sys: (msg) => {
        const tag = chalk.bgYellow.black.bold(' SYS  ')
        const bar = chalk.dim.yellow('│')
        _origLog(`${_ts()} ${tag} ${chalk.dim.yellow('─────────────────────')} ${bar} ${chalk.yellow(msg)}`)
    },
    err: (msg) => {
        const tag = chalk.bgRed.white.bold(' ERR  ')
        const bar = chalk.dim.red('│')
        _origLog(`${_ts()} ${tag} ${chalk.dim.red('─────────────────────')} ${bar} ${chalk.red(msg)}`)
    },
    warn: (msg) => {
        const tag = chalk.bgHex('#FF8C00').black.bold(' WARN ')
        const bar = chalk.dim.hex('#FF8C00')('│')
        _origLog(`${_ts()} ${tag} ${chalk.dim.hex('#FF8C00')('─────────────────────')} ${bar} ${chalk.hex('#FF8C00')(msg)}`)
    },
    divider: () => {
        _origLog(chalk.dim.green('  ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄'))
    }
}
global.beraLog = beraLog

// ── Catch the aesDecryptGCM / noise-handler crypto error ──────────────────
// This crash happens when an old socket and new socket share the same
// Signal keys — closing the old socket properly prevents it, but we also
// catch it here as a last resort to avoid a silent death.
process.on('uncaughtException', (err) => {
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
    const msg = reason?.message || String(reason)
    if (msg.includes('Unsupported state') || msg.includes('authenticate data')) {
        console.log(chalk.red('[BOT] Unhandled crypto rejection — reconnecting in 6s...'))
        scheduleReconnect(6000)
        return
    }
    console.error(chalk.yellow('[UNHANDLED REJECTION]'), msg.slice(0, 200))
})

const printBanner = () => {
    const g = chalk.greenBright
    const d = chalk.dim.green
    _origLog('')
    _origLog(g('  ██████╗ ███████╗██████╗  █████╗      █████╗ ██╗'))
    _origLog(g('  ██╔══██╗██╔════╝██╔══██╗██╔══██╗   ██╔══██╗██║'))
    _origLog(g('  ██████╔╝█████╗  ██████╔╝███████║   ███████║██║'))
    _origLog(g('  ██╔══██╗██╔══╝  ██╔══██╗██╔══██║   ██╔══██║██║'))
    _origLog(g('  ██████╔╝███████╗██║  ██║██║  ██║   ██║  ██║██║'))
    _origLog(g('  ╚═════╝ ╚══════╝╚═╝  ╚═╝╚═╝  ╚═╝   ╚═╝  ╚═╝╚═╝'))
    _origLog('')
    _origLog(d('  ╔════════════════════════════════════════════════╗'))
    _origLog(d('  ║') + chalk.bold.white(`  🤖  ${config.botName} — WhatsApp AI Agent`.padEnd(47)) + d('║'))
    _origLog(d('  ║') + chalk.dim(`  Prefix: ${config.prefix}  │  Owner: ${config.owner}`.padEnd(47)) + d('║'))
    _origLog(d('  ║') + chalk.dim(`  Node ${process.version}  │  baileys/whiskeysockets`.padEnd(47)) + d('║'))
    _origLog(d('  ╚════════════════════════════════════════════════╝'))
    _origLog('')
    _origLog(chalk.dim.green('  TIME     TYPE   FROM/TO              ') + chalk.dim('│') + chalk.dim.green(' MESSAGE'))
    _origLog(chalk.dim.green('  ──────── ────── ──────────────────── ') + chalk.dim('┼') + chalk.dim.green('─────────────────────────────────────────────'))
}

const askPhoneNumber = () => {
    return new Promise((resolve) => {
        console.log(chalk.yellow('  ┌─────────────────────────────────────────┐'))
        console.log(chalk.yellow('  │  Enter your WhatsApp number             │'))
        console.log(chalk.yellow('  │  Include country code, no + or spaces   │'))
        console.log(chalk.yellow('  │  Example: 254712345678                  │'))
        console.log(chalk.yellow('  └─────────────────────────────────────────┘'))
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
        rl.question(chalk.cyan('  ➤ Number: '), (answer) => {
            rl.close()
            resolve(answer.trim().replace(/[^0-9]/g, ''))
        })
    })
}

const getSavedPhone = () => {
    try { return fs.readFileSync(PHONE_FILE, 'utf8').trim() } catch { return null }
}

const savePhone = (number) => {
    fs.writeFileSync(PHONE_FILE, number, 'utf8')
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
    console.log(chalk.green('  └──────────────────────────────────────────┘\n'))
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
let _bannerShown = false

// Persistent reminders live in global.db.data.reminders and are delivered by
// Library/actions/reminders.js. The old inline loop only fired one-time
// reminders and deleted them on fire; the new loop also reschedules repeats
// and sends one follow-up nudge if a reminder is not done/snoozed in 10 min.
// Cron job definitions saved in global.db.data.cronJobs are re-registered
// here so they survive a restart (see Library/actions/scheduler.js).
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
    if (!_bannerShown) { printBanner(); _bannerShown = true }
    await initDb()

    // Unified settings (Library/lib/bot-settings.js): deploy-time env vars
    // become the initial settings — seedFromEnv only fills keys that are
    // still unset, so an owner's saved toggles are never clobbered.
    // initDb already applies this; the call here is the explicit startup
    // step so a future initDb change cannot silently drop it.
    try {
        const { seedFromEnv } = require('../Library/lib/bot-settings')
        const filled = seedFromEnv(global.db.data, process.env)
        const allFilled = [...filled.toggles, ...filled.identity]
        if (allFilled.length) {
            await global.db.write()
            console.log(`[BOT] Seeded settings from env: ${allFilled.join(', ')}`)
        }
    } catch (error) { console.error('[BOT] Could not apply env settings defaults:', error.message) }

    // Restore confirmation tokens staged before a restart. Expired entries
    // are pruned on load, so a token never comes back to life after its TTL.
    try {
        const { loadPendingFromDb } = require('../Library/lib/wa-actions')
        const restored = loadPendingFromDb()
        if (restored) console.log(`[DB] Restored ${restored} pending confirmation token(s)`)
    } catch (error) { console.error('[DB] Could not restore pending confirmations:', error.message) }

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
    const { version } = await fetchLatestBaileysVersion()

    console.log(chalk.yellow(`[BOT] Using WA version ${version.join('.')}`))

    let phoneNumber = null

    if (!state.creds.registered) {
        console.log(chalk.cyan('\n[BOT] No session — pairing code mode\n'))

        phoneNumber = getSavedPhone()

        if (!phoneNumber) {
            if (config.owner && config.owner !== '0000000000') {
                phoneNumber = config.owner.replace(/[^0-9]/g, '')
                console.log(chalk.gray(`[BOT] Using owner number from config: ${phoneNumber}`))
            } else {
                phoneNumber = await askPhoneNumber()
            }
            if (!phoneNumber || phoneNumber.length < 7) {
                console.log(chalk.red('[BOT] Invalid number. Restart and try again.'))
                process.exit(1)
            }
            savePhone(phoneNumber)
        } else {
            console.log(chalk.gray(`[BOT] Using saved number: ${phoneNumber}`))
        }
    }

    ensureHeartbeatTimer()
    console.log(`[SOCKET] creating socket registered=${!!state.creds.registered}`)
    const conn = makeWASocket({
        version,
        logger,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        printQRInTerminal: false,
        browser: ['Ubuntu', 'Chrome', '22.0.0'],
        markOnlineOnConnect: true,
        syncFullHistory: false,
        // syncFullHistory:false alone does NOT stop history sync in
        // Baileys rc.9: the default shouldSyncHistoryMessage still
        // accepts RECENT, so on a session whose accountSyncCounter is
        // still 0 every (re)connect buffers events awaiting initial
        // sync, then upsertMessage downloads the history blob AND
        // resyncs all app-state collections — inside Baileys'
        // messageMutex. If that sync query times out (429, 2026-12-16)
        // rc.9's resync loop never exits, the mutex is held forever,
        // and fresh commands queue behind it: online, online-card echo
        // inbound, then silence with no [INBOUND] for .ping. The bot
        // keeps no chat history store, so never process history sync;
        // Baileys then goes straight Online and flushes the buffer.
        shouldSyncHistoryMessage: () => false,
        generateHighQualityLinkPreview: false,
        keepAliveIntervalMs: 20000,   // slightly longer to reduce keepalive noise
        connectTimeoutMs:   90000,    // 90s gives more time before 408
        defaultQueryTimeoutMs: 30000,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 3,
        getMessage: async (key) => _sentMsgCache.get(key?.id),
    })

    // Track for proper teardown — MUST be set before any listeners are added
    _activeConn   = conn
    global.conn   = conn
    _authKeys     = state.keys
    // Stop Baileys' internal app-state resync trigger: a server_sync
    // notification makes rc.9 resyncAppState() internally, which got
    // 429 rate-overlimit after restart, rolled back, stream-errored
    // (disconnect 500) and left the reconnected bot online but silent
    // with fresh commands queued behind the same notification
    // (2026-12-16). The bot consumes no app state; ack-and-drop
    // server_sync, forward all other notifications untouched. See
    // Library/lib/server-sync-guard.js.
    if (!installServerSyncGuard(conn, msg => console.log(chalk.yellow(msg)))) {
        console.log(chalk.yellow('[SYNC] server_sync guard not installed (no notification listener yet)'))
    }
    console.log('[SOCKET] socket created, waiting for connection.update')
    // Watchdog: restored session that never reaches open/close in 75s is a
    // stalled handshake — terminate and reconnect instead of sitting dead.
    setTimeout(() => {
        if (_activeConn === conn && !_isOnline) {
            console.log('[SOCKET] watchdog: no open in 75s, terminating and reconnecting')
            scheduleReconnect(3000)
        }
    }, 75000).unref?.()


    let pairingRequested = false

    conn.ev.on('connection.update', async (update) => {
        _lastConnActivityAt = Date.now()
        const { connection, lastDisconnect, qr, receivedPendingNotifications } = update
        if (connection) console.log(`[SOCKET] connection.update: ${connection}`)
        if (receivedPendingNotifications) {
            console.log(`[SOCKET] pending notifications received accountSyncCounter=${state.creds?.accountSyncCounter || 0}`)
        }
        if (connection === 'open') _isOnline = true
        if (connection === 'close') _isOnline = false

        if (qr && phoneNumber && !pairingRequested) {
            pairingRequested = true
            beraLog.sys('Requesting pairing code...')
            try {
                const code = await conn.requestPairingCode(phoneNumber)
                showPairingCode(code)
            } catch (e) {
                beraLog.err(`Pairing code failed: ${e.message}`)
                beraLog.warn('Retrying in 10s — keep WhatsApp open on link screen')
                setTimeout(async () => {
                    try {
                        const code = await conn.requestPairingCode(phoneNumber)
                        showPairingCode(code)
                    } catch (e2) {
                        beraLog.err(`Pairing retry failed: ${e2.message}`)
                    }
                }, 10000)
            }
        }

        if (connection === 'close') {
            const err        = lastDisconnect?.error
            const statusCode = err instanceof Boom ? err.output.statusCode : null
            console.log(chalk.red(`[BOT] Disconnected — code: ${statusCode}`))
            if (statusCode === DisconnectReason.loggedOut) {
                beraLog.err('Logged out — clearing session and restarting in 3s...')
                fs.rmSync(SESSION_DIR, { recursive: true, force: true })
                fs.mkdirSync(SESSION_DIR, { recursive: true })
                scheduleReconnect(3000)
                return
            }
            if (statusCode === 515) {
                beraLog.warn('WA requested restart — reconnecting in 8s...')
                scheduleReconnect(8000)
                return
            }
            if (statusCode === 408) {
                pairingRequested = false
                beraLog.warn(state.creds?.registered
                    ? 'Connection timed out — reconnecting in 6s...'
                    : 'Pairing timed out — new code in 6s...')
                scheduleReconnect(6000)
                return
            }
            beraLog.warn('Reconnecting in 5s...')
            scheduleReconnect(5000)
        }

        if (connection === 'open') {
            if (fs.existsSync(PHONE_FILE)) fs.unlinkSync(PHONE_FILE)
            if (!global.botReadyAt) global.botReadyAt = Math.floor(Date.now() / 1000)
            const botJid = jidNormalizedUser(conn.user?.id || '')
            beraLog.divider()
            beraLog.sys(`✅  Online as ${conn.user?.name || 'Bera AI'}  (${botJid})`)
            beraLog.sys(`🤖  ${config.botName} is armed and ready`)
            beraLog.divider()
            startReminderLoop(conn)
            // Scheduled group promos: re-arm on every (re)connect so the
            // loop holds the live socket; overdue promos fire immediately.
            try {
                const { startScheduledPromoLoop } = require('../Library/actions/scheduled-promo')
                startScheduledPromoLoop(conn)
            } catch (e) { console.error('[PROMO] Promo loop failed to start:', e.message) }
            startBioLoop(conn)
            ;(async () => {
                try {
                    const keyId = state.creds?.myAppStateKeyId
                    if (state.creds?.registered && keyId) {
                        const found = await state.keys.get('app-state-sync-key', [keyId])
                        if (found?.[keyId] == null) _appStateKeyRecovery.noteMissing(keyId)
                        else console.log('[SYNC-KEY] App-state sync key present in restored session')
                    } else if (state.creds?.registered) {
                        console.log('[SYNC-KEY] Registered session has no myAppStateKeyId yet')
                    }
                } catch {}
                try { await conn.sendPresenceUpdate('available') } catch {}
            })()
            // ── Set global._conn so monitor alerts can reach WhatsApp ────────
            global._conn = conn

            // ── Auto-create workspace directory on startup ────────────────
            try {
                const _wspath = require('path').join(process.cwd(), 'workspace')
                require('fs').mkdirSync(_wspath, { recursive: true })
            } catch {}

            // ── Restore persistent server monitor if it was enabled ────────
            try {
                const monitorEnabled = global.db?.data?.settings?.monitorEnabled
                const monitorChat    = global.db?.data?.settings?.monitorChat
                if (monitorEnabled && monitorChat) {
                    const { init: initMon } = require('../Library/lib/monitor')
                    initMon(conn)
                    console.log(chalk.green('[BOT] 📊 Server monitor restored'))
                }
            } catch (me) { console.log(chalk.yellow('[BOT] Monitor restore skipped:', me.message)) }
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
        }
    })

    conn.ev.on('creds.update', saveCreds)
    // History sync is disabled (shouldSyncHistoryMessage above); if a
    // history set still arrives, log counts only — messages absorbed
    // into a history set never reach messages.upsert, so this line is
    // the tell for that loss path. Content stays out of the log.
    conn.ev.on('messaging-history.set', ({ chats, contacts, messages, syncType }) => {
        console.log(`[HISTORY] set syncType=${syncType} chats=${chats?.length || 0} contacts=${contacts?.length || 0} messages=${messages?.length || 0}`)
    })
    conn.ev.on('creds.update', update => {
        if (update?.myAppStateKeyId) {
            _appStateKeyRecovery.keyArrived(update.myAppStateKeyId).catch(() => {})
        }
    })

    // ── Patch sendMessage to log outgoing messages ────────────────────────
    const _origSend = conn.sendMessage.bind(conn)
    conn.sendMessage = async (jid, content, opts) => {
        try {
            if (!content?.react && !content?.delete) {
                const preview = content?.text
                    ? content.text.slice(0, 90).replace(/\n/g, ' ')
                    : content?.image  ? '📷 [image]'
                    : content?.audio  ? '🎵 [audio]'
                    : content?.video  ? '🎬 [video]'
                    : content?.sticker ? '🎴 [sticker]'
                    : content?.document ? '📄 [document]'
                    : '[media]'
                if (!global.jidPhoneMap) global.jidPhoneMap = {}
                const to = jid.endsWith('@g.us')
                    ? 'grp:' + jid.split('@')[0].slice(-6)
                    : jid.endsWith('@lid')
                    ? (global.jidPhoneMap[jid] ? '+' + global.jidPhoneMap[jid] : 'lid:' + jid.split('@')[0].slice(-10))
                    : '+' + jid.replace('@s.whatsapp.net', '').replace(/@.*/, '')
                beraLog.sent(to, preview)
            }
        } catch {}
        const sent = await _origSend(jid, content, opts)
        try {
            if (sent?.key?.id && sent?.message) {
                _sentMsgCache.set(sent.key.id, sent.message)
                if (_sentMsgCache.size > 500) _sentMsgCache.delete(_sentMsgCache.keys().next().value)
            }
        } catch {}
        return sent
    }

    conn.ev.on('messages.upsert', async ({ messages, type }) => {
        // Any inbound traffic proves the socket is alive — stamp the
        // watchdog's activity clock (it otherwise only ticks on
        // connection.update, which is what made a half-open socket
        // invisible to it) and clear any probe suspicion.
        _lastConnActivityAt = Date.now()
        // 'notify' batches are processed whole, exactly as before. The
        // owner's own phone messages (self-chat, incl. voice notes) arrive
        // as 'append' instead — process only the fresh fromMe ones and
        // drop the rest of the batch, so history sync never replays old
        // messages. See Library/lib/upsert-filter.js for the full why.
        if (type !== 'notify' && type !== 'append') return
        for (const msg of messages) {
            // Auto status view/like FIRST: statuses often arrive in
            // 'append' batches, which the upsert filter below drops for
            // non-fromMe messages — that silently ate most statuses.
            // Default ON (Library/lib/bot-settings.js), .autostatusview
            // on/off controls it. See Library/lib/status-view.js.
            if (msg.key?.remoteJid === 'status@broadcast') {
                const { handleStatusMessage } = require('../Library/lib/status-view')
                await handleStatusMessage(conn, msg, global.db?.data || {}).catch(e =>
                    console.log('[STATUS] handler error:', e?.message || e))
                continue
            }
            // Diagnostic: every inbound upsert is logged with its fate, so
            // "online but silent" is distinguishable from "nothing arrived"
            // (self-chat fromMe messages were previously invisible here).
            const _ageS = msg?.messageTimestamp
                ? Math.round(Date.now() / 1000 - Number(msg.messageTimestamp?.toNumber ? msg.messageTimestamp.toNumber() : msg.messageTimestamp))
                : -1
            const _jidKind = String(msg.key?.remoteJid || '').split('@')[1] || '?'
            // Preview only the owner's own text (self-chat diagnosis);
            // other people's message content stays out of the log.
            const { extractMessageText, messageContentType } = require('../Library/lib/message-content')
            const _mtype = messageContentType(msg.message)
            const _preview = msg.key?.fromMe
                ? JSON.stringify(extractMessageText(msg.message).slice(0, 40))
                : '""'
            // Decrypt failures = CIPHERTEXT stubs, no body. Log loudly:
            // silent stubs looked like "nothing arrived" (2026-12-16).
            if (!msg.message && msg.messageStubType) {
                console.log(`[INBOUND] decrypt-stub type=${type} jid=${_jidKind} stub=${msg.messageStubType} params=${JSON.stringify(msg.messageStubParameters || []).slice(0, 120)}`)
                continue
            }
            if (!shouldProcessUpsertMessage(type, msg)) {
                console.log(`[INBOUND] dropped type=${type} fromMe=${!!msg.key?.fromMe} jid=${_jidKind} mtype=${_mtype} age=${_ageS}s hasMsg=${!!msg.message} text=${_preview}`)
                continue
            }
            console.log(`[INBOUND] type=${type} fromMe=${!!msg.key?.fromMe} jid=${_jidKind} mtype=${_mtype} age=${_ageS}s hasMsg=${!!msg.message} text=${_preview}`)
            // Protocol artifacts (history-sync notices, app-state key shares,
            // revoke/edit notices) carry no user text; they only produced
            // empty-text fromMe-guard noise in the handler.
            if (_mtype === 'protocolMessage' || _mtype === 'senderKeyDistributionMessage') continue
            // ── Log incoming messages ─────────────────────────────────────
            try {
                if (!msg.key?.fromMe) {
                    const M = msg.message
                    const mtype = M ? Object.keys(M).find(k => k !== 'messageContextInfo') : ''
                    const text = M?.[mtype]?.text || M?.[mtype]?.caption
                        || (mtype === 'conversation' ? M.conversation : '')
                        || (mtype?.includes('image') ? '📷 [image]' : '')
                        || (mtype?.includes('video') ? '🎬 [video]' : '')
                        || (mtype?.includes('audio') ? '🎵 [audio]' : '')
                        || (mtype?.includes('sticker') ? '🎴 [sticker]' : '')
                        || (mtype?.includes('document') ? '📄 [document]' : '')
                        || '[message]'
                    if (!global.jidPhoneMap) global.jidPhoneMap = {}
                    const _rawJid = (msg.key?.participant || msg.key?.remoteJid || '')
                    // Cache real phone numbers as we see them
                    if (_rawJid.endsWith('@s.whatsapp.net')) {
                        global.jidPhoneMap[_rawJid] = _rawJid.split('@')[0]
                    }
                    const from = msg.key?.remoteJid?.endsWith('@g.us')
                        ? 'grp:' + msg.key.remoteJid.split('@')[0].slice(-6)
                        : _rawJid.endsWith('@lid')
                        ? (global.jidPhoneMap[_rawJid] ? '+' + global.jidPhoneMap[_rawJid] : 'lid:' + _rawJid.split('@')[0].slice(-10))
                        : '+' + _rawJid.replace('@s.whatsapp.net', '').replace(/@.*/, '')
                    beraLog.recv(from, msg.pushName || '', text.replace(/\n/g, ' '))
                }
            } catch {}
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
    // Guarded by the ANTI_CALL toggle (Library/lib/bot-settings.js); the
    // legacy lowercase settings.anticall key is honoured as a fallback.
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

    return conn
}

process.once('SIGINT', () => process.exit(0))
process.once('SIGTERM', () => process.exit(0))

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
    setTimeout(startBot, 10000)
})
