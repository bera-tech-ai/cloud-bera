'use strict'

// Unified bot settings toggles (Library/lib/bot-settings.js +
// Plugins/settings.js + Plugins/grouptools.js persistence):
//  - every toggle has a shipped default, readable via getToggle
//  - applyEnvDefaults only fills keys that are still undefined — a saved
//    value (or a deploy-time env on a later boot) is never clobbered
//  - chatbera toggles map to db.data.chatbera, not settings
//  - the legacy lowercase `autotyping` key is still honoured as a read
//    fallback, and setToggle clears it
//  - group guards fall back per-group → DB group → in-memory →
//    bot-wide default → false
//  - .settings lists / flips / resets through the module, owner-only
//  - grouptools guard toggles persist into db.data.groups[chat]

const { test, after } = require('node:test')
const assert = require('node:assert/strict')

const botSettings = require('../Library/lib/bot-settings')
const { TOGGLES, getToggle, setToggle, isToggleSet, applyEnvDefaults, resetToggles, parseOnOff, findToggle, groupGuardEnabled } = botSettings

const stubDb = (data = { settings: {}, chatbera: {}, groups: {} }) => {
    const db = { data, writes: 0 }
    db.write = async () => { db.writes++ }
    return db
}

after(() => { delete global.db; delete global.beraGroupSettings })

// ── Defaults ────────────────────────────────────────────────────────────────

test('every toggle has a default; getToggle returns it when unset', () => {
    const data = { settings: {}, chatbera: {} }
    for (const t of TOGGLES) {
        assert.equal(getToggle(data, t.key), t.default, `${t.key} default`)
        assert.equal(isToggleSet(data, t.key), false, `${t.key} unset`)
    }
    assert.equal(getToggle(data, 'autoStatusView'), true)
    assert.equal(getToggle(data, 'autoTyping'), true)
    assert.equal(getToggle(data, 'autoStatusLike'), false)
    assert.equal(getToggle(data, 'chatbera'), false)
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

// ── Env defaults only fill undefined keys ───────────────────────────────────

test('applyEnvDefaults seeds undefined keys from env', () => {
    const data = { settings: {}, chatbera: {} }
    const filled = applyEnvDefaults(data, { BERA_STATUS_VIEW: 'off', BERA_CHATBERA: '1', BERA_AUTOTYPING: 'false' })
    assert.deepEqual(filled.sort(), ['autoStatusView', 'autoTyping', 'chatbera'].sort())
    assert.equal(data.settings.autoStatusView, false)
    assert.equal(data.chatbera.globalEnabled, true)
    assert.equal(data.settings.autoTyping, false)
    // Keys with no env var stay unset (defaults still read through).
    assert.equal(isToggleSet(data, 'autoStatusLike'), false)
    assert.equal(getToggle(data, 'autoStatusLike'), false)
})

test('applyEnvDefaults never clobbers a saved value', () => {
    const data = { settings: { autoStatusView: true, autoTyping: false }, chatbera: { globalEnabled: false } }
    const filled = applyEnvDefaults(data, { BERA_STATUS_VIEW: 'off', BERA_AUTOTYPING: 'on', BERA_CHATBERA: 'on' })
    assert.deepEqual(filled, [])
    assert.equal(data.settings.autoStatusView, true)
    assert.equal(data.settings.autoTyping, false)
    assert.equal(data.chatbera.globalEnabled, false)
})

test('applyEnvDefaults ignores unparseable env values', () => {
    const data = { settings: {}, chatbera: {} }
    const filled = applyEnvDefaults(data, { BERA_STATUS_VIEW: 'maybe', BERA_AUTOBIO: '' })
    assert.deepEqual(filled, [])
    assert.equal(isToggleSet(data, 'autoStatusView'), false)
})

// ── parseOnOff / findToggle ─────────────────────────────────────────────────

test('parseOnOff accepts on/off variants and rejects the rest', () => {
    for (const v of ['on', 'ON', '1', 'true', 'yes', 'enable']) assert.equal(parseOnOff(v), true, v)
    for (const v of ['off', 'OFF', '0', 'false', 'no', 'disable']) assert.equal(parseOnOff(v), false, v)
    for (const v of ['', 'maybe', 'toggle', null, undefined]) assert.equal(parseOnOff(v), null, String(v))
})

test('findToggle matches key, env var, command and alias', () => {
    assert.equal(findToggle('autoStatusView')?.key, 'autoStatusView')
    assert.equal(findToggle('statusview')?.key, 'autoStatusView')
    assert.equal(findToggle('BERA_STATUS_LIKE')?.key, 'autoStatusLike')
    assert.equal(findToggle('.sv')?.key, 'autoStatusView')
    assert.equal(findToggle('viewonce')?.key, 'allowViewOnceRecovery')
    assert.equal(findToggle('deleted')?.key, 'allowDeletedRecovery')
    assert.equal(findToggle('antidelete')?.key, 'antideleteDefault')
    assert.equal(findToggle('typing')?.key, 'autoTyping')
    assert.equal(findToggle('chatbera')?.key, 'chatbera')
    assert.equal(findToggle('groups')?.key, 'chatberaGroups')
    assert.equal(findToggle('nope'), null)
    assert.equal(findToggle(''), null)
})

// ── chatbera mapping ────────────────────────────────────────────────────────

test('chatbera toggles live under db.data.chatbera, not settings', () => {
    const data = { settings: {}, chatbera: {} }
    setToggle(data, 'chatbera', true)
    setToggle(data, 'chatberaGroups', true)
    assert.equal(data.chatbera.globalEnabled, true)
    assert.equal(data.chatbera.groupEnabled, true)
    assert.equal(data.settings.chatbera, undefined)
    assert.equal(data.settings.chatberaGroups, undefined)
    assert.equal(getToggle(data, 'chatbera'), true)
    assert.equal(getToggle(data, 'chatberaGroups'), true)
    setToggle(data, 'chatbera', false)
    assert.equal(data.chatbera.globalEnabled, false)
})

// ── autoTyping legacy alias ─────────────────────────────────────────────────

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

// ── reset ───────────────────────────────────────────────────────────────────

test('resetToggles restores every shipped default', () => {
    const data = { settings: { autoStatusView: false, autoTyping: false, autobio: true }, chatbera: { globalEnabled: true, groupEnabled: true } }
    const reset = resetToggles(data)
    assert.equal(reset.length, TOGGLES.length)
    for (const t of TOGGLES) assert.equal(getToggle(data, t.key), t.default, t.key)
})

// ── Group guard fallback ────────────────────────────────────────────────────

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

test('groupGuardEnabled falls back to the bot-wide default', () => {
    const stores = guardStores({ settings: { antideleteDefault: true } })
    assert.equal(groupGuardEnabled(stores, '123@g.us', 'antidelete'), true)
    assert.equal(groupGuardEnabled(stores, '456@g.us', 'antidelete'), true)
    assert.equal(groupGuardEnabled(stores, '123@g.us', 'antiedit'), false, 'antiedit default is separate')
})

test('groupGuardEnabled precedence: per-group beats default, per-chat key beats all', () => {
    const chat = '123@g.us'
    const stores = guardStores({
        settings: { antideleteDefault: true, [`antidelete_${chat}`]: false },
        groups: { [chat]: { antidelete: true } },
        inMemory: { [chat]: { antidelete: true } },
    })
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), false, 'legacy per-chat settings key wins')
    delete stores.settings[`antidelete_${chat}`]
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), true, 'persisted DB group value wins over in-memory + default')
    delete stores.groups[chat].antidelete
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), true, 'in-memory mirror wins over default')
    delete stores.inMemory[chat].antidelete
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), true, 'default applies when nothing per-group exists')
    stores.settings.antideleteDefault = false
    assert.equal(groupGuardEnabled(stores, chat, 'antidelete'), false)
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

test('.settings lists every toggle with state and command', async () => {
    global.db = stubDb({ settings: { autoStatusView: false }, chatbera: {}, groups: {} })
    const out = await runSettings([])
    for (const t of TOGGLES) {
        assert.ok(out.includes(t.label), `lists ${t.label}`)
        assert.ok(out.includes(t.command), `lists command for ${t.key}`)
    }
    assert.match(out, /Auto status view:.*OFF/)
    assert.match(out, /Auto typing indicator:.*ON/)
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
    const out3 = await runSettings(['chatbera', 'on'])
    assert.match(out3, /ChatBera AI replies: ON/)
    assert.equal(global.db.data.chatbera.globalEnabled, true)
})

test('.settings <name> with no on/off flips the current value', async () => {
    global.db = stubDb()
    await runSettings(['autobio'])
    assert.equal(global.db.data.settings.autobio, true)
    await runSettings(['autobio'])
    assert.equal(global.db.data.settings.autobio, false)
})

test('.settings rejects unknown names and bad on/off values', async () => {
    global.db = stubDb()
    assert.match(await runSettings(['nope', 'on']), /Unknown setting/)
    assert.match(await runSettings(['autobio', 'maybe']), /Usage/)
    assert.equal(global.db.data.settings.autobio, undefined)
    assert.equal(global.db.writes, 0)
})

test('.settings reset restores defaults and persists', async () => {
    global.db = stubDb({ settings: { autoStatusView: false, autobio: true }, chatbera: { globalEnabled: true }, groups: {} })
    const out = await runSettings(['reset'])
    assert.match(out, /reset to defaults/)
    assert.equal(global.db.data.settings.autoStatusView, true)
    assert.equal(global.db.data.settings.autobio, false)
    assert.equal(global.db.data.chatbera.globalEnabled, false)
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
