try { require('../setenv') } catch (_) { /* setenv.js is optional — env vars may be injected by host */ }

const http = require('http')

const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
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
const {
    initDb,
    saveSession,
    acquireSessionLease,
    heartbeatSessionLease,
    releaseSessionLease
} = require('../Database')
const { handleMessage, handleGroupEvents, handleAntiDelete, handleAntiEdit } = require('../Handler')
const { heartbeatSessionLeaseWithRetry } = require('../Library/lib/session-lease')
const { shouldProcessUpsertMessage } = require('../Library/lib/upsert-filter')
const { createAppStateKeyRecovery } = require('../Library/lib/app-state-key-recovery')
const config = require('../Config')

let SESSION_DIR = path.resolve(process.env.BERA_SESSION_DIR || config.sessionDir || './session')
// Baileys logger: 'silent' hid decrypt failures (Bad MAC / no session),
// making "online but receiving nothing" undiagnosable (2026-12-09).
// Default warn so crypto/delivery failures surface; BERA_WA_LOG_LEVEL
// overrides (silent|error|warn|info|debug).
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
let _starting      = false
let _disconnectStreak = 0
let _bannerShown   = false
let _sessionLeaseId = null
let _sessionLeaseTimer = null
let _sessionLeaseHeld = false
let _shutdownStarted = false
let _isOnline          = false
let _lastConnActivityAt = Date.now()
let _watchdogTimer     = null
let _probeFailures     = 0
let _lastProbeAt       = 0
let _probeInFlight     = false
let _authKeys          = null

// If the phone never shares the app-state sync key after pairing, every
// sync collection parks on "failed to find key ... to decode mutation"
// and nothing asks again. This recovery requests the key from the phone
// (APP_STATE_SYNC_KEY_REQUEST) and resyncs when it arrives.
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

const databaseAuthEnabled = () => /^(1|true|yes)$/i.test(process.env.BERA_DB_AUTH_STATE || '')
const databaseLeaseEnabled = () => /^(1|true|yes)$/i.test(process.env.BERA_DB_SESSION_LEASE || '')

const scheduleReconnect = (delayMs = 5000) => {
    if (_reconnecting || _starting || _shutdownStarted) return
    _reconnecting = true
    setTimeout(async () => {
        _reconnecting = false
        await closeActiveConn()
        runStartBot()
    }, delayMs)
}

// Single entry point for (re)starting the socket. _starting stays true
// until startBot settles so the watchdog cannot launch a second,
// concurrent startBot (dual sockets = crypto conflicts) while a slow
// start (DB init, version fetch) is still in flight. A start that
// hangs outright is worse than a crash: after START_TIMEOUT_MS the
// process exits and the supervisor (systemd Restart=always / BeraHost)
// revives it cleanly instead of the bot sitting offline-but-alive.
const START_TIMEOUT_MS = 150000
const runStartBot = () => {
    if (_starting || _shutdownStarted) return
    _starting = true
    const hangTimer = setTimeout(() => {
        console.error(`[FATAL] startBot did not settle within ${START_TIMEOUT_MS / 1000}s — exiting for supervisor restart`)
        process.exit(1)
    }, START_TIMEOUT_MS)
    hangTimer.unref?.()
    startBot()
        .catch(e => {
            console.error('[FATAL]', e.message)
            // Never let the retry chain die: a failed start (e.g. the
            // database briefly unreachable during a network hiccup)
            // schedules another attempt instead of leaving the bot
            // offline until a manual restart.
            _starting = false
            clearTimeout(hangTimer)
            scheduleReconnect(15000)
            return
        })
        .finally(() => {
            _starting = false
            clearTimeout(hangTimer)
        })
}

// ── Connection watchdog ─────────────────────────────────────────────────────
// Polls the pure decision in Library/lib/reconnect-watchdog.js every
// 30s and acts on it: 'reconnect' forces a reconnect; 'probe' actively
// checks a socket that claims to be online but has been silent — the
// half-open case that stalled the bot on 2026-11-27 ~09:32 EAT, where
// no 'close' ever fired, _isOnline stayed true, and the old decision
// ("online → never reconnect") could not see the failure. A failed
// probe is only a suspicion; two in a row force the reconnect, and a
// successful probe counts as activity, so a healthy-but-quiet bot is
// probed once per silence window and otherwise left alone. Started
// once, from startBot.
const ensureConnectionWatchdog = () => {
    if (_watchdogTimer) return
    const { watchdogAction, probeSocket } = require('../Library/lib/reconnect-watchdog')
    _watchdogTimer = setInterval(async () => {
        try {
            const action = watchdogAction({ isOnline: _isOnline, reconnecting: _reconnecting || _starting, shuttingDown: _shutdownStarted, lastActivityAt: _lastConnActivityAt, probeFailures: _probeFailures, lastProbeAt: _lastProbeAt, now: Date.now() })
            if (action === 'reconnect') {
                console.warn('[WATCHDOG] Connection is dead or unreachable — forcing a reconnect')
                _lastConnActivityAt = Date.now()
                _probeFailures = 0
                scheduleReconnect(1000)
            } else if (action === 'probe' && !_probeInFlight) {
                _probeInFlight = true
                _lastProbeAt = Date.now()
                const alive = await probeSocket(_activeConn)
                _probeInFlight = false
                if (alive) {
                    _probeFailures = 0
                    _lastConnActivityAt = Date.now()
                } else {
                    _probeFailures += 1
                    console.warn(`[WATCHDOG] Liveness probe failed (${_probeFailures}) — a second failure will force a reconnect`)
                }
            }
        } catch {}
    }, 30000)
    _watchdogTimer.unref?.()
}

// ── Suppress all internal crypto / pre-key / baileys noise ───────────────
// Filters out Signal Protocol session dumps, pre-key uploads, key bundle
// exchanges and any other internal chatter that isn't useful at runtime.
const _noisePatterns = [
    // Signal Protocol session objects
    'Closing session:', 'Closing open session', 'Decrypted message with closed session',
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
    const s = String(args[0] || '').toLowerCase()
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
    ensureConnectionWatchdog()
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

    const authSessionId = process.env.BERA_AUTH_SESSION_ID || global.db.tenantId || 'whatsapp'
    if (global.db.provider === 'postgresql' && databaseLeaseEnabled()) {
        const lease = await acquireSessionLease(authSessionId)
        if (!lease.acquired) {
            beraLog.err(`Duplicate WhatsApp session blocked: ${authSessionId} is already active in another Bera process (lease heartbeat ${lease.heartbeatAgeSeconds ?? '?'}s ago, TTL ${lease.ttlSeconds}s).`)
            beraLog.warn('Stop the other deployment or use a different BERA_TENANT_ID (or BERA_AUTH_SESSION_ID) before starting this bot.')
            process.exitCode = 1
            setTimeout(() => process.exit(1), 250)
            return null
        }

        _sessionLeaseId = authSessionId
        _sessionLeaseHeld = true
        if (!_sessionLeaseTimer) {
            const intervalMs = Math.max(10000, Math.floor((lease.ttlSeconds * 1000) / 3))
            // Retries can outlast one interval (max ~31s of backoff vs a
            // 30s interval at the default 90s TTL): never run two
            // heartbeats concurrently — skip a tick while one is in flight.
            let leaseHeartbeatInFlight = false
            _sessionLeaseTimer = setInterval(async () => {
                if (leaseHeartbeatInFlight) return
                leaseHeartbeatInFlight = true
                try {
                    const result = await heartbeatSessionLeaseWithRetry(
                        () => heartbeatSessionLease(_sessionLeaseId)
                    )
                    if (result.outcome === 'alive') return
                    if (result.outcome === 'transient') {
                        // Transient DB/network failure (e.g. a heartbeat
                        // query timeout): the lease is NOT proven lost, so
                        // keep the timer running and try again next
                        // interval instead of killing a healthy bot.
                        // Exiting here looped the platform's auto-restart
                        // into WhatsApp 429s (deployment 4, 2026-12-11).
                        beraLog.warn(`Session lease heartbeat failed after ${result.attempts} attempts: ${result.error?.message}. Keeping the bot alive; will retry next interval.`)
                        return
                    }
                    beraLog.err(`Lost database lease for WhatsApp session ${_sessionLeaseId}; stopping to prevent error 440.`)
                    clearInterval(_sessionLeaseTimer)
                    _sessionLeaseTimer = null
                    process.exit(1)
                } finally {
                    leaseHeartbeatInFlight = false
                }
            }, intervalMs)
            _sessionLeaseTimer.unref?.()
        }
    }

    saveSession('whatsapp', { status: 'starting', sessionDir: SESSION_DIR, databaseProvider: global.db.provider, startedAt: Date.now() })

    const fileAuthState = await useMultiFileAuthState(SESSION_DIR)
    let { state, saveCreds } = fileAuthState
    let clearAuthState = null
    if (global.db.provider === 'postgresql' && databaseAuthEnabled()) {
        const { createPostgresAuthState } = require('../Library/lib/postgres-auth-state')
        const postgresAuthState = await createPostgresAuthState({
            pool: global.db.pool,
            sessionId: process.env.BERA_AUTH_SESSION_ID || 'whatsapp',
            encryptionKey: process.env.BERA_SESSION_ENCRYPTION_KEY,
            // Phase 4: same explicit schema as bera_state — the auth table
            // must live next to the tenant rows, not in public.
            schema: global.db.dbSchema,
            onMissingAppStateKey: id => _appStateKeyRecovery.noteMissing(id),
            legacyState: {
                creds: state.creds,
                keys: state.keys,
                saveCreds
            }
        })
        state = postgresAuthState.state
        saveCreds = postgresAuthState.saveCreds
        clearAuthState = postgresAuthState.clear
        console.log(chalk.green(`[DB] Encrypted WhatsApp auth state enabled (session: ${postgresAuthState.sessionId})`))
        // Boot check: warn now if the restored session is missing key types
        // (deployment 4 died minutes after boot on a missing app-state-sync
        // key) instead of failing later inside Baileys sync.
        try { await postgresAuthState.verifyAuthState() } catch (error) {
            console.warn(`[DB] WhatsApp auth check failed: ${error.message}`)
        }
    } else if (global.db.provider === 'postgresql') {
        console.log(chalk.gray('[DB] WhatsApp auth state uses local session files (BERA_DB_AUTH_STATE is disabled)'))
    }
    // WhatsApp rejects the Baileys-repo version once it goes stale
    // (connection closed with HTTP 405) — ask WhatsApp Web for the
    // live version first and fall back to the Baileys version.
    let version
    try {
        version = (await fetchLatestWaWebVersion({})).version
    } catch (_) {
        version = (await fetchLatestBaileysVersion()).version
    }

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

    // ── WhatsApp socket via the runtime egress proxy ──────────────────────
    // Baileys' websocket connects directly by default, and direct wss
    // stalls from a systemd service on this host (outbound 443 is
    // intercepted; the handshake never completes — verified 2026-11-24:
    // a raw ws timed out in 12s under systemd but opened instantly from
    // a shell, while the same socket via a proxy agent opened in <1s).
    // Route the socket through the egress proxy instead. The proxy URL
    // comes from env (plain URL, no credentials stored here).
    let waAgent = null
    try {
        const { HttpsProxyAgent } = require('https-proxy-agent')
        const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || 'http://hatch-egress-proxy:3128'
        if (proxyUrl) waAgent = new HttpsProxyAgent(proxyUrl)
    } catch (e) {
        console.log(chalk.yellow(`[BOT] Proxy agent unavailable, direct socket: ${e.message}`))
    }

    _authKeys = state.keys
    const conn = makeWASocket({
        version,
        logger,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        agent: waAgent,
        printQRInTerminal: false,
        browser: ['Ubuntu', 'Chrome', '22.0.0'],
        markOnlineOnConnect: true,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        keepAliveIntervalMs: 20000,   // slightly longer to reduce keepalive noise
        connectTimeoutMs:   90000,    // 90s gives more time before 408
        defaultQueryTimeoutMs: 30000,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 5,
        // Bad MAC / no-matching-session on the owner's own LID (2026-12-14):
        // let Baileys delete and recreate a broken Signal session on retry
        // instead of failing decrypt forever.
        enableAutoSessionRecreation: true,
    })

    // Track for proper teardown — MUST be set before any listeners are added
    _activeConn   = conn
    global.conn   = conn

    // ── Event-buffer safety flush + heartbeat (2026-12-14) ──────────────
    // Live symptom: online + sync resynced, but fresh messages never
    // arrived as 'notify' — they only surfaced as 'append' history replay
    // after a restart, minutes old. Baileys buffers events during
    // initial/offline sync and flushes on completion; if that completion
    // signal is missed, events sit buffered indefinitely (only the 30s
    // buffer-timeout auto-flush releases them, and it stops firing).
    // A periodic flush is a no-op when not buffering, so run one every
    // 15s and log when it actually releases something. The 60s heartbeat
    // proves the process itself is alive in the log — gaps in heartbeat
    // timestamps mean the host froze the process (Cloud Run throttling),
    // which no socket config can fix.
    if (!global._beraFlushTimer) {
        let _hbTick = 0
        global._beraFlushTimer = setInterval(() => {
            try {
                const c = _activeConn
                if (!c) return
                if (c.ev?.isBuffering?.()) {
                    const flushed = c.ev.flush()
                    console.log(`[BUFFER] safety flush released buffered events: ${flushed}`)
                }
                _hbTick += 1
                if (_hbTick % 4 === 0) {
                    const ageS = _lastConnActivityAt ? Math.round((Date.now() - _lastConnActivityAt) / 1000) : -1
                    console.log(`[HEARTBEAT] online=${_isOnline} lastActivityAge=${ageS}s buffering=${!!c.ev?.isBuffering?.()}`)
                    if (_isOnline) c.sendPresenceUpdate?.('available').catch(() => {})
                }
            } catch {}
        }, 15000)
        global._beraFlushTimer.unref?.()
    }

    let pairingRequested = false

    conn.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update
        _lastConnActivityAt = Date.now()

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
            _isOnline = false
            const err        = lastDisconnect?.error
            const statusCode = err instanceof Boom ? err.output.statusCode : null
            saveSession('whatsapp', { status: 'disconnected', statusCode, sessionDir: SESSION_DIR, disconnectedAt: Date.now() })

            if (statusCode === DisconnectReason.loggedOut) {
                beraLog.err('Logged out — clearing session and restarting in 3s...')
                if (clearAuthState) {
                    try { await clearAuthState() } catch (e) { beraLog.err(`Could not clear PostgreSQL auth state: ${e.message}`) }
                }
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

            if (statusCode === 440) {
                // connectionReplaced: another process/session took over
                // this linked device. Reconnecting every 5s just fights
                // it (the repeated-pairing-code loop seen when two
                // deployments ran the same number). Back off hard and
                // say so; the DB session lease prevents this when both
                // deployments share a session id and have it enabled.
                _disconnectStreak += 1
                const delayMs = Math.min(300000, 60000 * _disconnectStreak)
                beraLog.err(`Session replaced by another instance (440) — backing off ${Math.round(delayMs / 1000)}s. Stop the other deployment on this number.`)
                scheduleReconnect(delayMs)
                return
            }

            _disconnectStreak += 1
            const backoffMs = Math.min(60000, 5000 * 2 ** Math.min(_disconnectStreak - 1, 4))
            beraLog.warn(`Disconnected (code: ${statusCode}) — reconnecting in ${Math.round(backoffMs / 1000)}s...`)
            scheduleReconnect(backoffMs)
        }

        if (connection === 'open') {
            _isOnline = true
            _disconnectStreak = 0
            if (fs.existsSync(PHONE_FILE)) fs.unlinkSync(PHONE_FILE)
            if (!global.botReadyAt) global.botReadyAt = Math.floor(Date.now() / 1000)
            const botJid = jidNormalizedUser(conn.user?.id || '')
            saveSession('whatsapp', { status: 'connected', jid: botJid, sessionDir: SESSION_DIR, connectedAt: Date.now() })
            beraLog.divider()
            beraLog.sys(`✅  Online as ${conn.user?.name || 'Bera AI'}  (${botJid})`)
            beraLog.sys(`🤖  ${config.botName} is armed and ready`)
            beraLog.divider()
            startReminderLoop(conn)
            startBioLoop(conn)
            // ── Inbound self-heal ────────────────────────────────────────
            // After re-pair/restarts WhatsApp sometimes stops fanning the
            // owner's self-chat messages out to this linked device while
            // outbound still works (2026-12-09). Announce presence, resync
            // app state and assert our own PN+LID sessions so the phone
            // and server refresh device/session state for this device.
            ;(async () => {
                // Registered but the app-state sync key never landed in
                // the store: ask the phone to share it (recovery retries
                // and resyncs on arrival) instead of parking forever.
                try {
                    const keyId = state.creds?.myAppStateKeyId
                    if (state.creds?.registered && keyId) {
                        const found = await state.keys.get('app-state-sync-key', [keyId])
                        if (found?.[keyId] == null) _appStateKeyRecovery.noteMissing(keyId)
                    }
                } catch {}
                try { await conn.sendPresenceUpdate('available') } catch {}
                try {
                    const own = [conn.user?.id, conn.user?.lid].filter(Boolean)
                    if (own.length) await conn.assertSessions(own, false)
                } catch (e) { console.log(chalk.yellow('[BOT] assertSessions skipped: ' + e.message)) }
                try {
                    await conn.resyncAppState(['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'], false)
                } catch (e) { console.log(chalk.yellow('[BOT] resyncAppState skipped: ' + e.message)) }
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
    conn.ev.on('creds.update', update => {
        // The phone shared the app-state sync key: Baileys stored it and
        // set myAppStateKeyId. Resync the collections that parked on it.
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
        return _origSend(jid, content, opts)
    }

    conn.ev.on('messages.upsert', async ({ messages, type }) => {
        // Any inbound traffic proves the socket is alive — stamp the
        // watchdog's activity clock (it otherwise only ticks on
        // connection.update, which is what made a half-open socket
        // invisible to it) and clear any probe suspicion.
        _lastConnActivityAt = Date.now()
        _probeFailures = 0
        // 'notify' batches are processed whole, exactly as before. The
        // owner's own phone messages (self-chat, incl. voice notes) arrive
        // as 'append' instead — process only the fresh fromMe ones and
        // drop the rest of the batch, so history sync never replays old
        // messages. See Library/lib/upsert-filter.js for the full why.
        if (type !== 'notify' && type !== 'append') return
        for (const msg of messages) {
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
            if (msg.key?.fromMe && !msg.message && _jidKind === 'lid') {
                console.log(`[INBOUND] dropped type=${type} fromMe=true jid=lid mtype=${_mtype} age=${_ageS}s hasMsg=false text=""`)
                const now = Date.now()
                if (!global._ownSessionClearAt || now - global._ownSessionClearAt > 600000) {
                    global._ownSessionClearAt = now
                    ;(async () => {
                        try {
                            const ids = {}
                            for (const j of [conn.user?.lid, conn.user?.id, msg.key.remoteJid].filter(Boolean)) {
                                const user = String(j).split('@')[0].split(':')[0]
                                ids[user] = null
                                ids[`${user}.0`] = null
                            }
                            await state.keys.set({ session: ids })
                            console.log('[SESSION] Cleared broken own LID/PN signal sessions; re-asserting')
                            const own = [conn.user?.id, conn.user?.lid].filter(Boolean)
                            if (own.length) await conn.assertSessions(own, true)
                        } catch (e) { console.log('[SESSION] own-session clear failed: ' + e.message) }
                    })()
                }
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
            // Auto status view (default ON — see Library/lib/bot-settings.js)
            if (msg.key?.remoteJid === 'status@broadcast') {
                const { getToggle } = require('../Library/lib/bot-settings')
                if (getToggle(global.db?.data || {}, 'autoStatusView')) {
                    conn.readMessages([msg.key]).catch(() => {})
                }
                continue
            }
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

const shutdown = async (code = 0) => {
    if (_shutdownStarted) return
    _shutdownStarted = true
    if (_sessionLeaseTimer) clearInterval(_sessionLeaseTimer)
    _sessionLeaseTimer = null
    try {
        if (_sessionLeaseHeld && _sessionLeaseId) await releaseSessionLease(_sessionLeaseId)
    } catch (error) {
        _origError(`[SESSION] Could not release lease: ${error.message}`)
    } finally {
        _sessionLeaseHeld = false
        process.exit(code)
    }
}

process.once('SIGINT', () => { shutdown(0).catch(() => process.exit(0)) })
process.once('SIGTERM', () => { shutdown(0).catch(() => process.exit(0)) })

// Minimal HTTP server required by Replit Autoscale deployments
const PORT = process.env.PORT || 3000
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('Bera AI Bot is running 🤖')
}).listen(PORT, '0.0.0.0', () => {
    console.log(chalk.gray(`[BOT] Health server listening on port ${PORT}`))
})

runStartBot()
