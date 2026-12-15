'use strict'

// Unified bot settings (Library/lib/bot-settings.js + Plugins/settings.js
// + Plugins/grouptools.js persistence), per the approved BeraHost deploy
// form design (2026-12-11):
//  - 10 toggles with deploy-form env names (AUTO_STATUS_VIEW etc., NOT
//    BERA_*); CHATBERA defaults true, PUBLIC_MODE maps to settings.mode
//  - env seeds toggles + identity on first boot only, and only where the
//    DB has no value — a toggled or seeded value is never overwritten
//  - defaults live in the module, not in Database defaultData, so a fresh
//    install can still be seeded from env
//  - secrets (AI keys) are env-only: never stored, never displayed
//  - anti-delete / anti-edit have NO global toggle: per-group only,
//    persisted into db.data.groups[chat]
//  - .settings lists / flips / resets through the module, owner-only
//  - grouptools guard toggles persist into db.data.groups[chat]

const { test, after } = require('node:test')
const assert = require('node:assert/strict')

const botSettings = require('../Library/lib/bot-settings')
const {
    TOGGLES, IDENTITY_FIELDS, SECRET_FIELDS,
    getToggle, setToggle, isToggleSet,
    applyEnvDefaults, resetToggles, parseOnOff, findToggle, findIdentity,
    getIdentity, setIdentity, isIdentitySet,
    seedIdentityFromEnv, seedFromEnv, secretStatus, groupGuardEnabled,
} = botSettings

const stubDb = (data = { settings: {}, chatbera: {}, groups: {} }) => {
    const db = { data, writes: 0 }
    db.write = async () => { db.writes++ }
    return db
}

after(() => { delete global.db; delete global.beraGroupSettings })

// ── Toggle list matches the approved deploy form ────────────────────────────

test('toggle list is exactly the 10 approved deploy-form toggles', () => {
    assert.deepEqual(
        TOGGLES.map(t => [t.key, t.env, t.default]),
        [
            ['autoStatusView', 'AUTO_STATUS_VIEW', true],
            ['autoStatusLike', 'AUTO_STATUS_LIKE', false],
            ['autoTyping', 'AUTO_TYPING', true],
            ['autobio', 'AUTO_BIO', false],
            ['autoread', 'AUTO_READ', false],
            ['antiCall', 'ANTI_CALL', false],
            ['chatbera', 'CHATBERA', false],
            ['noPrefix', 'NO_PREFIX', false],
            ['publicMode', 'PUBLIC_MODE', false],
            ['allowViewOnceRecovery', 'VIEWONCE_RECOVERY', false],
        ]
    )
    assert.ok(!TOGGLES.some(t => t.env.startsWith('BERA_')), 'no BERA_* env names')
    assert.ok(!TOGGLES.some(t => t.key.includes('antidelete') || t.key.includes('antiedit')),
        'no global anti-delete/anti-edit toggle')
})

test('identity + secret fields match the approved deploy form', () => {
    assert.deepEqual(IDENTITY_FIELDS.map(f => f.env),
        ['OWNER_NUMBER', 'PREFIX', 'BOT_NAME', 'OWNER_NAME', 'BOT_TIMEZONE', 'BOT_LANG'])
    assert.equal(IDENTITY_FIELDS.find(f => f.key === 'ownerNumber')?.required, true)
    assert.deepEqual(SECRET_FIELDS.map(f => f.env),
        ['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'NICK_API', 'NICK_API_KEY', 'GITHUB_TOKEN'])
})

// ── Defaults ────────────────────────────────────────────────────────────────

test('every toggle has a default; getToggle returns it when unset', () => {
    const data = { settings: {}, chatbera: {} }
    for (const t of TOGGLES) {
        assert.equal(getToggle(data, t.key), t.default, `${t.key} default`)
        assert.equal(isToggleSet(data, t.key), false, `${t.key} unset`)
    }
    assert.equal(getToggle(data, 'chatbera'), false, 'CHATBERA defaults false — off on fresh deployment, owner enables manually')
    assert.equal(getToggle(data, 'autoStatusView'), true)
    assert.equal(getToggle(data, 'autoTyping'), true)
    assert.equal(getToggle(data, 'publicMode'), false)
    assert.equal(getToggle(data, 'noSuchToggle'), undefined)
})

test('setToggle writes the key and returns the previous value', () => {
    const data = { settings: {}, chatbera: {} }
    assert.equal(setToggle(data, 'autoStatusLike', true), false)
    assert.equal(data.settings.autoStatusLike, true)
    assert.equal(setToggle(data, 'autoStatusLike', false), true)
    assert.equal(data.settings.autoStatusLike, false)
    assert.throws(() => setToggle(data, 'noSuchToggle', true), /Unknown toggle/)
})

// ── publicMode / noPrefix mappings ──────────────────────────────────────────

test('publicMode maps to settings.mode public/private', () => {
    const data = { settings: {}, chatbera: {} }
    assert.equal(getToggle(data, 'publicMode'), false)
    setToggle(data, 'publicMode', true)
    assert.equal(data.settings.mode, 'public')
    assert.equal(getToggle(data, 'publicMode'), true)
    setToggle(data, 'publicMode', false)
    assert.equal(data.settings.mode, 'private')
    // A stored mode string is honoured directly.
    assert.equal(getToggle({ settings: { mode: 'public' } }, 'publicMode'), true)
    assert.equal(getToggle({ settings: { mode: 'private' } }, 'publicMode'), false)
    assert.equal(isToggleSet({ settings: { mode: 'public' } }, 'publicMode'), true)
})

test('noPrefix maps to settings.noPrefix', () => {
    const data = { settings: {}, chatbera: {} }
    setToggle(data, 'noPrefix', true)
    assert.equal(data.settings.noPrefix, true)
    assert.equal(getToggle(data, 'noPrefix'), true)
})

// ── Env defaults only fill undefined keys ───────────────────────────────────

test('applyEnvDefaults seeds undefined keys from env', () => {
    const data = { settings: {}, chatbera: {} }
    const filled = applyEnvDefaults(data, { AUTO_STATUS_VIEW: 'off', CHATBERA: '0', AUTO_TYPING: 'false', PUBLIC_MODE: 'on' })
    assert.deepEqual(filled.sort(), ['autoStatusView', 'autoTyping', 'chatbera', 'publicMode'].sort())
    assert.equal(data.settings.autoStatusView, false)
    assert.equal(data.chatbera.globalEnabled, false)
    assert.equal(data.settings.autoTyping, false)
    assert.equal(data.settings.mode, 'public')
    // Keys with no env var stay unset (defaults still read through).
    assert.equal(isToggleSet(data, 'autoStatusLike'), false)
    assert.equal(getToggle(data, 'autoStatusLike'), false)
})

test('applyEnvDefaults never clobbers a saved value', () => {
    const data = { settings: { autoStatusView: false, autoTyping: true, mode: 'private' }, chatbera: { globalEnabled: true } }
    const filled = applyEnvDefaults(data, { AUTO_STATUS_VIEW: 'on', AUTO_TYPING: 'off', PUBLIC_MODE: 'on', CHATBERA: 'off' })
    assert.deepEqual(filled, [])
    assert.equal(data.settings.autoStatusView, false)
    assert.equal(data.settings.autoTyping, true)
    assert.equal(data.settings.mode, 'private')
    assert.equal(data.chatbera.globalEnabled, true)
})

test('applyEnvDefaults ignores unparseable env values', () => {
    const data = { settings: {}, chatbera: {} }
    const filled = applyEnvDefaults(data, { AUTO_STATUS_VIEW: 'maybe', AUTO_BIO: '' })
    assert.deepEqual(filled, [])
    assert.equal(isToggleSet(data, 'autoStatusView'), false)
})

// ── parseOnOff / findToggle / findIdentity ─────────────────────────────────

test('parseOnOff accepts on/off variants and rejects the rest', () => {
    for (const v of ['on', 'ON', '1', 'true', 'yes', 'enable']) assert.equal(parseOnOff(v), true, v)
    for (const v of ['off', 'OFF', '0', 'false', 'no', 'disable']) assert.equal(parseOnOff(v), false, v)
    for (const v of ['', 'maybe', 'toggle', null, undefined]) assert.equal(parseOnOff(v), null, String(v))
})

test('findToggle matches key, env var, command and alias', () => {
    assert.equal(findToggle('autoStatusView')?.key, 'autoStatusView')
    assert.equal(findToggle('statusview')?.key, 'autoStatusView')
    assert.equal(findToggle('AUTO_STATUS_LIKE')?.key, 'autoStatusLike')
    assert.equal(findToggle('.sv')?.key, 'autoStatusView')
    assert.equal(findToggle('viewonce')?.key, 'allowViewOnceRecovery')
    assert.equal(findToggle('anticall')?.key, 'antiCall')
    assert.equal(findToggle('ANTI_CALL')?.key, 'antiCall')
    assert.equal(findToggle('typing')?.key, 'autoTyping')
    assert.equal(findToggle('chatbera')?.key, 'chatbera')
    assert.equal(findToggle('noprefix')?.key, 'noPrefix')
    assert.equal(findToggle('publicmode')?.key, 'publicMode')
    assert.equal(findToggle('mode')?.key, 'publicMode')
    assert.equal(findToggle('nope'), null)
    assert.equal(findToggle(''), null)
})

test('findIdentity matches key, env var and label', () => {
    assert.equal(findIdentity('prefix')?.key, 'prefix')
    assert.equal(findIdentity('PREFIX')?.key, 'prefix')
    assert.equal(findIdentity('OWNER_NUMBER')?.key, 'ownerNumber')
    assert.equal(findIdentity('BOT_LANG')?.key, 'language')
    assert.equal(findIdentity('nope'), null)
})

// ── chatbera mapping ────────────────────────────────────────────────────────

test('chatbera toggle lives under db.data.chatbera, not settings', () => {
    const data = { settings: {}, chatbera: {} }
    setToggle(data, 'chatbera', false)
    assert.equal(data.chatbera.globalEnabled, false)
    assert.equal(data.settings.chatbera, undefined)
    assert.equal(getToggle(data, 'chatbera'), false)
    setToggle(data, 'chatbera', true)
    assert.equal(data.chatbera.globalEnabled, true)
})

// ── Legacy lowercase aliases ────────────────────────────────────────────────

test('autoTyping reads the legacy lowercase autotyping key when canonical is unset', () => {
    const data = { settings: { autotyping: false }, chatbera: {} }
    assert.equal(getToggle(data, 'autoTyping'), false)
    assert.equal(isToggleSet(data, 'autoTyping'), true)
    const data2 = { settings: { autoTyping: true, autotyping: false }, chatbera: {} }
    assert.equal(getToggle(data2, 'autoTyping'), true, 'canonical key wins')
})

test('setToggle autoTyping writes the canonical key and clears the alias', () => {
    const data = { settings: { autotyping: false }, chatbera: {} }
    setToggle(data, 'autoTyping', true)
    assert.equal(data.settings.autoTyping, true)
    assert.ok(!('autotyping' in data.settings))
})

test('antiCall reads the legacy lowercase anticall key when canonical is unset', () => {
    const data = { settings: { anticall: true }, chatbera: {} }
    assert.equal(getToggle(data, 'antiCall'), true)
    assert.equal(isToggleSet(data, 'antiCall'), true)
    const data2 = { settings: { antiCall: false, anticall: true }, chatbera: {} }
    assert.equal(getToggle(data2, 'antiCall'), false, 'canonical key wins')
})

test('setToggle antiCall writes the canonical key and clears the alias', () => {
    const data = { settings: { anticall: true }, chatbera: {} }
    setToggle(data, 'antiCall', false)
    assert.equal(data.settings.antiCall, false)
    assert.ok(!('anticall' in data.settings))
})

// ── Identity seeding ────────────────────────────────────────────────────────

test('seedIdentityFromEnv fills missing/empty identity fields from env', () => {
    const data = { settings: { prefix: '' }, chatbera: {} }
    const filled = seedIdentityFromEnv(data, { OWNER_NUMBER: '254700000000', PREFIX: '!', BOT_NAME: 'MyBot', BOT_TIMEZONE: 'Europe/London' })
    assert.deepEqual(filled.sort(), ['botName', 'ownerNumber', 'prefix', 'timezone'].sort())
    assert.equal(data.settings.ownerNumber, '254700000000')
    assert.equal(data.settings.prefix, '!')
    assert.equal(data.settings.botName, 'MyBot')
    assert.equal(data.settings.timezone, 'Europe/London')
    // Unset fields still read their module defaults.
    assert.equal(getIdentity(data, 'language'), 'en')
    assert.equal(getIdentity(data, 'ownerName'), 'Bera')
})

test('seedIdentityFromEnv never overwrites a non-empty stored value', () => {
    const data = { settings: { prefix: '#', botName: 'Kept' }, chatbera: {} }
    const filled = seedIdentityFromEnv(data, { PREFIX: '!', BOT_NAME: 'Other', OWNER_NUMBER: '254711111111' })
    assert.deepEqual(filled, ['ownerNumber'])
    assert.equal(data.settings.prefix, '#')
    assert.equal(data.settings.botName, 'Kept')
})

test('seedFromEnv seeds toggles + identity together; secrets are never stored', () => {
    const data = { settings: {}, chatbera: {} }
    const filled = seedFromEnv(data, {
        AUTO_STATUS_LIKE: 'on', CHATBERA: 'off', OWNER_NUMBER: '254700000000',
        GROQ_API_KEY: 'gsk_live_secret', GITHUB_TOKEN: 'ghp_live_secret',
    })
    assert.deepEqual(filled.toggles, ['autoStatusLike', 'chatbera'])
    assert.deepEqual(filled.identity, ['ownerNumber'])
    assert.equal(JSON.stringify(data).includes('gsk_live_secret'), false, 'Groq key must not land in DB data')
    assert.equal(JSON.stringify(data).includes('ghp_live_secret'), false, 'GitHub token must not land in DB data')
})

test('secretStatus reports presence only, never values', () => {
    const status = secretStatus({ GROQ_API_KEY: 'gsk_x', GEMINI_API_KEY: '', OPENAI_API_KEY: undefined })
    assert.equal(status.find(s => s.env === 'GROQ_API_KEY')?.set, true)
    assert.equal(status.find(s => s.env === 'GEMINI_API_KEY')?.set, false)
    assert.equal(status.find(s => s.env === 'OPENAI_API_KEY')?.set, false)
    assert.equal(JSON.stringify(status).includes('gsk_x'), false)
})

test('setIdentity writes and getIdentity falls back to defaults', () => {
    const data = { settings: {}, chatbera: {} }
    assert.equal(getIdentity(data, 'prefix'), '.')
    setIdentity(data, 'prefix', '!')
    assert.equal(data.settings.prefix, '!')
    assert.equal(getIdentity(data, 'prefix'), '!')
    assert.throws(() => setIdentity(data, 'nope', 'x'), /Unknown identity field/)
    assert.equal(isIdentitySet(data, 'prefix'), true)
    assert.equal(isIdentitySet({ settings: { prefix: '' } }, 'prefix'), false, 'empty string counts as unset')
})

// ── reset ───────────────────────────────────────────────────────────────────

test('resetToggles restores every shipped default', () => {
    const data = { settings: { autoStatusView: false, autoTyping: false, autobio: true, mode: 'public' }, chatbera: { globalEnabled: false } }
    const reset = resetToggles(data)
    assert.equal(reset.length, TOGGLES.length)
    for (const t of TOGGLES) assert.equal(getToggle(data, t.key), t.default, t.key)
})

// ── Group guard fallback (no global default) ────────────────────────────────

const guardStores = (overrides = {}) => ({
    settings: overrides.settings || {},
    groups: overrides.groups || {},
    inMemory: overrides.inMemory || {},
})

test('groupGuardEnabled defaults to false with nothing set', () => {
    assert.equal(groupGuardEnabled(guardStores(), '123@g.us', 'antidelete'), false)
    assert.equal(groupGuardEnabled(guardStores(), '123@g.us', 'antiedit'), false)
    assert.equal(groupGuardEnabled(guardStores(), null, 'antidelete'), false)
})

test('groupGuardEnabled precedence: per-group beats everything, no global default', () => {
    const chat = '123@g.us'
    const stores = guardStores({
        settings: { [`antidelete_${chat}`]: false },
        groups: { [chat]: { antidelete: true } },
        inMemory: { [chat]: { antidelete: true } },
    })
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), false, 'legacy per-chat settings key wins')
    delete stores.settings[`antidelete_${chat}`]
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), true, 'persisted DB group value wins over in-memory')
    delete stores.groups[chat].antidelete
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), true, 'in-memory mirror applies')
    delete stores.inMemory[chat].antidelete
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), false, 'no bot-wide default: off')
})

// ── .settings plugin ────────────────────────────────────────────────────────

const settingsHandle = require('../Plugins/settings')

const runSettings = async (args, { isOwner = true } = {}) => {
    const replies = []
    const chat = '254700000000@s.whatsapp.net'
    const m = { chat, key: { remoteJid: chat } }
    await settingsHandle(m, { args, prefix: '.', reply: async t => { replies.push(String(t)) }, isOwner })
    return replies.join('\n')
}

test('.settings is owner-only', async () => {
    global.db = stubDb()
    const out = await runSettings([], { isOwner: false })
    assert.match(out, /Owner only/)
    assert.equal(global.db.writes, 0)
})

test('.settings lists every toggle with state and command, plus identity and key status', async () => {
    global.db = stubDb({ settings: { autoStatusView: false, ownerNumber: '254700000000' }, chatbera: {}, groups: {} })
    const out = await runSettings([])
    for (const t of TOGGLES) {
        assert.ok(out.includes(t.label), `lists ${t.label}`)
        assert.ok(out.includes(t.command), `lists command for ${t.key}`)
        assert.ok(out.includes(t.env), `lists env for ${t.key}`)
    }
    for (const f of IDENTITY_FIELDS) assert.ok(out.includes(f.label), `lists ${f.label}`)
    for (const f of SECRET_FIELDS) assert.ok(out.includes(f.env), `lists key status for ${f.env}`)
    assert.match(out, /Auto status view:.*OFF/)
    assert.match(out, /ChatBera AI replies:.*OFF/, 'chatbera default false shows OFF when unset — fresh deployment')
    assert.match(out, /Owner number:.*254700000000/)
    assert.ok(!out.includes('gsk_'), 'no secret value is ever rendered')
})

test('.settings <name> on/off flips by alias and persists', async () => {
    global.db = stubDb()
    const out = await runSettings(['statusview', 'off'])
    assert.match(out, /Auto status view: OFF/)
    assert.equal(global.db.data.settings.autoStatusView, false)
    assert.ok(global.db.writes >= 1)
    const out2 = await runSettings(['viewonce', 'on'])
    assert.match(out2, /View-once recovery: ON/)
    assert.equal(global.db.data.settings.allowViewOnceRecovery, true)
    const out3 = await runSettings(['chatbera', 'off'])
    assert.match(out3, /ChatBera AI replies: OFF/)
    assert.equal(global.db.data.chatbera.globalEnabled, false)
    const out4 = await runSettings(['anticall', 'on'])
    assert.match(out4, /Anti-call: ON/)
    assert.equal(global.db.data.settings.antiCall, true)
    const out5 = await runSettings(['publicmode', 'on'])
    assert.match(out5, /Public mode: ON/)
    assert.equal(global.db.data.settings.mode, 'public')
    const out6 = await runSettings(['noprefix', 'on'])
    assert.match(out6, /No-prefix mode: ON/)
    assert.equal(global.db.data.settings.noPrefix, true)
})

test('.settings <name> with no on/off flips the current value', async () => {
    global.db = stubDb()
    await runSettings(['autobio'])
    assert.equal(global.db.data.settings.autobio, true)
    await runSettings(['autobio'])
    assert.equal(global.db.data.settings.autobio, false)
})

test('.settings <identity> <value> sets identity fields', async () => {
    global.db = stubDb()
    const out = await runSettings(['prefix', '!'])
    assert.match(out, /Prefix set to:.*!/)
    assert.equal(global.db.data.settings.prefix, '!')
    assert.ok(global.db.writes >= 1)
    await runSettings(['botname', 'My Bot'])
    assert.equal(global.db.data.settings.botName, 'My Bot')
})

test('.settings rejects unknown names and bad on/off values', async () => {
    global.db = stubDb()
    assert.match(await runSettings(['nope', 'on']), /Unknown setting/)
    assert.match(await runSettings(['autobio', 'maybe']), /Usage/)
    assert.equal(global.db.data.settings.autobio, undefined)
    assert.equal(global.db.writes, 0)
})

test('.settings reset restores toggle defaults and persists', async () => {
    global.db = stubDb({ settings: { autoStatusView: false, autobio: true, mode: 'public', prefix: '#' }, chatbera: { globalEnabled: true }, groups: {} })
    const out = await runSettings(['reset'])
    assert.match(out, /defaults restored/)
    assert.equal(global.db.data.settings.autoStatusView, true)
    assert.equal(global.db.data.settings.autobio, false)
    assert.equal(global.db.data.settings.mode, 'private')
    assert.equal(global.db.data.chatbera.globalEnabled, false, 'reset returns ChatBera to off-by-default')
    assert.equal(global.db.data.settings.prefix, '#', 'reset leaves identity untouched')
    assert.ok(global.db.writes >= 1)
})

// ── grouptools persistence ──────────────────────────────────────────────────

const grouptools = require('../Plugins/grouptools')

const runGrouptools = async (command, args) => {
    const replies = []
    const chat = '120363000000000000@g.us'
    const m = { chat, key: { remoteJid: chat } }
    const conn = {
        user: { id: '254700000000:1@s.whatsapp.net' },
        groupMetadata: async () => ({
            subject: 'Test Group',
            participants: [
                { id: '254700000000@s.whatsapp.net', admin: 'admin' },
                { id: '254711111111@s.whatsapp.net' },
            ],
        }),
    }
    await grouptools.all(m, {
        conn, command, args, prefix: '.', text: args.join(' '),
        reply: async t => { replies.push(String(t)) },
        isOwner: false, isAdmin: true, isGroup: true, sender: '254700000000@s.whatsapp.net',
    })
    return replies.join('\n')
}

test('grouptools antidelete persists into db.data.groups and survives an in-memory wipe', async () => {
    global.db = stubDb()
    global.beraGroupSettings = {}
    const out = await runGrouptools('antidelete', ['on'])
    assert.match(out, /Anti-Delete ON/)
    assert.equal(global.db.data.groups['120363000000000000@g.us'].antidelete, true)
    assert.ok(global.db.writes >= 1, 'db.write must be called')

    // Simulate a restart: drop the in-memory mirror entirely.
    delete global.beraGroupSettings
    const out2 = await runGrouptools('groupstats', [])
    assert.match(out2, /Anti-Delete: ✅ ON/, 'groupstats reads the persisted DB value after restart')
    // Toggling it back off persists the off value too.
    await runGrouptools('antidelete', ['off'])
    assert.equal(global.db.data.groups['120363000000000000@g.us'].antidelete, false)
})

test('grouptools antilink/antispam/antinsfw persist too', async () => {
    global.db = stubDb()
    global.beraGroupSettings = {}
    const chat = '120363000000000000@g.us'
    await runGrouptools('antilink', ['on'])
    await runGrouptools('antispam', ['on'])
    await runGrouptools('antinsfw', ['off'])
    assert.equal(global.db.data.groups[chat].antilink, true)
    assert.equal(global.db.data.groups[chat].antispam, true)
    assert.equal(global.db.data.groups[chat].antinsfw, false)
})

// ── .anticall command writes through the module ─────────────────────────────

const groupHandle = require('../Commands/group')

test('.anticall on/off writes the canonical antiCall key', async () => {
    global.db = stubDb({ settings: { anticall: true }, chatbera: {}, groups: {} })
    const replies = []
    const chat = '120363000000000000@g.us'
    const m = { chat, key: { remoteJid: chat }, isGroup: true }
    await groupHandle(m, {
        conn: { sendMessage: async () => {} }, text: 'off', args: ['off'],
        command: 'anticall', prefix: '.', sender: '254700000000@s.whatsapp.net',
        chat, isOwner: true, reply: async t => { replies.push(String(t)) },
    })
    assert.match(replies.join('\n'), /Anti-Call OFF/)
    assert.equal(global.db.data.settings.antiCall, false)
    assert.ok(!('anticall' in global.db.data.settings), 'legacy alias cleared')
    assert.ok(global.db.writes >= 1)
})
