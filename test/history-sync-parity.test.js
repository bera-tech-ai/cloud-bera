'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const startSrc = fs.readFileSync(
    path.join(__dirname, '..', 'Connection', 'start.js'), 'utf8')

// Regression (2026-12-16, after PR #111): bot online after restart,
// online-card append echo inbound, "timed out waiting for message",
// heartbeat — fresh self-chat .ping never reached messages.upsert.
// No server_sync/429 in logs, so the PR #111 guard never fired; the
// remaining socket divergence from the working bera-ai bot was
// PR #109's shouldSyncHistoryMessage: () => false. Baileys rc.9 warns
// disabling all sync prevents access to initial LID mappings and
// causes instability/session errors; accountSyncCounter also never
// increments, so every restart is a first connection and LID-addressed
// self-chat commands die below the handler. Fresh pair works (phone
// shares mappings at pairing), restart does not.
// Fix: exact bera-ai parity — syncFullHistory false, no
// shouldSyncHistoryMessage override (Baileys default accepts RECENT,
// initial sync completes once, counter increments, LID mappings are
// stored, later restarts go straight Online).
test('socket matches bera-ai history sync: full history off, no sync override', () => {
    assert.match(startSrc, /syncFullHistory:\s*false/)
    assert.doesNotMatch(startSrc, /shouldSyncHistoryMessage:\s*\(\)\s*=>\s*false/)
})

test('connection file is the exact bera-ai copy, cloud hooks only outside socket', () => {
    // Verbatim bera-ai pieces restored 2026-12-16 (Bera: copy exactly)
    assert.match(startSrc, /applyBotImage\(conn, botJid\)/)
    assert.match(startSrc, /BERA AI — ONLINE/)
    assert.match(startSrc, /scheduleReconnect\(8000\)/)
    // Cloud logging extras removed: no beraLog, no sendMessage patch,
    // no inbound fate logging, no socket diagnostics
    assert.doesNotMatch(startSrc, /beraLog|\[INBOUND\]|accountSyncCounter|receivedPendingNotifications/)
    assert.doesNotMatch(startSrc, /conn\.sendMessage = async/)
    // Minimal cloud hooks kept
    assert.match(startSrc, /shouldProcessUpsertMessage/)
    assert.match(startSrc, /handleStatusMessage/)
    assert.match(startSrc, /startScheduledPromoLoop/)
    assert.match(startSrc, /BERA_SESSION_DIR/)
})

test('connection copied exactly from bera-ai: no cloud socket extras', () => {
    assert.doesNotMatch(startSrc, /installServerSyncGuard|createAppStateKeyRecovery/)
    assert.doesNotMatch(startSrc, /getMessage:/)
    assert.doesNotMatch(startSrc, /ensureHeartbeatTimer|socket probe|ev\.flush\(\)/)
    assert.match(startSrc, /pino\(\{ level: 'silent' \}\)/)
    assert.match(startSrc, /browser: \['Ubuntu', 'Chrome', '22\.0\.0'\]/)
    assert.match(startSrc, /markOnlineOnConnect: true/)
})
