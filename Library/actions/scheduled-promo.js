'use strict'
/**
 * Scheduled natural-language group promos (owner only).
 *
 * "Agent send this promo to all my groups tomorrow 8am slowly" — with the
 * poster image attached (instruction as its caption, deal text after it),
 * replying to a poster, or text-only with the deal text after the
 * instruction. The agent command is stripped; what remains is sent to
 * every group exactly as typed (poster + caption, no card/header/footer),
 * paced, once per group.
 *
 * Flow: parse -> preview + single-use confirmation token (wa-actions
 * stage/consume, confirmed via ".wact confirm <token>") -> persisted in
 * global.db.data.scheduledPromos -> delivery loop fires at the scheduled
 * Africa/Nairobi time and reports sent/failed/skipped to the owner.
 *
 * Durability: scheduledPromos lives in the same db.data state that
 * Database/index.js persists to lowdb JSON + the Postgres bera_state
 * snapshot on every db.write() (the reminders pattern). The poster image
 * is stored base64 in the entry (size-guarded) so it survives a restart;
 * it is cleared once the promo finishes. Per-group progress
 * (sentGroups/failedGroups) is persisted after every group, so a restart
 * mid-blast resumes with the remaining groups and never re-sends to a
 * group already recorded as sent. Overdue promos (bot was down at fire
 * time) fire on the first tick after reconnect and the report says they
 * were late.
 *
 * Entry shape (db.scheduledPromos):
 *   { id, owner, chat, fireAt, caption, imageBase64, imageMimetype,
 *     paceMs, status, groups, sentGroups, failedGroups, skippedGroups,
 *     cancelRequested, createdAt, startedAt, finishedAt, lastError }
 *   status: 'scheduled' | 'sending' | 'done' | 'cancelled' | 'failed'
 *   failedGroups: [{ jid, error }]
 */
const { parseReminderTime, formatNairobi } = require('./reminders')
const { splitCaption, listGroups, DEFAULT_PACE_MS } = require('../xadon-pack/src/lib/broadcast')

const MAX_SCHEDULED_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_CAPTION_LENGTH = 10000
const SLOW_PACE_MS = 3000
const MIN_PACE_MS = DEFAULT_PACE_MS // never faster than the bossblast pace
const MAX_PACE_MS = 60000
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
const LATE_REPORT_MS = 5 * 60 * 1000

const getDb = () => (global.db && global.db.data ? global.db : null)

const getPromoList = (db) => {
    if (!Array.isArray(db.data.scheduledPromos)) db.data.scheduledPromos = []
    return db.data.scheduledPromos
}

const makeId = (list) => {
    let id
    do {
        id = 'promo-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    } while (list && list.some((p) => p && p.id === id))
    return id
}

// db.write() flushes lowdb JSON synchronously and returns the Postgres
// snapshot promise — awaiting it is what makes a save durable.
const writeDb = async (db) => { await db.write() }
const writeDbQuiet = (db) => {
    writeDb(db).catch((e) => console.error('[PROMO] db.write failed:', e.message))
}

const defaultPaceMs = () => {
    const env = Number(process.env.BERA_PROMO_PACE_MS)
    if (Number.isFinite(env) && env > 0) return clampPace(env)
    return 1500 // safer than the immediate bossblast pace by default
}
const clampPace = (ms) => Math.min(MAX_PACE_MS, Math.max(MIN_PACE_MS, Math.round(ms)))

// ── Natural-language parsing ────────────────────────────────────────────────

const TRIGGER_RE = /^\s*(?:please\s+)?(?:bera|agent)\b[,:]?\s+/i
const GROUPS_RE = /\b(?:to\s+)?all\s+(?:my\s+|the\s+)?groups?\b/i
const VERB_RE = /\b(send|schedule|blast|post|share|broadcast)\b/i

const TIME_PATTERNS = [
    // after/in 6 minutes, in 2 hours, after 30 seconds
    { re: /\b(?:after|in)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i,
      spec: (m) => `in ${m[1]} ${m[2]}` },
    // tomorrow 8am / tomorrow at 8:30pm / today at 20:00 (bare hour = am,
    // the preview shows the exact time before anything is scheduled)
    { re: /\b(tomorrow|today)\s+(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i,
      spec: (m) => `${m[1]} at ${normalizeClock(m[2])}` },
    // at 8am / at 8:30pm / at 20:00 — next occurrence, Nairobi time
    { re: /\bat\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i,
      spec: (m) => `at ${normalizeClock(m[1])}` },
    // 2026-12-16 08:00
    { re: /\b(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?\b/,
      spec: (m) => (m[2] ? `${m[1]} ${m[2]}` : m[1]) },
]

const normalizeClock = (raw) => {
    const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '')
    if (/^\d{1,2}$/.test(s)) return `${s}am` // "tomorrow 8" -> 8am; preview confirms
    return s
}

/**
 * Parse a scheduled-promo instruction. Returns null when the text is not
 * a scheduled group promo (immediate broadcasts keep their existing
 * path), { error } when it clearly is one but the time is unreadable,
 * or { fireAt, caption, paceMs } with the agent command stripped and the
 * remaining deal text preserved exactly (line breaks included).
 *
 * The instruction must come first (first line); everything after it is
 * the caption. An empty caption is valid here — the caller fills it from
 * a quoted poster's caption, or rejects text-only promos with no text.
 */
const parsePromoInstruction = (rawText, nowMs) => {
    const now = nowMs || Date.now()
    const text = String(rawText || '')
    if (!text.trim()) return null
    const firstLineEnd = text.indexOf('\n')
    const firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)
    const rest = firstLineEnd === -1 ? '' : text.slice(firstLineEnd + 1)
    const head = firstLine.replace(TRIGGER_RE, '')

    const verb = head.match(VERB_RE)
    const groups = head.match(GROUPS_RE)
    if (!verb || !groups) return null
    // The verb must address the groups, not some other object far away:
    // "send this promo to all my groups", "schedule a promo for all groups".
    const between = head.slice(verb.index, groups.index + groups[0].length)
    if (between.length > 80) return null
    if (!/\b(promo|this|it|message|msg|announcement|deal|poster|post)\b/i.test(between)
        && !/^\s*(schedule|blast|broadcast)\b/i.test(head)) return null

    let timeMatch = null
    let fireAt = null
    for (const pattern of TIME_PATTERNS) {
        const m = head.match(pattern.re)
        if (!m) continue
        const parsed = parseReminderTime(pattern.spec(m), now)
        if (parsed.error) continue
        timeMatch = m
        fireAt = parsed.fireAt
        break
    }
    if (fireAt == null) {
        // No time: an immediate broadcast ("send to all groups: hi") keeps
        // the existing path. Only an explicit "schedule" is an error.
        if (/\bschedule\b/i.test(head)) {
            return { error: 'When should I send it? Try "schedule this promo to all my groups tomorrow 8am" or "after 6 minutes".' }
        }
        return null
    }
    if (fireAt <= now - 60000) {
        return { error: `That time (${formatNairobi(fireAt)} Africa/Nairobi) is already past. Give me a future time.` }
    }

    // Pace: "one group every 5 seconds" / "every 2 minutes", else
    // "slowly" slows the default pace; BERA_PROMO_PACE_MS sets the default.
    let paceMs = defaultPaceMs()
    let paceMatch = head.match(/\bevery\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?)\b/i)
    if (paceMatch) {
        const amount = parseFloat(paceMatch[1])
        paceMs = clampPace(/^m/i.test(paceMatch[2]) ? amount * 60000 : amount * 1000)
    }
    const slowMatch = head.match(/\b(slowly|slow|pole\s*pole)\b/i)
    if (slowMatch && !paceMatch) paceMs = Math.max(paceMs, SLOW_PACE_MS)

    // Strip the instruction: everything up to the last instruction token
    // on the first line (verb/groups/time/pace/slowly), plus separators.
    const spanEnd = Math.max(
        groups.index + groups[0].length,
        timeMatch.index + timeMatch[0].length,
        paceMatch ? paceMatch.index + paceMatch[0].length : 0,
        slowMatch ? slowMatch.index + slowMatch[0].length : 0,
    )
    const tail = head.slice(spanEnd).replace(/^[\s:;,\-—–]+/, '').replace(/\b(please|thanks|thank you)\b[.!]?\s*$/i, '').trimEnd()
    const caption = [tail, rest].filter((part) => part && part.trim()).join('\n').replace(/^\n+|\n+$/g, '')
    // A tail that is only leftover instruction words is not a caption.
    const cleanCaption = /^(to\s+)?(all\s+)?(my\s+)?groups?[.!]?$/i.test(caption.trim()) ? '' : caption
    return { fireAt, caption: cleanCaption, paceMs }
}

/** "list scheduled promos" / "cancel scheduled promo promo-abc123" */
const parsePromoManage = (rawText) => {
    const head = String(rawText || '').split('\n')[0].replace(TRIGGER_RE, '').trim()
    if (/\b(list|show|view)\b[^.]{0,30}\bpromos?\b/i.test(head) || /^scheduled\s+promos?\b/i.test(head)) {
        return { action: 'list' }
    }
    const cancel = head.match(/\bcancel\b[^.]{0,30}?\bpromo\b(?:\s*#?(promo-[\w]+|[\w]+))?/i)
    if (cancel) return { action: 'cancel', id: cancel[1] || null }
    return null
}

// ── Store ───────────────────────────────────────────────────────────────────

const createScheduledPromo = async (draft) => {
    const db = getDb()
    if (!db) throw new Error('Scheduled promos are unavailable right now (database not ready).')
    const caption = String(draft?.caption || '')
    if (caption.length > MAX_CAPTION_LENGTH) throw new Error(`Promo text is too long (${caption.length} chars, limit ${MAX_CAPTION_LENGTH}).`)
    if (!caption.trim() && !draft?.imageBase64) throw new Error('The promo has no text and no image — nothing to send.')
    if (draft?.imageBase64) {
        const bytes = Buffer.byteLength(String(draft.imageBase64), 'base64')
        if (bytes > MAX_SCHEDULED_IMAGE_BYTES) {
            throw new Error(`Poster image is too large to schedule (${(bytes / 1048576).toFixed(1)} MB, limit ${MAX_SCHEDULED_IMAGE_BYTES / 1048576} MB). Send a smaller poster, or use .bossblast now.`)
        }
    }
    const fireAt = Number(draft?.fireAt)
    if (!Number.isFinite(fireAt)) throw new Error('I could not work out when to send that promo.')
    const list = getPromoList(db)
    const promo = {
        id: makeId(list),
        owner: String(draft.owner || ''),
        chat: String(draft.chat || draft.owner || ''),
        fireAt,
        caption,
        imageBase64: draft.imageBase64 || null,
        imageMimetype: draft.imageMimetype || null,
        paceMs: clampPace(Number(draft.paceMs) || defaultPaceMs()),
        status: 'scheduled',
        groups: [],
        sentGroups: [],
        failedGroups: [],
        skippedGroups: [],
        cancelRequested: false,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        lastError: null,
    }
    list.push(promo)
    try {
        // Only claim "scheduled" after the save has landed in Postgres.
        await writeDb(db)
    } catch (e) {
        const idx = list.indexOf(promo)
        if (idx >= 0) list.splice(idx, 1)
        console.error('[PROMO] db.write failed:', e.message)
        throw new Error('I could not save that scheduled promo, so it has not been set. Please try again.')
    }
    return promo
}

const listScheduledPromos = (owner) => {
    const db = getDb()
    if (!db) return []
    return getPromoList(db)
        .filter((p) => p && (p.status === 'scheduled' || p.status === 'sending'))
        .filter((p) => !owner || p.owner === String(owner))
        .sort((a, b) => a.fireAt - b.fireAt)
}

const findPromo = (id, owner) => {
    const clean = String(id || '').trim().replace(/^#/, '')
    if (!clean) return null
    const db = getDb()
    if (!db) return null
    return getPromoList(db).find((p) => p
        && (p.id === clean || p.id === 'promo-' + clean)
        && (!owner || p.owner === String(owner))) || null
}

const cancelScheduledPromo = (id, owner) => {
    const promo = findPromo(id, owner)
    if (!promo) return { success: false, error: `No scheduled promo found with id "${id}". Say "agent list scheduled promos" to see yours.` }
    if (promo.status === 'done' || promo.status === 'cancelled' || promo.status === 'failed') {
        return { success: false, error: `Promo [#${promo.id}] is already ${promo.status}.` }
    }
    if (promo.status === 'sending') {
        // Stop between groups; groups already sent cannot be recalled.
        promo.cancelRequested = true
        writeDbQuiet(getDb())
        return { success: true, promo, stopping: true }
    }
    promo.status = 'cancelled'
    promo.finishedAt = Date.now()
    promo.imageBase64 = null
    writeDbQuiet(getDb())
    return { success: true, promo }
}

const formatPromoLine = (promo) => {
    const kind = promo.imageBase64 ? 'poster + caption' : 'text'
    const preview = String(promo.caption || '').split('\n')[0].slice(0, 60)
    const progress = promo.status === 'sending'
        ? ` — sending, ${promo.sentGroups.length}/${promo.groups.length} done`
        : ''
    return `• [#${promo.id}] ${formatNairobi(promo.fireAt)} (Africa/Nairobi) · ${kind} · every ${Math.round(promo.paceMs / 100) / 10}s${progress}${preview ? `\n  _${preview}_` : ''}`
}

// ── Delivery ────────────────────────────────────────────────────────────────

const _delivering = new Set()
let _loopConn = null
let _loopStarted = false

const reportToOwner = async (conn, promo, now) => {
    const sent = promo.sentGroups.length
    const failed = promo.failedGroups.length
    const skipped = promo.skippedGroups.length
    const total = promo.groups.length
    const late = promo.startedAt && promo.startedAt - promo.fireAt > LATE_REPORT_MS
    const lines = [
        promo.status === 'cancelled'
            ? `🛑 *Scheduled promo cancelled* [#${promo.id}]`
            : `📣 *Scheduled promo ${sent ? 'sent' : 'finished'}* [#${promo.id}]`,
        `Due: ${formatNairobi(promo.fireAt)} (Africa/Nairobi)${late ? ' — sent late, the bot was offline at the scheduled time' : ''}`,
        `✅ Sent: ${sent}/${total} groups`,
    ]
    if (failed) {
        lines.push(`❌ Failed: ${failed} group(s)`)
        for (const f of promo.failedGroups.slice(0, 10)) lines.push(`  • ${f.jid}: ${f.error}`)
        if (failed > 10) lines.push(`  • …and ${failed - 10} more`)
    }
    if (skipped) lines.push(`⏭️ Skipped: ${skipped} group(s)${promo.status === 'cancelled' ? ' (cancelled before they were reached)' : ''}`)
    if (!total) lines.push('ℹ️ No groups were found when it fired, so nothing was sent.')
    try {
        await conn.sendMessage(promo.chat, { text: lines.join('\n') })
    } catch (e) {
        console.error('[PROMO] owner report failed for', promo.id, e.message)
    }
    return { sent, failed, skipped, total }
}

/**
 * Fire every due promo once. Safe on every tick and after a restart:
 * only 'scheduled'/'sending' entries run, the group snapshot and each
 * group's outcome are persisted before moving on, and a group recorded
 * in sentGroups/failedGroups is never attempted again.
 */
const deliverDuePromos = async (conn, nowMs, opts = {}) => {
    const db = getDb()
    if (!db || !conn) return { fired: 0 }
    const now = nowMs || Date.now()
    const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
    let fired = 0

    // Prune old terminal entries so the snapshot never grows forever.
    const list = getPromoList(db)
    const kept = list.filter((p) => {
        const terminal = ['done', 'cancelled', 'failed'].includes(p.status)
        return !(terminal && now - (p.finishedAt || p.createdAt || 0) > PRUNE_AFTER_MS)
    })
    if (kept.length !== list.length) {
        db.data.scheduledPromos = kept
        writeDbQuiet(db)
    }

    for (const promo of getPromoList(db)) {
        if (!promo || (promo.status !== 'scheduled' && promo.status !== 'sending')) continue
        if (promo.status === 'scheduled' && promo.fireAt > now) continue
        if (_delivering.has(promo.id)) continue
        _delivering.add(promo.id)
        try {
            const resumed = promo.status === 'sending'
            if (!resumed) {
                const groups = [...new Set(await listGroups(conn))]
                if (!groups.length) {
                    // Groups not fetchable yet (just reconnected) or bot is
                    // in none: stay scheduled and retry next tick, unless
                    // long overdue — then close it out honestly.
                    if (now - promo.fireAt > 24 * 60 * 60 * 1000) {
                        promo.status = 'failed'
                        promo.finishedAt = now
                        promo.lastError = 'No groups could be listed within 24h of the scheduled time.'
                        promo.imageBase64 = null
                        await writeDb(db).catch(() => {})
                        await reportToOwner(conn, promo, now)
                    }
                    continue
                }
                promo.groups = groups
                promo.status = 'sending'
                promo.startedAt = now
                // Claim + snapshot are durable before the first send, so a
                // restart resumes this exact group list.
                await writeDb(db)
            }
            fired++
            const image = promo.imageBase64 ? Buffer.from(promo.imageBase64, 'base64') : null
            const { caption, overflow } = image ? splitCaption(promo.caption) : { caption: '', overflow: '' }
            const done = new Set([
                ...promo.sentGroups,
                ...promo.failedGroups.map((f) => f.jid),
                ...promo.skippedGroups,
            ])
            for (const gid of promo.groups) {
                if (done.has(gid)) continue
                if (promo.cancelRequested) {
                    promo.skippedGroups.push(gid)
                    done.add(gid)
                    continue
                }
                try {
                    if (image) {
                        await conn.sendMessage(gid, caption ? { image, caption } : { image })
                        if (overflow) await conn.sendMessage(gid, { text: overflow, raw: true })
                    } else {
                        await conn.sendMessage(gid, { text: promo.caption, raw: true })
                    }
                    promo.sentGroups.push(gid)
                } catch (e) {
                    promo.failedGroups.push({ jid: gid, error: String(e?.message || e).slice(0, 120) })
                }
                done.add(gid)
                // Persist progress after every group: this is the dedupe
                // record a restart resumes from.
                await writeDb(db).catch((e) => console.error('[PROMO] progress write failed:', e.message))
                if (promo.paceMs > 0) await sleep(promo.paceMs)
            }
            promo.status = promo.cancelRequested ? 'cancelled' : 'done'
            promo.finishedAt = Date.now()
            promo.imageBase64 = null // free the snapshot; promo is finished
            await writeDb(db).catch((e) => console.error('[PROMO] final write failed:', e.message))
            await reportToOwner(conn, promo, now)
        } catch (e) {
            // Claim write or unexpected failure: leave status as-is so the
            // next tick / next boot retries instead of losing the promo.
            promo.lastError = String(e?.message || e).slice(0, 200)
            console.error('[PROMO] delivery failed for', promo.id, e.message)
        } finally {
            _delivering.delete(promo.id)
        }
    }
    return { fired }
}

/**
 * Arm the delivery loop. Called on every connection open: the conn
 * reference is refreshed (reconnects hand us a new socket) while the
 * interval is armed once. Overdue promos fire on the immediate tick.
 */
const startScheduledPromoLoop = (conn) => {
    if (conn) _loopConn = conn
    if (_loopStarted) return true
    _loopStarted = true
    console.log('[PROMO] Scheduled promo loop started (Africa/Nairobi)')
    const tick = () => {
        if (_loopConn) deliverDuePromos(_loopConn).catch((e) => console.error('[PROMO]', e.message))
    }
    tick()
    const timer = setInterval(tick, 20000)
    if (timer.unref) timer.unref()
    return true
}

module.exports = {
    MAX_SCHEDULED_IMAGE_BYTES,
    SLOW_PACE_MS,
    parsePromoInstruction,
    parsePromoManage,
    createScheduledPromo,
    listScheduledPromos,
    findPromo,
    cancelScheduledPromo,
    formatPromoLine,
    deliverDuePromos,
    startScheduledPromoLoop,
}
