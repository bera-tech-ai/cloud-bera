'use strict'

// Library/lib/bot-settings.js — Unified bot configuration.
//
// This module is the single source of truth for the settings Bera sets in
// his usual BeraHost deploy flow (configure number → deploy) and then
// controls live from the bot. The deploy form writes ENV VARS; the bot
// seeds its DB from them on first boot; after that the DB wins and the
// bot commands are the live control.
//
//   Deploy env = starting values only. DB wins after. Bot commands are
//   live control. (Rule approved 2026-12-11.)
//
// Three kinds of deploy field:
//  - TOGGLES — true/false switches. Live under db.data.settings[<key>],
//    except `chatbera` (db.data.chatbera.globalEnabled) and `publicMode`
//    (db.data.settings.mode, 'public'/'private'). Defaults live HERE, not
//    in Database/index.js defaultData: a key that is undefined in the DB
//    reads its module default, so a deploy-time env var can still seed a
//    fresh install — and a value the owner already set (toggled or seeded)
//    is never overwritten.
//  - IDENTITY_FIELDS — strings (owner number, prefix, bot name, ...).
//    Seeded into db.data.settings on first boot when the stored value is
//    missing or empty; never overwrite a non-empty stored value. Runtime
//    still reads OWNER_NUMBER / BOT_NAME from the environment where it
//    already did (Config); the DB copy is what `.settings` shows and edits.
//  - SECRET_FIELDS — AI keys. Env-only: the providers read them straight
//    from process.env (Library/actions/brain.js, giftedapi.js, ...).
//    They are NEVER written to the DB and NEVER displayed — `.settings`
//    only reports set / not set.
//
// Legacy lowercase aliases: an old Handler intent wrote `autotyping` and
// Commands/group.js wrote `anticall`. Both are still honoured as read
// fallbacks while the canonical key is unset; setToggle clears the alias
// so the two can never disagree again.
//
// Anti-delete / anti-edit deliberately have NO global toggle here: they
// stay per-group via `.antidelete` / `.antiedit`, persisted into
// db.data.groups[chat] (Plugins/grouptools.js). groupGuardEnabled is the
// per-group fallback chain for those guards: per-chat settings key →
// db.data.groups[chat] → in-memory mirror → off.

const TRUTHY_ENV = new Set(['1', 'true', 'yes', 'on'])
const FALSY_ENV = new Set(['0', 'false', 'no', 'off'])

const parseEnvBool = value => {
    if (value === undefined || value === null) return undefined
    const v = String(value).trim().toLowerCase()
    if (TRUTHY_ENV.has(v)) return true
    if (FALSY_ENV.has(v)) return false
    return undefined
}

// key: db.data.settings key (see the per-key notes below)
// env: deploy-form env var that seeds the key on first boot
// command: the bot command that flips it (what .settings lists)
// scope: 'global' (whole bot)
const TOGGLES = [
    { key: 'autoStatusView', env: 'AUTO_STATUS_VIEW', label: 'Auto status view', desc: 'Automatically view all status updates', default: true, command: '.sv', scope: 'global' },
    { key: 'autoStatusLike', env: 'AUTO_STATUS_LIKE', label: 'Auto status like', desc: 'Automatically react to status updates', default: false, command: '.sl', scope: 'global' },
    { key: 'autoTyping', env: 'AUTO_TYPING', label: 'Auto typing indicator', desc: 'Show typing… while processing commands', default: true, command: '.autotyping', scope: 'global' },
    { key: 'autobio', env: 'AUTO_BIO', label: 'Auto bio rotation', desc: 'Rotate the profile bio every hour from the saved list', default: false, command: '.autobio', scope: 'global' },
    { key: 'autoread', env: 'AUTO_READ', label: 'Auto read', desc: 'Mark incoming messages as read', default: false, command: '.settings autoread on/off', scope: 'global' },
    { key: 'antiCall', env: 'ANTI_CALL', label: 'Anti-call', desc: 'Automatically reject incoming voice/video calls', default: false, command: '.anticall', scope: 'global' },
    // ChatBera is OFF by default on a fresh deployment — the owner turns
    // it on manually with `.chatbera on` (or CHATBERA=on at deploy time).
    { key: 'chatbera', env: 'CHATBERA', label: 'ChatBera AI replies', desc: 'Reply as Bera in DMs — off by default, owner enables with .chatbera on (db.data.chatbera.globalEnabled)', default: false, command: '.chatbera on/off', scope: 'global' },
    { key: 'noPrefix', env: 'NO_PREFIX', label: 'No-prefix mode', desc: 'Commands work without the prefix', default: false, command: '.noprefix', scope: 'global' },
    { key: 'publicMode', env: 'PUBLIC_MODE', label: 'Public mode', desc: 'Anyone can use the bot (off = private, owner only)', default: false, command: '.mode public/private', scope: 'global' },
    { key: 'allowViewOnceRecovery', env: 'VIEWONCE_RECOVERY', label: 'View-once recovery', desc: 'Allow .vv / auto view-once recovery (spec §25 opt-in)', default: false, command: '.settings viewonce on/off', scope: 'global' },
]

// Identity fields from the deploy form. key: db.data.settings key.
const IDENTITY_FIELDS = [
    { key: 'ownerNumber', env: 'OWNER_NUMBER', label: 'Owner number', desc: 'Your WhatsApp number — also used as PHONE_NUMBER (type it once)', required: true },
    { key: 'prefix', env: 'PREFIX', label: 'Prefix', desc: 'Command prefix', default: '.' },
    { key: 'botName', env: 'BOT_NAME', label: 'Bot name', desc: 'Name shown in banners and bios', default: 'Bera AI' },
    { key: 'ownerName', env: 'OWNER_NAME', label: 'Owner name', desc: 'Your name', default: 'Bera' },
    { key: 'timezone', env: 'BOT_TIMEZONE', label: 'Timezone', desc: 'IANA timezone for times and reminders', default: 'Africa/Nairobi' },
    { key: 'language', env: 'BOT_LANG', label: 'Language', desc: 'Bot language (en / sw)', default: 'en' },
]

// AI keys from the deploy form. Env-only: never stored in the DB, never
// displayed. `.settings` reports only whether each one is set.
const SECRET_FIELDS = [
    { env: 'GROQ_API_KEY', label: 'Groq API key' },
    { env: 'GEMINI_API_KEY', label: 'Gemini API key' },
    { env: 'OPENAI_API_KEY', label: 'OpenAI API key' },
    { env: 'OPENROUTER_API_KEY', label: 'OpenRouter API key' },
    { env: 'NICK_API', label: 'Nick API endpoint' },
    { env: 'NICK_API_KEY', label: 'Nick API key' },
    { env: 'GITHUB_TOKEN', label: 'GitHub token' },
]

// Extra names .settings accepts for each toggle (besides key, env and
// command): short aliases users actually type.
const ALIASES = {
    autoStatusView: ['statusview', 'autoview', 'status view', 'view'],
    autoStatusLike: ['statuslike', 'autolike', 'status like', 'like'],
    autoTyping: ['typing', 'autotyping'],
    autobio: ['bio', 'autobio rotation'],
    autoread: ['read', 'auto-read'],
    antiCall: ['anticall', 'blockcall', 'rejectcall', 'nocall', 'anti-call'],
    chatbera: ['chatbera ai', 'ai replies', 'ai'],
    noPrefix: ['noprefix', 'no-prefix'],
    publicMode: ['publicmode', 'public', 'mode', 'botmode'],
    allowViewOnceRecovery: ['viewonce', 'view-once', 'vv', 'viewonce recovery'],
}

const toggleByKey = key => TOGGLES.find(t => t.key === key) || null
const identityByKey = key => IDENTITY_FIELDS.find(f => f.key === key) || null

// Match a user-supplied name against key, env var, command or alias.
// Case/space/dash/underscore-insensitive, so `.settings statusview off`,
// `.settings AUTO_STATUS_VIEW off` and `.settings viewonce on` all work.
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
const findIdentity = name => {
    const n = normalizeName(name)
    if (!n) return null
    return IDENTITY_FIELDS.find(f =>
        normalizeName(f.key) === n ||
        normalizeName(f.env) === n ||
        normalizeName(f.label) === n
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
        case 'publicMode': return settings.mode === undefined ? toggle.default : settings.mode === 'public'
        case 'autoTyping': {
            if (settings.autoTyping !== undefined) return Boolean(settings.autoTyping)
            if (settings.autotyping !== undefined) return Boolean(settings.autotyping)
            return toggle.default
        }
        case 'antiCall': {
            if (settings.antiCall !== undefined) return Boolean(settings.antiCall)
            if (settings.anticall !== undefined) return Boolean(settings.anticall)
            return toggle.default
        }
        default: return settings[key] === undefined ? toggle.default : Boolean(settings[key])
    }
}

// Write a toggle's value into db data (does not persist — caller runs
// db.write()). Returns the previous value. Writing autoTyping / antiCall
// clears the legacy lowercase alias.
const setToggle = (data, key, value) => {
    const toggle = toggleByKey(key)
    if (!toggle) throw new Error(`Unknown toggle: ${key}`)
    const bool = Boolean(value)
    const prev = getToggle(data, key)
    if (key === 'chatbera') chatberaOf(data).globalEnabled = bool
    else if (key === 'publicMode') settingsOf(data).mode = bool ? 'public' : 'private'
    else {
        const settings = settingsOf(data)
        settings[key] = bool
        if (key === 'autoTyping') delete settings.autotyping
        if (key === 'antiCall') delete settings.anticall
    }
    return prev
}

// True when the toggle has an explicit value stored (as opposed to just
// falling back to its default).
const isToggleSet = (data, key) => {
    const settings = (data && data.settings) || {}
    const chatbera = (data && data.chatbera) || {}
    if (key === 'chatbera') return chatbera.globalEnabled !== undefined
    if (key === 'publicMode') return settings.mode !== undefined
    if (key === 'autoTyping') return settings.autoTyping !== undefined || settings.autotyping !== undefined
    if (key === 'antiCall') return settings.antiCall !== undefined || settings.anticall !== undefined
    return settings[key] !== undefined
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

// Identity values: a stored value counts as set only when it is a
// non-empty string — a missing key or '' means "never configured".
const isIdentitySet = (data, key) => {
    const v = (data && data.settings || {})[key]
    return v !== undefined && v !== null && String(v).trim() !== ''
}

const getIdentity = (data, key) => {
    const field = identityByKey(key)
    if (!field) return undefined
    const stored = (data && data.settings || {})[key]
    if (isIdentitySet(data, key)) return String(stored)
    return field.default
}

const setIdentity = (data, key, value) => {
    const field = identityByKey(key)
    if (!field) throw new Error(`Unknown identity field: ${key}`)
    const prev = getIdentity(data, key)
    settingsOf(data)[key] = String(value ?? '').trim()
    return prev
}

// Seed identity fields from env vars, only where nothing non-empty is
// stored yet. Returns the list of keys that were filled.
const seedIdentityFromEnv = (data, env = process.env) => {
    const filled = []
    for (const field of IDENTITY_FIELDS) {
        if (isIdentitySet(data, field.key)) continue
        const fromEnv = String(env?.[field.env] || '').trim()
        if (!fromEnv) continue
        settingsOf(data)[field.key] = fromEnv
        filled.push(field.key)
    }
    return filled
}

// Seed everything the deploy form provides: toggles + identity. Secrets
// are deliberately NOT seeded — they stay env-only. Returns
// { toggles: [...], identity: [...] }.
const seedFromEnv = (data, env = process.env) => ({
    toggles: applyEnvDefaults(data, env),
    identity: seedIdentityFromEnv(data, env),
})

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

// Presence of each secret in env — values never leave this function.
const secretStatus = (env = process.env) =>
    SECRET_FIELDS.map(f => ({ env: f.env, label: f.label, set: String(env?.[f.env] || '').trim() !== '' }))

// ── Group guards ────────────────────────────────────────────────────────────
// Effective on/off for a per-group guard (antidelete / antiedit) in one
// group. There is NO bot-wide default toggle for these — they stay
// per-group only. Precedence, most specific first:
//   1. settings[`antidelete_<chat>`] / [`antiedit_<chat>`] (legacy per-chat key)
//   2. db.data.groups[chat].antidelete / .antiedit (persisted per-group value)
//   3. in-memory global.beraGroupSettings[chat] (Plugins/grouptools mirror)
//   4. false
// `stores` is { settings, groups, inMemory } so the logic is pure and
// testable; Handler passes the live stores.
const GROUP_GUARD_KEYS = {
    antidelete: { perChat: 'antidelete' },
    antiedit: { perChat: 'antiedit' },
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
    return false
}

module.exports = {
    TOGGLES,
    IDENTITY_FIELDS,
    SECRET_FIELDS,
    ALIASES,
    toggleByKey,
    identityByKey,
    findToggle,
    findIdentity,
    getToggle,
    setToggle,
    isToggleSet,
    applyEnvDefaults,
    getIdentity,
    setIdentity,
    isIdentitySet,
    seedIdentityFromEnv,
    seedFromEnv,
    resetToggles,
    parseOnOff,
    parseEnvBool,
    secretStatus,
    groupGuardEnabled,
}
