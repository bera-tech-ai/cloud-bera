// Bera AI — Unified bot settings plugin
// Commands: .settings .botsettings .toggles
//
// One owner-only panel for every bot toggle (Library/lib/bot-settings.js
// is the single source of truth — this file never duplicates the list):
//   .settings                  — show all toggles with ON/OFF + command
//   .settings <name> on/off    — flip one toggle by key, env name, command
//                                or alias (e.g. .settings statusview off,
//                                .settings viewonce on)
//   .settings <name>           — flip one toggle (no on/off given)
//   .settings reset            — restore all toggles to their defaults
//
// The per-toggle commands (.sv, .sl, .autobio, .autotyping, .chatbera, …)
// keep working — they write the same keys through the same module.

const { TOGGLES, findToggle, getToggle, setToggle, resetToggles, parseOnOff } = require('../Library/lib/bot-settings')

const handle = async (m, { args, prefix, reply, isOwner } = {}) => {
    if (!isOwner) return reply('❌ Owner only.')
    if (!global.db?.data) return reply('❌ Database not ready yet.')
    const data = global.db.data
    if (!data.settings) data.settings = {}

    const onOff = v => v ? 'ON ✅' : 'OFF ❌'

    const card = () => {
        const lines = TOGGLES.map(t => {
            const state = getToggle(data, t.key)
            const mark = state ? '🟢' : '🔴'
            return `┃ ${mark} *${t.label}:* ${onOff(state)}\n┃    ${t.desc}\n┃    _${t.command} · env ${t.env} (default ${t.default ? 'ON' : 'OFF'})_`
        })
        return (
            '╭══〘 *⚙️ BOT SETTINGS* 〙═⊷\n' +
            '┃\n' +
            lines.join('\n┃\n') + '\n' +
            '┃\n' +
            '┃ *Usage:*\n' +
            '┃ *' + prefix + 'settings <name> on/off* — flip one\n' +
            '┃ *' + prefix + 'settings reset* — restore defaults\n' +
            '┃ _Names: key, env var, command or alias —_\n' +
            '┃ _e.g. statusview, viewonce, BERA_STATUS_LIKE_\n' +
            '╰══════════════════⊷'
        )
    }

    const name = (args[0] || '').toLowerCase()

    // .settings — list everything
    if (!args.length || name === 'status' || name === 'list' || name === 'show') {
        return reply(card())
    }

    // .settings reset — restore defaults
    if (name === 'reset' || name === 'defaults') {
        resetToggles(data)
        await global.db.write()
        return reply('✅ *Settings reset to defaults.*\n\n' + card())
    }

    // .settings <name> [on/off]
    const toggle = findToggle(args[0])
    if (!toggle) {
        const names = TOGGLES.map(t => t.key).join(', ')
        return reply(
            '❌ Unknown setting: *' + args[0] + '*\n\n' +
            'Available: ' + names + '\n\n' +
            'See *' + prefix + 'settings* for the full list.'
        )
    }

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

handle.command = ['settings', 'botsettings', 'toggles']
handle.tags = ['settings']
handle.help = [
    'settings              — Show all bot toggles',
    'settings <name> on/off — Flip one toggle',
    'settings reset        — Restore defaults',
]
module.exports = handle
