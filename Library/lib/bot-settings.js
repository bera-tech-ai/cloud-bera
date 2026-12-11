'use strict'

// Library/lib/bot-settings.js — Unified bot configuration toggles.
//
// The bot's on/off switches used to live in a dozen places: Plugins/status.js
// (.sv/.sl), Plugins/chatbera.js (chatbera.globalEnabled/groupEnabled),
// Plugins/grouptools.js (in-memory only), Commands/admin.js + Commands/bera.js
// (duplicate status/autobio toggles), Handler/index.js (natural-language
// intents) and Library/lib/recovery-gate.js. This module is the single source
// of truth: every toggle's DB key, deploy-time env var, human label, default
// and the command that flips it.
//
// Storage notes:
//  - Most toggles live under db.data.settings[<key>].
//  - The two chatbera toggles live under db.data.chatbera (globalEnabled /
//    groupEnabled) — getToggle/setToggle hide that mapping.
//  - autoTyping is canonical; the legacy lowercase `autotyping` key (written
//    by an old Handler intent) is still read as a fallback, and setToggle
//    clears it so the two can never disagree again.
//
// Env vars are *initial* values only: applyEnvDefaults() fills a key only
// when it is currently undefined, so a deploy-time env var seeds a fresh
// install but never clobbers a value the owner already set in the bot.

const TRUTHY_ENV = new Set(['1', 'true', 'yes', 'on'])
const FALSY_ENV = new Set(['0', 'false', 'no', 'off'])

const parseEnvBool = value => {
    if (value === undefined || value === null) return undefined
    const v = String(value).trim().toLowerCase()
    if (TRUTHY_ENV.has(v)) return true
    if (FALSY_ENV.has(v)) return false
    return undefined
}

// key: db.data.settings key (or the chatbera-mapped key below)
// env: deploy-time env var that seeds the key on first boot
// command: the bot command that flips it (what .settings lists)
// scope: 'global' (whole bot) or 'group-default' (default for groups that
//        have no per-group value of their own)
const TOGGLES = [
    { key: 'autoStatusView', env: 'BERA_STATUS_VIEW', label: 'Auto status view', desc: 'Automatically view all status updates', default: true, command: '.sv', scope: 'global' },
    { key: 'autoStatusLike', env: 'BERA_STATUS_LIKE', label: 'Auto status like', desc: 'Automatically react to status updates', default: false, command: '.sl', scope: 'global' },
    { key: 'chatbera', env: 'BERA_CHATBERA', label: 'ChatBera AI replies', desc: 'Reply as Bera in DMs (db.data.chatbera.globalEnabled)', default: false, command: '.chatbera on/off', scope: 'global' },
    { key: 'chatberaGroups', env: 'BERA_CHATBERA_GROUPS', label: 'ChatBera in groups', desc: 'Allow ChatBera replies in groups (db.data.chatbera.groupEnabled)', default: false, command: '.chatbera group on/off', scope: 'global' },
    { key: 'allowViewOnceRecovery', env: 'BERA_ALLOW_VIEWONCE_RECOVERY', label: 'View-once recovery', desc: 'Allow .vv / auto view-once recovery (spec §25 opt-in)', default: false, command: '.settings viewonce on/off', scope: 'global' },
    { key: 'allowDeletedRecovery', env: 'BERA_ALLOW_DELETED_RECOVERY', label: 'Deleted-message recovery', desc: 'Allow .deleted / delwatch recovery (spec §25 opt-in)', default: false, command: '.settings deleted on/off', scope: 'global' },
    { key: 'antideleteDefault', env: 'BERA_ANTIDELETE_DEFAULT', label: 'Anti-delete (group default)', desc: 'Re-post deleted messages in groups with no per-group setting', default: false, command: '.settings antidelete on/off', scope: 'group-default' },
    { key: 'antieditDefault', env: 'BERA_ANTIEDIT_DEFAULT', label: 'Anti-edit (group default)', desc: 'Reveal originals of edited messages in groups with no per-group setting', default: false, command: '.settings antiedit on/off', scope: 'group-default' },
    { key: 'autobio', env: 'BERA_AUTOBIO', label: 'Auto bio rotation', desc: 'Rotate the profile bio every hour from the saved list', default: false, command: '.autobio', scope: 'global' },
    { key: 'autoTyping', env: 'BERA_AUTOTYPING', label: 'Auto typing indicator', desc: 'Show typing… while processing commands', default: true, command: '.autotyping', scope: 'global' },
    { key: 'autoread', env: 'BERA_AUTOREAD', label: 'Auto read', desc: 'Mark incoming messages as read', default: false, command: '.settings autoread on/off', scope: 'global' },
    { key: 'autoReplyEnabled', env: 'BERA_AUTOREPLY', label: 'Auto reply', desc: 'Send the saved away message to DMs', default: false, command: '.settings autoreply on/off', scope: 'global' },
]

// Extra names .settings accepts for each toggle (besides key, env and
// command): short aliases users actually type.
const ALIASES = {
    autoStatusView: ['statusview', 'autoview', 'status view', 'view'],
    autoStatusLike: ['statuslike', 'autolike', 'status like', 'like'],
    chatbera: ['chatbera ai', 'ai replies'],
    chatberaGroups: ['chatbera groups', 'chatbera group', 'groups'],
    allowViewOnceRecovery: ['viewonce', 'view-once', 'vv'],
    allowDeletedRecovery: ['deleted', 'deletedrecovery', 'deleted recovery', 'delwatch'],
    antideleteDefault: ['antidelete', 'anti-delete', 'antidel'],
    antieditDefault: ['antiedit', 'anti-edit'],
    autobio: ['bio', 'autobio rotation'],
    autoTyping: ['typing', 'autotyping'],
    autoread: ['read', 'auto-read'],
    autoReplyEnabled: ['autoreply', 'auto-reply', 'away'],
}

const toggleByKey = key => TOGGLES.find(t => t.key === key) || null

// Match a user-supplied name against key, env var, command or alias.
// Case/space/dash/underscore-insensitive, so `.settings statusview off`,
// `.settings BERA_STATUS_VIEW off` and `.settings viewonce on` all work.
const normalizeName = name => String(name || '').trim().toLowerCase().replace(/[\s_-]+/g, '')
const findToggle = name => {
    const n = normalizeName(name)
    if (!n) return null
    return TOGGLES.find(t =>
        normalizeName(t.key) === n ||
        normalizeName(t.env) === n ||
        normalizeName(t.command) === n ||
        (ALIASES[t.key] || []).some(a => normalizeName(a) === n)
    ) || null
}

const settingsOf = (data = {}) => {
    if (!data.settings || typeof data.settings !== 'object') data.settings = {}
    return data.settings
}

const chatberaOf = (data = {}) => {
    if (!data.chatbera || typeof data.chatbera !== 'object') data.chatbera = {}
    return data.chatbera
}

// Read a toggle's current value from db data (defaults when unset).
// `data` is global.db.data; callers may pass a plain { settings, chatbera }
// object in tests.
const getToggle = (data, key) => {
    const toggle = toggleByKey(key)
    if (!toggle) return undefined
    const settings = (data && data.settings) || {}
    const chatbera = (data && data.chatbera) || {}
    switch (key) {
        case 'chatbera': return chatbera.globalEnabled === undefined ? toggle.default : Boolean(chatbera.globalEnabled)
        case 'chatberaGroups': return chatbera.groupEnabled === undefined ? toggle.default : Boolean(chatbera.groupEnabled)
        case 'autoTyping': {
            // Legacy lowercase alias: an old Handler intent wrote
            // settings.autotyping. Honour it only while the canonical
            // key is unset, so the two can never fight.
            if (settings.autoTyping !== undefined) return Boolean(settings.autoTyping)
            if (settings.autotyping !== undefined) return Boolean(settings.autotyping)
            return toggle.default
        }
        default: return settings[key] === undefined ? toggle.default : Boolean(settings[key])
    }
}

// Write a toggle's value into db data (does not persist — caller runs
// db.write()). Returns the previous value. Writing autoTyping clears the
// legacy lowercase alias.
const setToggle = (data, key, value) => {
    const toggle = toggleByKey(key)
    if (!toggle) throw new Error(`Unknown toggle: ${key}`)
    const bool = Boolean(value)
    const prev = getToggle(data, key)
    if (key === 'chatbera') chatberaOf(data).globalEnabled = bool
    else if (key === 'chatberaGroups') chatberaOf(data).groupEnabled = bool
    else {
        const settings = settingsOf(data)
        settings[key] = bool
        if (key === 'autoTyping') delete settings.autotyping
    }
    return prev
}

// Seed toggles from env vars, but only where the key is currently
// undefined — an owner-set value (or a value from a previous boot) is
// never clobbered. Returns the list of keys that were filled.
const applyEnvDefaults = (data, env = process.env) => {
    const filled = []
    for (const toggle of TOGGLES) {
        if (isToggleSet(data, toggle.key)) continue
        const fromEnv = parseEnvBool(env?.[toggle.env])
        if (fromEnv === undefined) continue
        setToggle(data, toggle.key, fromEnv)
        filled.push(toggle.key)
    }
    return filled
}

// True when the toggle has an explicit value stored (as opposed to just
// falling back to its default).
const isToggleSet = (data, key) => {
    const settings = (data && data.settings) || {}
    const chatbera = (data && data.chatbera) || {}
    if (key === 'chatbera') return chatbera.globalEnabled !== undefined
    if (key === 'chatberaGroups') return chatbera.groupEnabled !== undefined
    if (key === 'autoTyping') return settings.autoTyping !== undefined || settings.autotyping !== undefined
    return settings[key] !== undefined
}

// Restore every toggle to its shipped default (explicitly stored, so a
// stale env-derived value does not come back on the next boot).
const resetToggles = data => {
    for (const toggle of TOGGLES) setToggle(data, toggle.key, toggle.default)
    return TOGGLES.map(t => t.key)
}

// Parse an on/off argument: 'on', '1', 'true', 'yes', 'enable' → true;
// 'off', '0', 'false', 'no', 'disable' → false; anything else → null.
const parseOnOff = arg => {
    const v = String(arg || '').trim().toLowerCase()
    if (['on', '1', 'true', 'yes', 'enable', 'enabled'].includes(v)) return true
    if (['off', '0', 'false', 'no', 'disable', 'disabled'].includes(v)) return false
    return null
}

// ── Group guards ────────────────────────────────────────────────────────────
// Effective on/off for a per-group guard (antidelete / antiedit) in one
// group. Precedence, most specific first:
//   1. settings[`antidelete_<chat>`] / [`antiedit_<chat>`] (legacy per-chat key)
//   2. db.data.groups[chat].antidelete / .antiedit (persisted per-group value)
//   3. in-memory global.beraGroupSettings[chat] (Plugins/grouptools mirror)
//   4. settings.antideleteDefault / antieditDefault (bot-wide group default)
//   5. false
// `stores` is { settings, groups, inMemory } so the logic is pure and
// testable; Handler passes the live stores.
const GROUP_GUARD_KEYS = {
    antidelete: { perChat: 'antidelete', defaultKey: 'antideleteDefault' },
    antiedit: { perChat: 'antiedit', defaultKey: 'antieditDefault' },
}

const groupGuardEnabled = (stores, chat, key) => {
    const guard = GROUP_GUARD_KEYS[key]
    if (!guard || !chat) return false
    const settings = stores?.settings || {}
    const groups = stores?.groups || {}
    const inMemory = stores?.inMemory || {}
    const perChat = settings[`${guard.perChat}_${chat}`]
    if (perChat !== undefined) return Boolean(perChat)
    const groupVal = groups[chat]?.[guard.perChat]
    if (groupVal !== undefined) return Boolean(groupVal)
    const memVal = inMemory[chat]?.[guard.perChat]
    if (memVal !== undefined) return Boolean(memVal)
    if (settings[guard.defaultKey] !== undefined) return Boolean(settings[guard.defaultKey])
    return false
}

module.exports = {
    TOGGLES,
    ALIASES,
    toggleByKey,
    findToggle,
    getToggle,
    setToggle,
    isToggleSet,
    applyEnvDefaults,
    resetToggles,
    parseOnOff,
    parseEnvBool,
    groupGuardEnabled,
}
