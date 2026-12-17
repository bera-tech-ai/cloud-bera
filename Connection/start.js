// Connection copied EXACTLY from the working bera-ai bot
// (bera-tech-ai/bera-ai Connection/start.js, approved by Bera 2026-12-16):
// socket options, plain file auth, silent logger, pairing flow and
// reconnect delays are verbatim. The only cloud-bera hooks kept are
// outside the socket: BERA_SESSION_DIR (Railway volume), env-settings
// seeding, pending-confirmation restore, persistent reminders/cron,
// scheduled promos, monitor restore, fresh-append self-chat routing,
// status view/like, and toggle-aware autobio/anti-call.
try { require('../setenv') } catch (_) { /* setenv.js is optional — env vars may be injected by host */ }

const http = require('http')

const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    jidNormalizedUser
} = require('@lordeagle21/baileys')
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
const config = require('../Config')

let SESSION_DIR = path.resolve(process.env.BERA_SESSION_DIR || config.sessionDir || './session')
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
const PHONE_FILE  = path.join(SESSION_DIR, '.phone')
const logger      = pino({ level: 'silent' })

if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true })

// ── Socket lifecycle tracking — prevents dual-socket crypto conflicts ──────
let _activeConn    = null
let _reconnecting  = false
let _bannerShown   = false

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

// ── Suppress libsignal-protocol session dump noise ────────────────────────
// The Signal Protocol library logs full session objects (key buffers,
// chain data, etc.) on every session rotation. This is completely normal
// behaviour but floods the logs with thousands of useless lines.
// We intercept console.log/warn/error and silently drop these lines.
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

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
    const { version } = await fetchLatestWaWebVersion()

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
        generateHighQualityLinkPreview: false,
        keepAliveIntervalMs: 20000,   // slightly longer to reduce keepalive noise
        connectTimeoutMs:   90000,    // 90s gives more time before 408
        defaultQueryTimeoutMs: 30000,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 3,
        // LordEagle Baileys auto-reconnects by default; disable it so our own
        // single-socket reconnect/watchdog path remains the only controller.
        autoReconnect: false,
        maxReconnectAttempts: 0,
    })

    // Track for proper teardown — MUST be set before any listeners are added
    _activeConn   = conn
    global.conn   = conn

    let pairingRequested = false

    conn.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update

        if (qr && phoneNumber && !pairingRequested) {
            pairingRequested = true
            console.log(chalk.yellow('[BOT] Requesting pairing code...'))
            try {
                const code = await conn.requestPairingCode(phoneNumber)
                showPairingCode(code)
            } catch (e) {
                console.log(chalk.red(`[BOT] Pairing code request failed: ${e.message}`))
                console.log(chalk.yellow('[BOT] Retrying in 10s... (keep WhatsApp open on link screen)'))
                setTimeout(async () => {
                    try {
                        const code = await conn.requestPairingCode(phoneNumber)
                        showPairingCode(code)
                    } catch (e2) {
                        console.log(chalk.red(`[BOT] Retry failed: ${e2.message}`))
                    }
                }, 10000)
            }
        }

        if (connection === 'close') {
            const err        = lastDisconnect?.error
            const statusCode = err instanceof Boom ? err.output.statusCode : null

            console.log(chalk.red(`[BOT] Disconnected — code: ${statusCode}`))

            // ── 401: Logged out — clear session, start fresh ─────────────
            if (statusCode === DisconnectReason.loggedOut) {
                console.log(chalk.red('[BOT] Logged out. Clearing session...'))
                fs.rmSync(SESSION_DIR, { recursive: true, force: true })
                fs.mkdirSync(SESSION_DIR, { recursive: true })
                console.log(chalk.yellow('[BOT] Session cleared. Restarting in 3s...'))
                scheduleReconnect(3000)
                return
            }

            // ── 515: restartRequired — clean reconnect, longer delay ──────
            // This is WhatsApp telling us to restart the stream. We MUST
            // close the current socket fully before opening a new one or
            // the next connection will get the crypto error.
            if (statusCode === 515) {
                console.log(chalk.yellow('[BOT] Restart required by WhatsApp — reconnecting in 8s...'))
                scheduleReconnect(8000)
                return
            }

            // ── 408: connectionTimedOut ────────────────────────────────────
            if (statusCode === 408) {
                pairingRequested = false
                if (state.creds?.registered) {
                    console.log(chalk.yellow('[BOT] Connection timed out — reconnecting in 6s...'))
                } else {
                    console.log(chalk.yellow('[BOT] Pairing timed out — requesting new code in 6s...'))
                }
                scheduleReconnect(6000)
                return
            }

            // ── All other codes — reconnect ───────────────────────────────
            console.log(chalk.yellow('[BOT] Reconnecting in 5s...'))
            scheduleReconnect(5000)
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
        }
    })

    conn.ev.on('creds.update', saveCreds)

    conn.ev.on('messages.upsert', async ({ messages, type }) => {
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

    return conn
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
    setTimeout(startBot, 10000)
})
