// Plugins/chatbera.js
// ChatBera — trained on Developer Bera's real chats (Carl Tech, Grace H, Marisel, iddahtelewa)
// 412 messages | Auto-initialises with prebuilt profile

const { parseExport, generateStyleReply, getPrebuiltProfile } = require('../Library/actions/chatbera')
const { getToggle, setToggle } = require('../Library/lib/bot-settings')

async function ensurePrebuilt() {
    try {
        if (!global.db || !global.db.data) return
        if (!global.db.data.chatbera) global.db.data.chatbera = {}
        if (!global.db.data.chatbera.profile || !global.db.data.chatbera.profile.myMessages?.length) {
            const prebuilt = getPrebuiltProfile()
            global.db.data.chatbera.profile = prebuilt
            await global.db.write()
            console.log('[CHATBERA] Prebuilt profile loaded —', prebuilt.myMessages?.length, 'messages')
        }
    } catch (e) {
        console.error('[CHATBERA] ensurePrebuilt error:', e.message)
    }
}

// Delay startup so global.db is ready before we access it
setTimeout(() => ensurePrebuilt(), 5000)

// ── Correct signature: handler(m, ctx) where ctx contains conn ──────────
const handle = async (m, { conn, command, args, prefix, reply, isOwner } = {}) => {

    // ── chatbera on/off/status ────────────────────────────────────────────
    if (command === 'chatbera') {
        if (!isOwner) return reply('❌ Owner only.')
        const arg = args[0]?.toLowerCase()

        if (!arg || arg === 'status') {
            const isOn    = getToggle(global.db.data, 'chatbera')
            const perChatCount = Object.keys(global.db?.data?.chatbera?.enabled || {}).length
            const groupOn    = getToggle(global.db.data, 'chatberaGroups')
            const profile = global.db?.data?.chatbera?.profile || {}
            const msgs    = profile?.myMessages?.length || 412
            const mode    = global.db?.data?.settings?.mode || 'public'
            const bar     = isOn ? '▓▓▓▓▓▓▓▓▓▓' : '░░░░░░░░░░'
            return reply(
                '╭══〘 *🤖 BERA AI MODE* 〙═⊷\n' +
                '┃\n' +
                '┃  ' + (isOn ? '🟢' : '🔴') + ' Status  [' + bar + ']\n' +
                '┃  ' + (isOn ? '✅ AI is ON' : '❌ AI is OFF') + '\n' +
                '┃\n' +
                '┃ 🧠 Trained on: *' + msgs + ' messages*\n' +
                '┃ 🌐 Bot mode: *' + mode + '*\n' +
                '┃ 💬 Replies: *' + (isOn ? 'All DMs — as Bera' : 'Disabled') + '*\n' +
                '┃ 📍 Per-chat only: *' + perChatCount + ' chat(s)*\n' +
                '┃ 👥 Groups: *' + (groupOn ? 'ON' : 'OFF') + '*\n' +
                '┃\n' +
                '┃ Toggle: *' + prefix + 'chatbera on* / *' + prefix + 'chatbera off*\n' +
                '╰══════════════════⊷'
            )
        }

        if (arg === 'on') {
            if (!global.db.data.chatbera) global.db.data.chatbera = {}
            setToggle(global.db.data, 'chatbera', true)
            await global.db.write()
            await ensurePrebuilt()
            const profile = global.db.data.chatbera.profile || {}
            return reply(
                '╭══〘 *🎭 CHATBERA ON* 〙═⊷\n' +
                `┃ Replying as: *${profile?.myName || 'Developer Bera'}*\n` +
                `┃ Trained on: *${profile?.myMessages?.length || 412} messages*\n` +
                '┃ Status: 🟢 Active — all PMs\n' +
                '┃\n' +
                '┃ I will now reply to every\n' +
                '┃ message in English, Kiswahili or a mix.\n' +
                `┃ Turn off: *${prefix}chatbera off*\n` +
                '╰══════════════════⊷'
            )
        }

        if (arg === 'here') {
            if (!global.db.data.chatbera) global.db.data.chatbera = {}
            if (!global.db.data.chatbera.enabled) global.db.data.chatbera.enabled = {}
            const store = global.db.data.chatbera
            const sub = args[1]?.toLowerCase()
            // .chatbera here off — disable for the current chat only
            if (sub === 'off') {
                const target = m.chat || m.key?.remoteJid
                if (target && store.enabled[target]) delete store.enabled[target]
                await global.db.write()
                return reply('🎭 ChatBera OFF for this chat. The global setting is unchanged.')
            }
            // .chatbera here [number] — enable for this chat, or for a
            // person's chat when a phone number is given (usable from the
            // self-chat). A local 07… number is converted to 254….
            let target = m.chat || m.key?.remoteJid
            let label = 'this chat'
            if (sub && sub !== 'on') {
                let digits = String(args[1]).replace(/\D/g, '')
                if (digits.length === 10 && digits.startsWith('0')) digits = '254' + digits.slice(1)
                if (digits.length < 9) return reply('❓ Usage: *' + prefix + 'chatbera here* inside the chat, or *' + prefix + 'chatbera here 2547XXXXXXXX*')
                target = digits + '@s.whatsapp.net'
                label = '+' + digits
            }
            if (!target) return reply('❌ Could not tell which chat this is.')
            store.enabled[target] = true
            await global.db.write()
            const groupNote = target.endsWith('@g.us') && !store.groupEnabled
                ? '\nNote: this is a group and group replies are off globally, so this takes effect once group mode is on.'
                : ''
            return reply(
                '╭══〘 *🎭 CHATBERA — THIS CHAT* 〙═⊷\n' +
                '┃ Now replying as you in: *' + label + '*\n' +
                '┃ Global ChatBera stays ' + (store.globalEnabled ? 'ON' : 'OFF') + '.' + groupNote + '\n' +
                '┃ Turn off here: *' + prefix + 'chatbera here off*\n' +
                '╰══════════════════⊷'
            )
        }

        if (arg === 'group') {
            if (!global.db.data.chatbera) global.db.data.chatbera = {}
            const store = global.db.data.chatbera
            const sub = args[1]?.toLowerCase()
            if (sub === 'on' || sub === 'off') {
                setToggle(global.db.data, 'chatberaGroups', sub === 'on')
                await global.db.write()
                return reply(
                    '╭══〘 *🎭 CHATBERA — GROUPS ' + (store.groupEnabled ? 'ON' : 'OFF') + '* 〙═⊷\n' +
                    (store.groupEnabled
                        ? '┃ ChatBera can now reply in groups where it\n┃ is enabled — global on, or *' + prefix + 'chatbera here*\n┃ inside the group.\n'
                        : '┃ ChatBera will no longer reply in any group.\n') +
                    '┃ PMs are unaffected.\n' +
                    '╰══════════════════⊷'
                )
            }
            return reply('👥 Group replies are currently *' + (store.groupEnabled ? 'ON' : 'OFF') + '*. Use *' + prefix + 'chatbera group on/off*')
        }

        if (arg === 'off') {
            if (!global.db.data.chatbera) global.db.data.chatbera = {}
            setToggle(global.db.data, 'chatbera', false)
            global.db.data.chatbera.enabled = {}
            await global.db.write()
            return reply(
                '╭══〘 *🎭 CHATBERA OFF* 〙═⊷\n' +
                '┃ Status: 🔴 Disabled\n' +
                '┃ No longer auto-replying.\n' +
                `┃ Turn on: *${prefix}chatbera on*\n` +
                '╰══════════════════⊷'
            )
        }

        return reply(`❓ Usage: *${prefix}chatbera on/off/here/group/status*`)
    }

    // ── testbera <message> ────────────────────────────────────────────────
    if (command === 'testbera') {
        if (!isOwner) return reply('❌ Owner only.')
        const testMsg = args.join(' ')
        if (!testMsg) return reply(`Usage: *${prefix}testbera Hello how are you*`)
        await ensurePrebuilt()
        const profile = global.db?.data?.chatbera?.profile
        reply('🤔 Generating reply as you...')
        const result = await generateStyleReply(testMsg, profile)
        if (result.success) {
            return reply(`*Test Reply:*\n${result.reply}`)
        } else {
            return reply('❌ Failed to generate: ' + (result.error || 'unknown error'))
        }
    }

    // ── mystyle / chatstyle ───────────────────────────────────────────────
    if (command === 'mystyle' || command === 'chatstyle') {
        if (!isOwner) return reply('❌ Owner only.')
        await ensurePrebuilt()
        const profile = global.db?.data?.chatbera?.profile || {}
        const stats = profile.stats || {}
        return reply(
            '╭══〘 *🧬 YOUR CHAT STYLE* 〙═⊷\n' +
            `┃ Name: *${profile.myName || 'Developer Bera'}*\n` +
            `┃ Messages trained: *${profile.myMessages?.length || 412}*\n` +
            `┃ Emoji rate: *${stats.emojiRate || '96%'}*\n` +
            `┃ Punctuation rate: *${stats.punctuationRate || '3%'}*\n` +
            `┃ Avg msg length: *${stats.avgLength || '12 words'}*\n` +
            `┃ Top words: *${(stats.topWords || ['mkuu','bana','naah','😂']).slice(0,4).join(', ')}*\n` +
            '╰══════════════════⊷'
        )
    }

    // ── trainbera ─────────────────────────────────────────────────────────
    if (command === 'trainbera') {
        if (!isOwner) return reply('❌ Owner only.')
        if (!m.quoted?.message) {
            return reply(
                '╭══〘 *📚 TRAIN CHATBERA* 〙═⊷\n' +
                '┃ Reply to an exported chat .txt file\n' +
                '┃ with this command to train me.\n' +
                '┃\n' +
                '┃ Or use the built-in prebuilt profile\n' +
                '┃ (already loaded — 412 real messages)\n' +
                '╰══════════════════⊷'
            )
        }
        try {
            reply('📖 Reading chat export...')
            const media = await conn.downloadMediaMessage(m.quoted)
            const text = media.toString('utf8')
            const myName = args[0] || 'Developer Bera'
            const result = parseExport(text, myName)
            if (!result.myMessages || result.myMessages.length < 5) {
                return reply('❌ Could not find enough messages. Make sure you exported the chat as .txt and reply to the file.')
            }
            if (!global.db.data.chatbera) global.db.data.chatbera = {}
            global.db.data.chatbera.profile = result
            await global.db.write()
            return reply(
                `✅ *Training complete!*\n` +
                `📊 ${result.myMessages.length} messages from you extracted\n` +
                `🗓️ Date range: ${result.dateRange || 'N/A'}\n` +
                `🔤 Your name used: ${myName}`
            )
        } catch (e) {
            return reply('❌ Error reading file: ' + e.message)
        }
    }

    // ── clearstyle / clearbera ─────────────────────────────────────────────
    if (command === 'clearstyle' || command === 'clearbera') {
        if (!isOwner) return reply('❌ Owner only.')
        if (global.db.data.chatbera) {
            delete global.db.data.chatbera.profile
            await global.db.write()
        }
        await ensurePrebuilt()
        return reply('🔄 Style reset to prebuilt profile (412 real messages from 4 chats).')
    }
}

handle.command = ['chatbera', 'trainbera', 'setmyname', 'mystyle', 'chatstyle', 'testbera', 'clearstyle', 'clearbera']
handle.tags = ['chatbera']

// ── .ai — Atassa-style AI mode toggle ─────────────────────────
const handleAi = async (m, { args, prefix, reply, isOwner } = {}) => {
    if (!isOwner) return reply('\u274C Owner only.')
    const arg = (args[0] || '').toLowerCase()
    if (!global.db.data.chatbera) global.db.data.chatbera = {}
    if (arg === 'on')  { global.db.data.chatbera.globalEnabled = true;  await global.db.write() }
    if (arg === 'off') { global.db.data.chatbera.globalEnabled = false; await global.db.write() }
    const isOn   = global.db.data.chatbera.globalEnabled || false
    const profile = global.db.data.chatbera.profile || {}
    const msgs   = profile && profile.myMessages && profile.myMessages.length || 412
    const mode   = global.db && global.db.data && global.db.data.settings && global.db.data.settings.mode || 'public'
    const bar    = isOn ? '\u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593' : '\u2591\u2591\u2591\u2591\u2591\u2591\u2591\u2591\u2591\u2591'
    return reply(
        '\u256d\u2550\u2550\u300a *\u{1F916} BERA AI MODE* \u300b\u2550\u27B7\n' +
        '\u2503\n' +
        '\u2503  ' + (isOn ? '\u{1F7E2}' : '\u{1F534}') + '  AI   [' + bar + ']\n' +
        '\u2503  ' + (isOn ? '\u2705 AI is ON  \u2014 replying as Bera' : '\u274C AI is OFF') + '\n' +
        '\u2503\n' +
        '\u2503 \u{1F9E0} Trained on: *' + msgs + ' messages*\n' +
        '\u2503 \u{1F310} Bot mode: *' + mode + '*\n' +
        '\u2503\n' +
        '\u2503 *' + prefix + 'ai on*   \u2014 turn on\n' +
        '\u2503 *' + prefix + 'ai off*  \u2014 turn off\n' +
        '\u2570\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u27B7'
    )
}
handleAi.command = ['ai']
handleAi.tags    = ['chatbera']

module.exports = handle
