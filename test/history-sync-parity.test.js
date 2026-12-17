'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const startSrc = fs.readFileSync(
    path.join(__dirname, '..', 'Connection', 'start.js'), 'utf8')
const pkg = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'package.json'), 'utf8'))

// Regression history: PR #109's shouldSyncHistoryMessage: () => false on
// @whiskeysockets/baileys rc.9 left the bot online-but-silent after
// restart, so PR #112/#113 copied bera-ai exactly. That still failed
// (Bad MAC flood 2026-12-17). Bera then directed (2026-12-17): copy the
// connection exactly from his friend's working ainick bot
// (lordeagle-tech/ainick), connection part only. Ainick runs the
// @lordeagle21/baileys fork WITH shouldSyncHistoryMessage: () => false
// and works, so parity is now with ainick, not bera-ai.
test('proven ainick versions pinned: baileys fork 4.0.2 + libsignal 6.0.0', () => {
    assert.equal(pkg.dependencies['@lordeagle21/baileys'], '4.0.2')
    assert.equal(pkg.dependencies['libsignal'], '6.0.0')
    assert.equal(pkg.overrides['libsignal'], '6.0.0')
    assert.equal(pkg.overrides['sharp'], '$sharp')
})

test('socket options match ainick exactly', () => {
    assert.match(startSrc, /autoReconnect: false/)
    assert.match(startSrc, /browser: Browsers\.ubuntu\('Chrome'\)/)
    assert.match(startSrc, /pino\(\{ level: process\.env\.BAILEYS_LOG_LEVEL \|\| 'silent' \}\)/)
    assert.match(startSrc, /printQRInTerminal: false/)
    assert.match(startSrc, /syncFullHistory: false/)
    assert.match(startSrc, /markOnlineOnConnect: true/)
    assert.match(startSrc, /emitOwnEvents: true/)
    assert.match(startSrc, /PAIRING_CONNECT_TIMEOUT_MS \|\| 120000/)
    assert.match(startSrc, /defaultQueryTimeoutMs: 60000/)
    assert.match(startSrc, /keepAliveIntervalMs: 25000/)
    assert.match(startSrc, /retryRequestDelayMs: 2000/)
    assert.match(startSrc, /shouldSyncHistoryMessage: \(\) => false/)
    assert.match(startSrc, /getMessage: async/)
    assert.match(startSrc, /makeCacheableSignalKeyStore\(state\.keys, baileysLogger\)/)
    // Cloud-only socket extras removed
    assert.doesNotMatch(startSrc, /generateHighQualityLinkPreview|maxMsgRetryCount|maxReconnectAttempts/)
})

test('ainick pairing grace and reconnect rules', () => {
    assert.match(startSrc, /PAIRING_GRACE_MS \|\| 180000/)
    assert.match(startSrc, /isInPairingGrace\(\)/)
    // 440 conflict waits 45s instead of fighting the other instance
    assert.match(startSrc, /connectionReplaced/)
    assert.match(startSrc, /scheduleReconnect\(45000\)/)
    // 515 reconnects after 1.5s; 401 archives (never deletes) the session
    assert.match(startSrc, /scheduleReconnect\(1500\)/)
    assert.match(startSrc, /archiveDeadSession/)
    assert.match(startSrc, /session_dead_/)
    assert.doesNotMatch(startSrc, /rmSync\(SESSION_DIR/)
    // Exponential backoff 3s doubling capped 90s, attempts capped 6
    assert.match(startSrc, /Math\.min\(reconnectAttempts \+ 1, 6\)/)
    assert.match(startSrc, /Math\.min\(3000 \* Math\.pow\(2, reconnectAttempts - 1\), 90000\)/)
    // Single socket / single timer guards
    assert.match(startSrc, /connectInProgress/)
    assert.match(startSrc, /if \(shuttingDown \|\| reconnectTimer\) return/)
})

test('ainick presence keepalive, ping watchdog, clean shutdown', () => {
    assert.match(startSrc, /sendPresenceUpdate\('available'\)/)
    assert.match(startSrc, /WS_PING_INTERVAL_MS \|\| 45000/)
    assert.match(startSrc, /__missedPongs >= 2/)
    assert.match(startSrc, /beginShutdown\(\)/)
    assert.match(startSrc, /'SIGINT', 'SIGTERM'/)
})

test('session dir pinned repo-relative, BERA_SESSION_DIR still wins', () => {
    assert.match(startSrc, /path\.join\(REPO_ROOT, 'session'\)/)
    assert.match(startSrc, /BERA_SESSION_DIR/)
    assert.doesNotMatch(startSrc, /path\.resolve\('\.\/sessions'\)/)
})

test('cloud hooks kept outside the socket', () => {
    assert.match(startSrc, /applyBotImage\(conn, botJid\)/)
    assert.match(startSrc, /BERA AI — ONLINE/)
    assert.match(startSrc, /shouldProcessUpsertMessage/)
    assert.match(startSrc, /handleStatusMessage/)
    assert.match(startSrc, /startScheduledPromoLoop/)
    assert.match(startSrc, /startReminderLoop\(conn\)/)
    assert.match(startSrc, /startBioLoop\(conn\)/)
    // Bad MAC stays visible: noise filter must not hide decrypt failures
    assert.doesNotMatch(startSrc, /'Failed to decrypt message with any known session',/)
    assert.doesNotMatch(startSrc, /beraLog|\[INBOUND\]|accountSyncCounter/)
    assert.doesNotMatch(startSrc, /conn\.sendMessage = async/)
})
