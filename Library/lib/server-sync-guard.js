'use strict'

// Server-sync (app-state) notification guard.
//
// Baileys rc.9 handles a `server_sync` notification by internally
// calling resyncAppState([collection]) (Socket/messages-recv.js
// processNotification). That trigger is inside Baileys: overriding
// conn.resyncAppState does not stop it, and there is no config flag
// to disable app-state sync (unlike shouldSyncHistoryMessage for
// history sync, PR #109).
//
// On 2026-12-16, after a restart, that internal resync query got
// WhatsApp 429 "rate-overlimit", the sync transaction rolled back
// (500), the stream errored out and disconnected (code 500), and on
// reconnect the bot came online but fresh commands never arrived:
// the pending server_sync notification sits in Baileys' sequential
// offline-node queue ahead of fresh messages, and every reconnect
// re-ran the same rate-limited resync. Online + heartbeat, online
// card echo inbound, then silence.
//
// The bot keeps no app-state/chat store and listens to no
// chats.update/contacts events, so app-state mutations (archive,
// mute, pin, star, read state from the phone) have no consumer
// here — same reasoning as disabling history sync. The working
// bera-ai bot likewise never consumes app state; it escapes this
// only because its long-lived session rarely gets a server_sync
// burst while rate-limited. chatModify (pinchat etc.) resyncs its
// own collection on demand before patching, so dropping the
// unsolicited notification does not break those commands.
//
// So: intercept Baileys' CB:notification listener, ack-and-drop
// server_sync nodes (ack so the server does not redeliver them on
// every reconnect), and forward every other notification to the
// original Baileys handler untouched.

const isServerSyncNotification = node =>
    node?.tag === 'notification' && node?.attrs?.type === 'server_sync'

const serverSyncCollection = node => {
    const child = Array.isArray(node?.content)
        ? node.content.find(c => c?.tag === 'collection')
        : null
    return child?.attrs?.name || 'unknown'
}

// Mirrors Baileys' buildAckStanza (Utils/stanza-ack.js) for a
// notification node, so the server treats it as handled.
const buildNotificationAck = node => {
    const attrs = node?.attrs || {}
    const stanza = {
        tag: 'ack',
        attrs: {
            id: attrs.id,
            to: attrs.from,
            class: node?.tag || 'notification'
        }
    }
    if (attrs.participant) stanza.attrs.participant = attrs.participant
    if (attrs.recipient) stanza.attrs.recipient = attrs.recipient
    if (attrs.type) stanza.attrs.type = attrs.type
    return stanza
}

const installServerSyncGuard = (conn, log = () => {}) => {
    const ws = conn?.ws
    if (!ws || typeof ws.listeners !== 'function' ||
        typeof ws.removeAllListeners !== 'function' ||
        typeof ws.on !== 'function') return false
    if (ws.__beraServerSyncGuard) return true

    const originals = ws.listeners('CB:notification')
    if (!originals.length) return false

    ws.removeAllListeners('CB:notification')
    ws.on('CB:notification', async node => {
        if (isServerSyncNotification(node)) {
            log(`[SYNC] Dropped server_sync notification (${serverSyncCollection(node)}) — app-state resync disabled, acking`)
            try {
                if (typeof conn.sendNode === 'function') {
                    await conn.sendNode(buildNotificationAck(node))
                }
            } catch {}
            return
        }
        for (const handler of originals) {
            await handler(node)
        }
    })
    ws.__beraServerSyncGuard = true
    return true
}

module.exports = { isServerSyncNotification, serverSyncCollection, buildNotificationAck, installServerSyncGuard }
