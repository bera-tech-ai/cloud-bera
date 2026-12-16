'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const startSrc = fs.readFileSync(
    path.join(__dirname, '..', 'Connection', 'start.js'), 'utf8')

// Regression (2026-12-16, both VPS bots): online + online-card echo
// inbound, fresh .ping never reached messages.upsert. syncFullHistory
// false does not stop Baileys rc.9 history sync — its default
// shouldSyncHistoryMessage accepts RECENT, so a session with
// accountSyncCounter 0 buffers awaiting initial sync and then runs
// history download + full app-state resync inside messageMutex; a
// timed-out sync query (429) makes rc.9's resync loop never exit and
// every fresh message queues behind the mutex forever.
test('socket disables history sync processing, not just full history', () => {
    assert.match(startSrc, /syncFullHistory:\s*false/)
    assert.match(startSrc, /shouldSyncHistoryMessage:\s*\(\)\s*=>\s*false/)
})

test('history sets and pending notifications are logged for diagnosis', () => {
    assert.match(startSrc, /messaging-history\.set/)
    assert.match(startSrc, /receivedPendingNotifications/)
    assert.match(startSrc, /accountSyncCounter/)
})
