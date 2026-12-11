// Bera AI — Unified bot settings plugin
// Commands: .settings .botsettings .toggles
//
// One owner-only panel for everything Bera sets in the BeraHost deploy
// form and then controls live from the bot (Library/lib/bot-settings.js
// is the single source of truth — this file never duplicates the lists):
//   .settings                        — show all toggles + identity + key status
//   .settings <toggle> on/off        — flip one toggle by key, env name,
//                                      command or alias (e.g. .settings
//                                      statusview off, .settings anticall on)
//   .settings <toggle>               — flip one toggle (no on/off given)
//   .settings <identity> <value>     — set an identity field
//                                      (e.g. .settings prefix !)
//   .settings reset                  — restore all toggles to defaults
//                                      (identity fields are untouched)
//
// Deploy env = starting values only; DB wins after; these commands are
// the live control. Secrets (AI keys) are env-only: .settings reports
// only whether each one is set, never its value, and they can never be
// set from chat.

const {
    TOGGLES, IDENTITY_FIELDS,
    findToggle, findIdentity,
    getToggle, setToggle, resetToggles, parseOnOff,
    getIdentity, setIdentity, secretStatus,
} = require('../Library/lib/bot-settings')

const handle = async (m, { args, prefix, reply, isOwner } = {}) => {
    if (!isOwner) return reply('❌ Owner only.')
    if (!global.db?.data) return reply('❌ Database not ready yet.')
    const data = global.db.data
    if (!data.settings) data.settings = {}

    const onOff = v => v ? 'ON ✅' : 'OFF ❌'

    const card = () => {
        const toggleLines = TOGGLES.map(t => {
            const state = getToggle(data, t.key)
            const mark = state ? '🟢' : '🔴'
            return `┃ ${mark} *${t.label}:* ${onOff(state)}\n┃    ${t.desc}\n┃    _${t.command} · env ${t.env} (default ${t.default ? 'ON' : 'OFF'})_`
        })
        const identityLines = IDENTITY_FIELDS.map(f => {
            const val = getIdentity(data, f.key)
            return `┃ • *${f.label}:* ${val}\n┃    _env ${f.env}${f.required ? ' (required)' : ''}_`
        })
        const secretLines = secretStatus().map(s =>
            `┃ ${s.set ? '✅' : '❌'} ${s.label} _(${s.env})_`
        )
        return (
            '╭══〘 *⚙️ BOT SETTINGS* 〙═⊷\n' +
            '┃\n' +
            toggleLines.join('\n┃\n') + '\n' +
            '┃\n' +
            '┃ *🪪 Identity*\n' +
            identityLines.join('\n') + '\n' +
            '┃\n' +
            '┃ *🔑 API keys* _(env only — values never shown)_\n' +
            secretLines.join('\n') + '\n' +
            '┃\n' +
            '┃ *Usage:*\n' +
            '┃ *' + prefix + 'settings <toggle> on/off* — flip one\n' +
            '┃ *' + prefix + 'settings <identity> <value>* — set identity\n' +
            '┃ *' + prefix + 'settings reset* — restore toggle defaults\n' +
            '┃ _Names: key, env var, command or alias —_\n' +
            '┃ _e.g. statusview, anticall, AUTO_STATUS_LIKE_\n' +
            '╰══════════════════⊷'
        )
    }

    const name = (args[0] || '').toLowerCase()

    // .settings — list everything
    if (!args.length || name === 'status' || name === 'list' || name === 'show') {
        return reply(card())
    }

    // .settings reset — restore toggle defaults
    if (name === 'reset' || name === 'defaults') {
        resetToggles(data)
        await global.db.write()
        return reply('✅ *Toggle defaults restored.*\n\n' + card())
    }

    // .settings <toggle> [on/off]
    const toggle = findToggle(args[0])
    if (toggle) {
        let next
        if (args.length < 2) {
            next = !getToggle(data, toggle.key)
        } else {
            next = parseOnOff(args[1])
            if (next === null) {
                return reply(
                    '❌ Usage: *' + prefix + 'settings ' + toggle.key + ' on/off*\n\n' +
                    'Current: *' + toggle.label + '* is ' + onOff(getToggle(data, toggle.key))
                )
            }
        }
        setToggle(data, toggle.key, next)
        await global.db.write()
        return reply(
            `✅ *${toggle.label}: ${onOff(next)}*\n\n` +
            `${toggle.desc}.\n` +
            `_Also via ${toggle.command} · env ${toggle.env}_`
        )
    }

    // .settings <identity> <value> — set an identity field (never a secret)
    const field = findIdentity(args[0])
    if (field) {
        if (args.length < 2 || !args.slice(1).join(' ').trim()) {
            return reply(
                '❓ Usage: *' + prefix + 'settings ' + field.key + ' <value>*\n\n' +
                'Current *' + field.label + '*: ' + getIdentity(data, field.key)
            )
        }
        const value = args.slice(1).join(' ').trim()
        setIdentity(data, field.key, value)
        await global.db.write()
        return reply(`✅ *${field.label} set to:* ${value}`)
    }

    // Unknown name — never echo a possible secret back.
    const names = TOGGLES.map(t => t.key).join(', ')
    const idNames = IDENTITY_FIELDS.map(f => f.key).join(', ')
    return reply(
        '❌ Unknown setting: *' + args[0] + '*\n\n' +
        'Toggles: ' + names + '\n' +
        'Identity: ' + idNames + '\n\n' +
        'See *' + prefix + 'settings* for the full list.'
    )
}

handle.command = ['settings', 'botsettings', 'toggles']
handle.tags = ['settings']
handle.help = [
    'settings              — Show all bot toggles + identity + key status',
    'settings <name> on/off — Flip one toggle',
    'settings <field> <val> — Set an identity field',
    'settings reset        — Restore toggle defaults',
]
module.exports = handle
