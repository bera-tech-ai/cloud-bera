const config = require('../Config')
const { isAuthorized } = require('../Auth')
const { getUser } = require('../Database')
const { getAccessContext, authorizeCommand } = require('../Library/lib/permissions')
const fs = require('fs')
const path = require('path')
const { sendGroupReply } = require('../Library/lib/group-mentions')
const { formatBeraCard } = require('../Library/lib/bera-card')
const { getInteractiveReply } = require('../Library/lib/interactive-replies')
const waActions = require('../Library/lib/wa-actions')
const { assertAccepted, BAILEYS_ACCEPTED_MESSAGE, PIN_ACCEPTED_MESSAGE } = require('../Library/lib/truthful-status')
const referents = require('../Library/lib/referents')
const agentDispatch = require('../Library/lib/agent-dispatch')
const { buildCommandMap: buildRegistryMap, RegistryCollisionError } = require('../Library/lib/command-registry')
const { groupGuardEnabled, getToggle, setToggle } = require('../Library/lib/bot-settings')
const { unwrapMessageContent } = require('../Library/lib/message-content')

const delay = (ms) => new Promise(r => setTimeout(r, ms))

// Pre-warm library modules so first command has zero load delay
try { require('../Library/actions/music') } catch {}
try { require('../Library/actions/search') } catch {}
try { require('../Library/actions/chatbera') } catch {}
try { require('gifted-btns') } catch {}

const _seenMsgIds = new Set()

const commandFiles = ['general', 'bera', 'group', 'admin', 'media', 'berahost', 'gifted', 'key', 'pterodactyl', 'tools']
const handlers = commandFiles.map(f => {
    const handler = require(`../Commands/${f}`)
    try { handler.__source = `Commands/${f}.js` } catch {}
    return handler
})

const loadPlugins = () => {
    const pluginDir = path.resolve('./Plugins')
    if (!fs.existsSync(pluginDir)) return
    const files = fs.readdirSync(pluginDir).filter(f => f.endsWith('.js') && f !== 'example.js').sort()
    for (const file of files) {
        try {
            const plugin = require(path.join(pluginDir, file))
            const isFunc = plugin && typeof plugin === 'function'
            const isObj  = plugin && typeof plugin === 'object' && (plugin.command || plugin.commands || plugin.all || plugin.run)
            if (isFunc || isObj) {
                try { plugin.__source = `Plugins/${file}` } catch {}
                handlers.push(plugin)
                console.log(`[PLUGIN] Loaded: ${file}`)
            } else {
                console.log(`[PLUGIN] Skipped (bad export): ${file}`)
            }
        } catch (e) {
            console.error(`[PLUGIN] Failed to load ${file}: ${e.message}`)
        }
    }
}
loadPlugins()

// Init background monitor engine
try {
    const { init: initMonitor } = require('../Library/lib/monitor')
    initMonitor()
} catch (e) { console.error('[monitor] init error:', e.message) }

// Phase 2 (§18): strict registry. buildRegistryMap() throws on a Bera-vs-Bera
// collision in strict mode. The 162 pre-existing duplicate registrations are
// declared explicitly in Library/lib/shadowed-commands.json (winner +
// shadowed sources, first handler wins — unchanged behaviour), so startup is
// clean; any NEW or changed duplicate is not in that declaration and still
// logs loudly here, and fails startup with BERA_STRICT_REGISTRY=1.
let registryCollisions = []
let registryShadowed = []
const buildCommandMap = () => {
    let declaredShadowed = {}
    try { declaredShadowed = require('../Library/lib/shadowed-commands.json') } catch {}
    const { map, collisions, shadowed } = buildRegistryMap(handlers, {
        strict: process.env.BERA_STRICT_REGISTRY === '1',
        shadowed: declaredShadowed,
    })
    registryCollisions = collisions
    registryShadowed = shadowed
    for (const collision of collisions) {
        console.error(`[registry] COLLISION .${collision.name} claimed by ${collision.owners.join(' vs ')} — first handler wins`)
    }
    if (collisions.length) console.error(`[registry] ${collisions.length} undeclared Bera-vs-Bera collision(s); declare them in Library/lib/shadowed-commands.json or set BERA_STRICT_REGISTRY=1 to fail on them`)
    console.log(`[registry] ${map.size} commands registered; ${shadowed.length} declared shadowed duplicate(s) resolved first-wins`)
    return map
}
const getRegistryCollisions = () => registryCollisions
const getRegistryShadowed = () => registryShadowed

let commandMap = buildCommandMap()
try {
    const importedCommandBridge = require('../Library/lib/xadon-bridge')
    const imported = importedCommandBridge.register(commandMap)
    console.log(`[Bera extra commands] Loaded ${imported.total} commands; added ${imported.direct} direct commands; ${imported.privileged} privileged commands are gated`)
} catch (error) {
    console.error('[Bera extra commands] Import disabled:', error.message)
}

const getPrefix = () => {
    try {
        const saved = global.db?.data?.settings?.prefix
        if (saved !== undefined && saved !== null && saved !== '') return saved
    } catch {}
    return config.prefix
}

// Legacy commands often call conn.sendMessage({ text }) directly instead of
// ctx.reply(). Keep those commands on the same response-card path without
// touching media, reactions, documents, polls, or other structured payloads.
const cardConnection = (conn, message, title, subtitle) => new Proxy(conn, {
    get(target, property) {
        if (property !== 'sendMessage') {
            const value = target[property]
            return typeof value === 'function' ? value.bind(target) : value
        }
        return (jid, content, options) => {
            if (content && typeof content === 'object' && typeof content.text === 'string' && content.raw !== true && content.card !== false) {
                const { raw, card, cardTitle, cardSubtitle, cardType, cardStatus, cardFooter, ...payload } = content
                content = {
                    ...payload,
                    text: formatBeraCard(content.text, {
                        title: cardTitle || title,
                        subtitle: cardSubtitle || subtitle,
                        type: cardType,
                        status: cardStatus,
                        footer: cardFooter,
                    })
                }
            }
            return target.sendMessage(jid, content, options)
        }
    }
})

const smsg = (conn, m) => {
    if (!m) return m
    // Unwrap deviceSentMessage/ephemeral/viewOnce/etc. — the owner's own
    // self-chat messages arrive wrapped, and reading the wrapper directly
    // yields m.text="" so the fromMe guard drops real commands.
    const M = unwrapMessageContent(m.message)
    if (!m.message) return m

    m.mtype = Object.keys(M).find(k => k !== 'messageContextInfo') || ''
    m.msg = M[m.mtype] || {}

    m.text = getInteractiveReply(m.msg) || m.msg?.text || m.msg?.caption || m.msg?.conversation ||
        (m.mtype === 'conversation' ? M.conversation : '') || ''
    m.mimetype = m.msg?.mimetype || ''
    m.body = m.text

    if (m.msg?.contextInfo?.quotedMessage) {
        const q = m.msg.contextInfo.quotedMessage
        const qtype = Object.keys(q).find(k => k !== 'messageContextInfo') || ''
        const qSender = m.msg.contextInfo.participant || m.msg.contextInfo.remoteJid || m.key?.remoteJid || ''
        m.quoted = {
            id: m.msg.contextInfo.stanzaId,
            sender: qSender,
            text: q[qtype]?.text || q[qtype]?.caption || (qtype === 'conversation' ? q.conversation : '') || '',
            body: q[qtype]?.text || q[qtype]?.caption || (qtype === 'conversation' ? q.conversation : '') || '',
            mimetype: q[qtype]?.mimetype || '',
            mtype: qtype,
            message: q,
            key: {
                remoteJid: m.key?.remoteJid || '',
                id: m.msg.contextInfo.stanzaId || '',
                participant: qSender,
                fromMe: false
            }
        }
    } else {
        m.quoted = null
    }

    m.sender = m.key?.fromMe
        ? (conn.user?.id || '').replace(/:[0-9]+@/, '@')
        : (m.key?.participant || m.key?.remoteJid || '')

    m.chat = m.key?.remoteJid || ''
    m.fromMe = m.key?.fromMe || false
    m.isGroup = m.chat?.endsWith('@g.us') || false
    m.pushName = m.pushName || ''
    m.mentionedJid = m.msg?.contextInfo?.mentionedJid || []
    m.isBeraMentioned = m.mentionedJid.some(j => String(j).split(':')[0] === String(conn.user?.id || '').split(':')[0])
    m.quotedText = m.quoted?.text || ''

    return m
}

const checkLimit = (user, isOwner) => {
    return { ok: true }
}

const checkAutoReply = async (conn, m, text) => {
    const autoReplies = global.db?.data?.settings?.autoReplies || {}
    const lower = text.toLowerCase()
    for (const [keyword, response] of Object.entries(autoReplies)) {
        if (lower.includes(keyword.toLowerCase())) {
            await sendGroupReply(conn, m, response, { cardTitle: 'AUTO REPLY', cardSubtitle: 'BERA AUTOMATION' })
            return true
        }
    }
    return false
}

const sendOptInVoiceReply = async (conn, m, text, languagePreference = 'en', opts = {}) => {
    if (!conn?.sendMessage || !m?.chat) return false
    const sender = String(m.sender || '').replace(/:\d+@/, '@').toLowerCase()
    const prefs = global.db?.data?.chatbera || {}
    // PMs: per-user opt-in (.voice auto on / "from now on use voice").
    // Groups: per-chat opt-in — only the owner can switch it on, so one
    // member can't make the bot voice-note a whole group.
    // opts.force skips the opt-in gate for callers that made their own
    // decision (the ChatBera voice-reply rule); length/TTS failure handling
    // and the bot-sent voice registry marking below apply either way.
    const voiceOn = opts.force === true ? true : (m.isGroup ? prefs.voiceChats?.[m.chat] === true : prefs.voiceReplies?.[sender] === true)
    if (!voiceOn) return false
    try {
        const { fetchTts, resolveSpeechLanguage, toSpeechText } = require('../Library/actions/tts')
        // Speak the words, not the card frame: long/formatted replies and
        // empty-after-cleaning replies fall back to text.
        const speakable = toSpeechText(text)
        if (!speakable || speakable.length > 1200) return false
        const audio = await fetchTts(speakable, resolveSpeechLanguage(speakable, languagePreference))
        const sent = await conn.sendMessage(m.chat, { audio, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: m })
        // Register the bot's own voice note so auto-listen never transcribes it back (self-bot loop guard).
        require('../Library/actions/voice-listen').markBotSentVoice(sent?.key?.id)
        return true
    } catch (error) {
        console.error('[VOICE REPLY]', error?.message || 'voice generation failed')
        return false
    }
}

// ── Anti-spam tracker (in-memory) ─────────────────────────────────────────
const spamTracker = new Map()
const spamWarned  = new Set()

const checkAntiSpam = async (conn, m, isOwner) => {
    if (!m.isGroup || isOwner || m.fromMe) return false
    const antispamOn = global.db?.data?.settings?.[`antispam_${m.chat}`]
    if (!antispamOn) return false

    const key = `${m.chat}:${m.sender}`
    const now = Date.now()
    const WINDOW = 5000
    const MAX    = 5

    const timestamps = (spamTracker.get(key) || []).filter(t => now - t < WINDOW)
    timestamps.push(now)
    spamTracker.set(key, timestamps)

    if (timestamps.length >= MAX) {
        const num = m.sender.split('@')[0]
        if (spamWarned.has(key)) {
            spamWarned.delete(key)
            spamTracker.delete(key)
            try {
                await conn.sendMessage(m.chat, {
                    text: `🚫 @${num} has been removed for spamming.`,
                    mentions: [m.sender]
                })
                await conn.groupParticipantsUpdate(m.chat, [m.sender], 'remove')
            } catch {}
            return true
        } else {
            spamWarned.add(key)
            setTimeout(() => spamWarned.delete(key), 30000)
            try {
                await conn.sendMessage(m.chat, {
                    text: `⚠️ @${num} — *Slow down!* You're sending messages too fast.\nNext offence: auto-kick.`,
                    mentions: [m.sender]
                })
            } catch {}
        }
    }
    return false
}

// ── In-memory message cache for reaction triggers ─────────────────────────
const msgCache = new Map()
const CACHE_SIZE = 200

const cacheMessage = (m) => {
    if (!m?.key?.id) return
    msgCache.set(m.key.id, {
        text: m.text || '',
        sender: m.sender,
        chat: m.chat,
        hasImage: /image/.test(m.mimetype || ''),
        mimetype: m.mimetype || '',
        msg: m.msg,
        key: m.key,
        message: m.message
    })
    if (msgCache.size > CACHE_SIZE) {
        const oldest = msgCache.keys().next().value
        msgCache.delete(oldest)
    }
}

const handleReaction = async (conn, reactionMsg) => {
    try {
        const rx = reactionMsg?.message?.reactionMessage
        if (!rx?.text) return

        const emoji    = rx.text
        const origId   = rx.key?.id
        const sender   = reactionMsg.key?.participant || reactionMsg.key?.remoteJid || ''
        const chat     = reactionMsg.key?.remoteJid || ''
        if (!origId || !sender || !chat) return

        const orig = msgCache.get(origId)
        if (!orig) return

        const { webSearch }              = require('../Library/actions/search')
        const { translate }              = require('../Library/actions/translate')
        const { generateImage }          = require('../Library/actions/imagegen')
        const { searchAndDownload }      = require('../Library/actions/music')
        const { analyzeImageFromBuffer } = require('../Library/actions/vision')

        const react = (e) => conn.sendMessage(chat, { react: { text: e, key: reactionMsg.key } }).catch((err) => { console.error('[HANDLER] Reaction send failed:', err?.message || err) })

        if (emoji === '🌐' && orig.text) {
            await react('⏳')
            const res = await translate(orig.text, 'English')
            if (res.success) {
                await conn.sendMessage(chat, { text: `🌐 *Translated:*\n\n${res.result}` }, { quoted: reactionMsg })
                await react('✅')
            } else await react('❌')

        } else if (emoji === '🎵' && orig.text) {
            await react('⏳')
            const res = await searchAndDownload(orig.text.slice(0, 100))
            if (res.success && res.audioUrl) {
                await conn.sendMessage(chat, {
                    audio: { url: res.audioUrl },
                    mimetype: 'audio/mp4',
                    ptt: false,
                    fileName: `${res.title || 'audio'}.mp3`
                }, { quoted: reactionMsg })
                await react('✅')
            } else await react('❌')

        } else if (emoji === '🎨' && orig.text) {
            await react('⏳')
            const res = await generateImage(orig.text.slice(0, 300))
            if (res.success) {
                const caption = `🎨 *${orig.text.slice(0, 80)}*`
                if (res.buffer) await conn.sendMessage(chat, { image: res.buffer, caption }, { quoted: reactionMsg })
                else if (res.url) await conn.sendMessage(chat, { image: { url: res.url }, caption }, { quoted: reactionMsg })
                await react('✅')
            } else await react('❌')

        } else if (emoji === '👁️' || emoji === '🔍') {
            if (orig.hasImage) {
                await react('⏳')
                try {
                    const buf = await conn.downloadMediaMessage({ key: orig.key, message: orig.message })
                    const res = await analyzeImageFromBuffer(buf, 'Describe and analyse this image in detail.')
                    if (res.success) {
                        await conn.sendMessage(chat, { text: `👁️ *Image Analysis:*\n\n${res.result}` }, { quoted: reactionMsg })
                        await react('✅')
                    } else await react('❌')
                } catch { await react('❌') }
            } else if (orig.text && emoji === '🔍') {
                await react('⏳')
                const res = await webSearch(orig.text.slice(0, 200))
                if (res.success && res.results?.length) {
                    // web-search returns { results } (not `result`); format it.
                    const { formatSearchResults } = require('../Library/actions/web-search')
                    await conn.sendMessage(chat, { text: formatSearchResults(orig.text.slice(0, 200), res) }, { quoted: reactionMsg })
                    await react('✅')
                } else await react('❌')
            }
        }
    } catch (e) {
        console.error('[REACTION]', e.message)
    }
}

const checkAntiLink = async (conn, m, text, isOwner) => {
    if (!m.isGroup) return false
    const hasLink = /chat\.whatsapp\.com\//i.test(text)
    if (!hasLink) return false
    const antilinkOn = global.db?.data?.settings?.[`antilink_${m.chat}`]
    if (!antilinkOn) return false
    if (isOwner) return false
    try {
        await conn.sendMessage(m.chat, { delete: m.key })
        await conn.sendMessage(m.chat, {
            text: `⚠️ @${m.sender.split('@')[0]} — Group links are not allowed here.`,
            mentions: [m.sender]
        })
    } catch {}
    return true
}

// ── Anti-ViewOnce: silently re-send view-once media (sender is never notified) ─
const VIEW_ONCE_TYPES = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'])

const checkAntiViewOnce = async (conn, m) => {
    try {
        if (m.key?.fromMe) return
        const chat = m.chat
        const raw  = m.message || {}

        // Detect any view-once wrapper
        const isViewOnce = VIEW_ONCE_TYPES.has(m.mtype)
            || Object.keys(raw).some(k => VIEW_ONCE_TYPES.has(k))
            || m.msg?.viewOnce === true

        if (!isViewOnce) return

        const settingKey = m.isGroup ? `antiviewonce_${chat}` : 'antiviewonce'
        if (!global.db?.data?.settings?.[settingKey]) return

        // Extract inner image/video/audio
        let imageMsg = null, videoMsg = null, audioMsg = null
        for (const wrapKey of VIEW_ONCE_TYPES) {
            const wrapper = raw[wrapKey]
            if (!wrapper) continue
            const inner = wrapper.message || wrapper
            imageMsg = imageMsg || inner.imageMessage || null
            videoMsg = videoMsg || inner.videoMessage || null
            audioMsg = audioMsg || inner.audioMessage || null
        }
        // Direct msg fallback
        if (!imageMsg && !videoMsg && !audioMsg && m.msg) {
            const mime = m.msg?.mimetype || ''
            if (mime.startsWith('video'))      videoMsg = m.msg
            else if (mime.startsWith('audio')) audioMsg = m.msg
            else                               imageMsg = m.msg
        }
        if (!imageMsg && !videoMsg && !audioMsg) return

        // Download — try multiple strategies silently
        const mediaMsg = imageMsg || videoMsg || audioMsg
        const mediaType = imageMsg ? 'image' : videoMsg ? 'video' : 'audio'
        let buf = null
        try {
            const { downloadContentFromMessage } = require('@lordeagle21/baileys')
            const stream = await downloadContentFromMessage(mediaMsg, mediaType)
            const chunks = []
            for await (const chunk of stream) chunks.push(chunk)
            buf = Buffer.concat(chunks)
        } catch {}
        if (!buf || buf.length === 0) {
            buf = await conn.downloadMediaMessage({
                key: m.key,
                message: raw.viewOnceMessage?.message
                       || raw.viewOnceMessageV2?.message
                       || raw.viewOnceMessageV2Extension?.message
                       || raw
            }).catch(() => null)
        }
        if (!buf || buf.length === 0) return

        // Send silently — no caption, no mention, no alert text
        if (imageMsg)      await conn.sendMessage(chat, { image: buf }).catch(() => {})
        else if (videoMsg) await conn.sendMessage(chat, { video: buf }).catch(() => {})
        else if (audioMsg) await conn.sendMessage(chat, { audio: buf, mimetype: 'audio/ogg; codecs=opus' }).catch(() => {})
    } catch {}
}

// ── Anti-Badwords enforcement ──────────────────────────────────────────────
const checkAntiBadwords = async (conn, m, text, isOwner) => {
    if (!m.isGroup || !text || isOwner) return false
    const antibadOn = global.db?.data?.settings?.[`antibad_${m.chat}`]
    if (!antibadOn) return false
    const badwordList = global.db?.data?.settings?.[`badwords_${m.chat}`] || []
    if (!badwordList.length) return false
    const lower = text.toLowerCase()
    const found = badwordList.find(w => lower.includes(w.toLowerCase()))
    if (!found) return false
    try {
        await conn.sendMessage(m.chat, { delete: m.key })
        await conn.sendMessage(m.chat, {
            text: `🤬 @${m.sender.split('@')[0]} — *Bad word detected* and message removed. Please keep it clean!`,
            mentions: [m.sender]
        })
    } catch {}
    return true
}

// ── Anti-Delete: cache + re-send ───────────────────────────────────────────
const _deletedMsgCache = new Map()
const ANTI_DEL_CACHE_SIZE = 500

const cacheForAntiDelete = (m, chat) => {
    if (!m?.key?.id || !chat) return
    const textContent = m.text || m.body || ''
    const hasMedia = !!(m.mimetype || m.msg?.imageMessage || m.msg?.videoMessage || m.msg?.audioMessage || m.msg?.documentMessage || m.msg?.stickerMessage)
    if (!textContent && !hasMedia) return
    _deletedMsgCache.set(m.key.id, {
        chat,
        sender: m.sender || m.key?.participant || m.key?.remoteJid,
        text: textContent,
        mimetype: m.mimetype,
        hasMedia,
        msg: m.msg || m.message,
        timestamp: Date.now()
    })
    if (_deletedMsgCache.size > ANTI_DEL_CACHE_SIZE) {
        const oldest = _deletedMsgCache.keys().next().value
        _deletedMsgCache.delete(oldest)
    }
}

const handleAntiDelete = async (conn, deleteEvent) => {
    try {
        const keys = deleteEvent?.keys || deleteEvent?.['messages.delete']?.keys || []
        for (const key of keys) {
            const chat  = key.remoteJid
            const msgId = key.id
            if (!chat || !msgId) continue
            const antidelOn = groupGuardEnabled({
                settings: global.db?.data?.settings,
                groups: global.db?.data?.groups,
                inMemory: global.beraGroupSettings,
            }, chat, 'antidelete')
            if (!antidelOn) continue
            const cached = _deletedMsgCache.get(msgId)
            if (!cached) continue
            const deleterNum = key.participant || key.remoteJid || 'someone'
            const num = cached.sender?.split('@')[0] || 'them'
            const header = `🗑️ *Anti-Delete Alert*\n📌 @${num} deleted a message:\n\n`
            try {
                if (cached.text) {
                    await conn.sendMessage(chat, {
                        text: header + cached.text,
                        mentions: [cached.sender]
                    })
                } else if (cached.hasMedia && cached.msg) {
                    const imgMsg = cached.msg?.imageMessage
                    const vidMsg = cached.msg?.videoMessage
                    const audMsg = cached.msg?.audioMessage
                    const docMsg = cached.msg?.documentMessage
                    const stkMsg = cached.msg?.stickerMessage
                    await conn.sendMessage(chat, { text: header, mentions: [cached.sender] })
                    if (imgMsg)      await conn.sendMessage(chat, { image: imgMsg,  caption: '🗑️ Deleted image' }).catch(() => {})
                    else if (vidMsg) await conn.sendMessage(chat, { video: vidMsg,  caption: '🗑️ Deleted video' }).catch(() => {})
                    else if (audMsg) await conn.sendMessage(chat, { audio: audMsg,  mimetype: 'audio/ogg; codecs=opus' }).catch(() => {})
                    else if (docMsg) await conn.sendMessage(chat, { document: docMsg, fileName: docMsg.fileName || 'file' }).catch(() => {})
                    else if (stkMsg) await conn.sendMessage(chat, { sticker: stkMsg }).catch(() => {})
                }
            } catch {}
        }
    } catch {}
}

// ── Anti-Edit: reveal original when someone edits a message ───────────────
const handleAntiEdit = async (conn, updateEvent) => {
    try {
        const updates = updateEvent?.updates || updateEvent || []
        for (const update of updates) {
            const chat = update?.key?.remoteJid
            if (!chat) continue
            const antieditOn = groupGuardEnabled({
                settings: global.db?.data?.settings,
                groups: global.db?.data?.groups,
                inMemory: global.beraGroupSettings,
            }, chat, 'antiedit')
            if (!antieditOn) continue
            const editContent = update?.update?.message?.editedMessage || update?.message?.editedMessage
            if (!editContent) continue
            const origId   = editContent?.message?.protocolMessage?.key?.id
                           || editContent?.protocolMessage?.key?.id
            const newText  = editContent?.message?.conversation
                           || editContent?.message?.extendedTextMessage?.text
                           || editContent?.conversation
                           || editContent?.extendedTextMessage?.text
            if (!newText) continue
            const cached  = origId ? _deletedMsgCache.get(origId) : null
            const sender  = update?.key?.participant || update?.key?.remoteJid
            const num     = sender?.split('@')[0] || '?'
            const origTxt = cached?.text || '_(original not cached)_'
            await conn.sendMessage(chat, {
                text: `✏️ *Anti-Edit Alert*\n@${num} edited their message:\n\n*Before:* ${origTxt}\n*After:* ${newText}`,
                mentions: [sender]
            })
        }
    } catch {}
}

const handleGroupEvents = async (conn, event) => {
    try {
        const updates = event['group-participants.update']
        if (!updates) return
        for (const update of updates) {
            const { id: chat, participants, action } = update

            // ── Welcome / Goodbye ───────────────────────────────────────────
            if (action === 'add') {
                const welcomeOn = global.db?.data?.settings?.[`welcome_${chat}`]
                    || global.db?.data?.groups?.[chat]?.welcome
                if (welcomeOn) {
                    for (const jid of participants) {
                        const name = jid.split('@')[0]
                        try {
                            const meta = await conn.groupMetadata(chat)
                            const customMsg = global.db?.data?.settings?.[`welcomemsg_${chat}`]
                                || global.beraGroupSettings?.[chat]?.welcome
                            const msg = customMsg
                                ? customMsg.replace('{name}', `@${name}`).replace('{group}', meta.subject).replace('{count}', meta.participants.length)
                                : `👋 Welcome @${name} to *${meta.subject}*!\n\nWe're glad to have you here. Feel free to introduce yourself!`
                            await conn.sendMessage(chat, { text: msg, mentions: [jid] })
                        } catch {}
                    }
                }
            }

            if (action === 'remove') {
                const byeOn = global.db?.data?.settings?.[`bye_${chat}`]
                    || global.db?.data?.groups?.[chat]?.bye
                if (byeOn) {
                    for (const jid of participants) {
                        const name = jid.split('@')[0]
                        try {
                            const meta = await conn.groupMetadata(chat)
                            const customMsg = global.db?.data?.settings?.[`byemsg_${chat}`]
                                || global.beraGroupSettings?.[chat]?.bye
                            const msg = customMsg
                                ? customMsg.replace('{name}', `@${name}`).replace('{group}', meta.subject)
                                : `👋 *${name}* has left *${meta.subject}*. Goodbye!`
                            await conn.sendMessage(chat, { text: msg, mentions: [jid] })
                        } catch {}
                    }
                }
            }

            // ── Anti-Promote: reverse unauthorized admin grants ─────────────
            if (action === 'promote') {
                const antiprOn = global.db?.data?.settings?.[`antipromote_${chat}`]
                if (!antiprOn) continue
                try {
                    const meta  = await conn.groupMetadata(chat)
                    const botJid = conn.user?.id?.split(':')[0] + '@s.whatsapp.net'
                    const botIsAdmin = meta.participants.some(p => p.id === botJid && p.admin)
                    if (!botIsAdmin) continue
                    for (const jid of participants) {
                        await conn.groupParticipantsUpdate(chat, [jid], 'demote')
                        await conn.sendMessage(chat, {
                            text: `🚫 *Anti-Promote*: @${jid.split('@')[0]} was promoted without authorization — demoted back.`,
                            mentions: [jid]
                        })
                    }
                } catch {}
            }

            // ── Anti-Demote: reverse unauthorized admin removal ─────────────
            if (action === 'demote') {
                const antidmOn = global.db?.data?.settings?.[`antidemote_${chat}`]
                if (!antidmOn) continue
                try {
                    const meta  = await conn.groupMetadata(chat)
                    const botJid = conn.user?.id?.split(':')[0] + '@s.whatsapp.net'
                    const botIsAdmin = meta.participants.some(p => p.id === botJid && p.admin)
                    if (!botIsAdmin) continue
                    for (const jid of participants) {
                        await conn.groupParticipantsUpdate(chat, [jid], 'promote')
                        await conn.sendMessage(chat, {
                            text: `🚫 *Anti-Demote*: @${jid.split('@')[0]} was demoted without authorization — restored to admin.`,
                            mentions: [jid]
                        })
                    }
                } catch {}
            }
        }
    } catch {}
}

// ── DB write debounce — batch writes instead of writing on every command ───
let dbWriteTimer = null
const debouncedDbWrite = () => {
    if (dbWriteTimer) clearTimeout(dbWriteTimer)
    dbWriteTimer = setTimeout(async () => {
        try { await global.db.write() } catch {}
    }, 2000)
}

const toMsgTs = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : 0 }
    if (v && typeof v.toNumber === 'function') { const n = v.toNumber(); return Number.isFinite(n) ? n : 0 }
    if (v && typeof v.toString === 'function') { const n = Number(v.toString()); return Number.isFinite(n) ? n : 0 }
    return 0
}

const isOwnAccountMessage = (conn, m) => {
    // fromMe means the message was sent by this connected WhatsApp account.
    // In self-bot mode that is always the owner.
    if (m?.fromMe) return true
    const own = [conn?.user?.id, conn?.user?.lid, conn?.user?.jid]
        .filter(Boolean)
        .map(v => String(v).replace(/:[0-9]+@/, '@').split('@')[0])
    const candidates = [m?.sender, m?.senderAlt, m?.key?.participant, m?.key?.remoteJid]
        .filter(Boolean)
        .map(v => String(v).replace(/:[0-9]+@/, '@').split('@')[0])
    return own.length > 0 && candidates.some(v => own.includes(v))
}

const debugInbound = (m, prefix) => {
    if (process.env.BERA_DEBUG_INBOUND !== '1') return
    console.log(`[INBOUND] ${prefix} fromMe=${!!m.fromMe} jid=${String(m.chat || '').split('@')[1] || '?'} mtype=${m.mtype || '?'} age=${m.messageTimestamp ? Math.round(Date.now() / 1000 - toMsgTs(m.messageTimestamp)) : -1}s text=${JSON.stringify(String(m.text || '').slice(0, 40))}`)
}

const handleMessage = async (conn, rawMsg) => {
    try {
        const m = smsg(conn, rawMsg)
        if (!m || !m.message) return
        debugInbound(m, 'handler')

        // ── DROP OLD / DUPLICATE MESSAGES ─────────────────────────────────────
        // Skip any message that arrived before the bot connected (replayed history)
        const msgTime = toMsgTs(m.messageTimestamp || rawMsg.messageTimestamp || 0)
        const readyAt = global.botReadyAt || 0
        // 180s grace: Baileys buffers events during initial app-state /
        // history sync and flushes them late, so a message sent just
        // before or during connect can surface minutes after its
        // timestamp. Dropping those read as "online but not responding"
        // (2026-12-13). The duplicate-id check below still prevents
        // double execution of replayed history.
        if (msgTime && readyAt && msgTime < readyAt - 180) {
            // Owner commands/triggers sent while the bot was restarting are
            // delivered after reconnect with pre-ready timestamps. Dropping
            // them silently read as "online but dead" (2026-12-09). Let
            // trigger-like fromMe messages through for 30 minutes; the
            // duplicate-id check below still prevents double execution.
            const _t = String(m.text || '').trim()
            const _triggerLike = /^[.!#\/]/.test(_t) || /^(bera|agent)\b/i.test(_t)
            const _ageS = Math.floor(Date.now() / 1000) - msgTime
            if (!(m.fromMe && _triggerLike && _ageS <= 30 * 60)) {
                console.log(`[HANDLER] dropped reason=pre-ready fromMe=${!!m.fromMe} age=${_ageS}s text=${JSON.stringify(_t.slice(0, 40))}`)
                return
            }
            console.log(`[HANDLER] pre-ready owner trigger accepted age=${_ageS}s text=${JSON.stringify(_t.slice(0, 40))}`)
        }

        // Skip duplicates (WhatsApp sometimes fires upsert twice for same msg)
        const msgId = rawMsg.key?.id
        if (msgId) {
            if (_seenMsgIds.has(msgId)) { console.log(`[HANDLER] dropped reason=duplicate id=${String(msgId).slice(-8)}`); return }
            _seenMsgIds.add(msgId)
            if (_seenMsgIds.size > 500) {
                const first = _seenMsgIds.values().next().value
                _seenMsgIds.delete(first)
            }
        }

        // Phase 2 (§3): track referents for pronoun / "last message" resolution.
        try { referents.recordInbound(m) } catch {}

        // Preserve the original payload briefly: WhatsApp often strips media
        // URLs from quoted view-once copies. Plugins can recover the exact
        // message and use Baileys' updateMediaMessage re-upload hook.
        try { require('../Library/lib/view-once-store').remember(rawMsg) } catch {}

        // Anti-viewonce: in chats where it is switched on, download view-once
        // media at arrival (the only reliable moment) and re-send it openly.
        try { require('../Library/lib/view-once-capture').captureOnArrival(conn, rawMsg) } catch {}

        // Persist user activity seen in live groups for read-only inactivity reports.
        // Replayed and duplicate messages have already been excluded above.
        if (m.isGroup) {
            try { require('../Library/xadon-pack/src/lib/cody/plugin_groupActivity').trackGroupMessage(m, rawMsg) } catch {}
        }

        // ── INTERACTIVE BUTTON CLICK HANDLER ─────────────────────────────────
        // When user taps a quick_reply/cta button, WA sends interactiveResponseMessage
        const irm = m.message?.interactiveResponseMessage
        if (irm) {
            try {
                const nfr    = irm.nativeFlowResponseMessage
                const body   = irm.body?.text || ''
                const params = nfr?.paramsJson ? JSON.parse(nfr.paramsJson) : {}
                const btnId  = params.id || body || ''
                const { sendButtons }                         = require('gifted-btns')
                const { setBtnMode }                          = require('../Library/actions/btnmode')
                const { downloadAudio, downloadVideo }        = require('../Library/actions/music')
                const pref   = global.prefix || '.'

                // ─── Button Mode toggle ────────────────────────────────────────────
                if (btnId.startsWith('btns_off_') && btnId !== 'btns_off_keep') {
                    setBtnMode(btnId.slice('btns_off_'.length), false)
                    await conn.sendMessage(m.chat, { text: 'Buttons OFF for this chat. Commands will use plain text.' }, { quoted: m }).catch(() => {})
                    return
                }
                if (btnId.startsWith('btns_on_') && btnId !== 'btns_on_keep') {
                    setBtnMode(btnId.slice('btns_on_'.length), true)
                    await conn.sendMessage(m.chat, { text: 'Buttons ON for this chat. Commands will use interactive buttons!' }, { quoted: m }).catch(() => {})
                    return
                }
                if (btnId === 'btns_on_keep' || btnId === 'btns_off_keep') {
                    await conn.sendMessage(m.chat, { text: 'Button mode kept as-is.' }, { quoted: m }).catch(() => {})
                    return
                }

                // ─── play_pick: user selected a track → show format buttons ──────────
                if (btnId.startsWith('play_pick_')) {
                    const segs5  = btnId.split('_')
                    const idx5   = parseInt(segs5[2]) || 0
                    const url5   = decodeURIComponent(segs5.slice(3).join('_'))
                    const track5 = global.beraPlaySearch?.[m.chat]?.[idx5]
                    const name5  = track5?.title || 'Track ' + (idx5 + 1)
                    return sendButtons(conn, m.chat, {
                        title:   'Choose Format',
                        text:    'Pick a format for: ' + name5.slice(0, 45),
                        footer:  'Tap to download',
                        buttons: [
                            { id: 'yt_audio_' + encodeURIComponent(url5), text: 'Audio Only (MP3)' },
                            { id: 'yt_video_' + encodeURIComponent(url5), text: 'Video + Sound (MP4)' },
                            { id: 'yt_360_'   + encodeURIComponent(url5), text: 'Video 360p' },
                            { id: 'yt_720_'   + encodeURIComponent(url5), text: 'Video 720p (HD)' },
                            { id: 'play_cancel', text: 'Cancel' },
                        ]
                    })
                }

                // ─── Cancel ───────────────────────────────────────────────────────────
                if (btnId === 'play_cancel') {
                    await conn.sendMessage(m.chat, { text: 'Search cancelled.' }, { quoted: m }).catch(() => {})
                    return
                }

                // ─── Copy button ──────────────────────────────────────────────────────
                if (btnId.startsWith('copy_')) {
                    const stored = global.beraLastOutput?.[m.chat]
                    await conn.sendMessage(m.chat, { text: stored ? 'Copy below: ' + stored : 'Tap and hold the original message to copy!' }, { quoted: m }).catch(() => {})
                    return
                }

                // ─── YOUTUBE format buttons: download directly via music library ──────
                // yt_audio_ → download as MP3 and send (same as what .play does internally)
                // yt_video_ / yt_360_ / yt_720_ → download as video and send
                if (/^yt_/.test(btnId)) {
                    const segs   = btnId.split('_')
                    const action = segs[1]
                    const ytUrl  = decodeURIComponent(segs.slice(2).join('_'))
                    await conn.sendMessage(m.chat, { react: { text: '⏳', key: m.key } }).catch(() => {})
                    if (action === 'audio') {
                        const dl = await downloadAudio(ytUrl)
                        if (!dl.success) {
                            await conn.sendMessage(m.chat, { text: 'Download failed: ' + (dl.error || 'unknown error') }, { quoted: m }).catch(() => {})
                            await conn.sendMessage(m.chat, { react: { text: '❌', key: m.key } }).catch(() => {})
                        } else {
                            if (dl.thumbnail) {
                                await conn.sendMessage(m.chat, { image: { url: dl.thumbnail }, caption: 'Now Playing: ' + dl.title }).catch(() => {})
                            }
                            await conn.sendMessage(m.chat, { audio: { url: dl.url || dl.audioUrl }, mimetype: 'audio/mpeg', fileName: (dl.title || 'audio') + '.mp3' }, { quoted: m }).catch(() => {})
                            await conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {})
                        }
                    } else {
                        const dl = await downloadVideo(ytUrl)
                        if (!dl.success) {
                            await conn.sendMessage(m.chat, { text: 'Download failed: ' + (dl.error || 'unknown error') }, { quoted: m }).catch(() => {})
                            await conn.sendMessage(m.chat, { react: { text: '❌', key: m.key } }).catch(() => {})
                        } else {
                            await conn.sendMessage(m.chat, { video: { url: dl.url }, caption: (dl.title || '') + ' (' + action + ')' }, { quoted: m }).catch(() => {})
                            await conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {})
                        }
                    }
                    return
                }

                // ─── Other platform buttons: inject as command and dispatch ────────────
                // All platform buttons (tiktok/ig/fb/twitter/spotify) pass URL to command
                if (/^(tt|sp|ig|fb|tw)_/.test(btnId)) {
                    const segs   = btnId.split('_')
                    const src2   = segs[0]
                    const action = segs[1]
                    const url2   = decodeURIComponent(segs.slice(2).join('_'))

                    // sp_open: just send the link, no download needed
                    if (src2 === 'sp' && action === 'open') {
                        await conn.sendMessage(m.chat, { text: 'Open Spotify: ' + url2 }, { quoted: m }).catch(() => {})
                        return
                    }
                    // sp_info: send track info link
                    if (src2 === 'sp' && action === 'info') {
                        await conn.sendMessage(m.chat, { text: 'Track link: ' + url2 }, { quoted: m }).catch(() => {})
                        return
                    }

                    // All other platform buttons map to a download command
                    const cmdMap = {
                        tt: { audio: 'tiktok', video: 'tiktok', nowm: 'tiktok', thumb: 'tiktok' },
                        sp: { dl: 'spotify' },
                        ig: { photo: 'ig', reel: 'ig', story: 'ig', video: 'ig' },
                        fb: { hd: 'fb', sd: 'fb', mp3: 'fb' },
                        tw: { hd: 'twitter', sd: 'twitter', video: 'twitter', gif: 'twitter', mp3: 'twitter' }
                    }
                    const cmd = cmdMap[src2]?.[action]
                    if (cmd && url2) {
                        m.text = pref + cmd + " " + url2
                        m.body = m.text
                        rawMsg.message.conversation = m.text
                        // fall through to command dispatch
                    }
                }

                // ─── WARN action buttons ──────────────────────────────────────────────
                if (btnId.startsWith('warn_')) {
                    const segs4   = btnId.split('_')
                    const action4 = segs4[1]
                    const jid4    = segs4.slice(2).join('_')
                    const warns4  = global.beraWarns || (global.beraWarns = {})
                    const wkey    = m.chat + '_' + jid4
                    if (action4 === 'forgive') {
                        warns4[wkey] = Math.max(0, (warns4[wkey] || 1) - 1)
                        await conn.sendMessage(m.chat, { text: 'Warning removed for @' + jid4.split('@')[0], mentions: [jid4] }).catch(() => {})
                    } else if (action4 === 'kick') {
                        await conn.groupParticipantsUpdate(m.chat, [jid4], 'remove').catch(async () => {
                            await conn.sendMessage(m.chat, { text: 'Could not kick - bot needs admin.' })
                        })
                    } else if (action4 === 'mute') {
                        await conn.sendMessage(m.chat, { text: 'Mute noted for @' + jid4.split('@')[0], mentions: [jid4] }).catch(() => {})
                    }
                    return
                }

                // ─── Generic: prefix-based command button ─────────────────────────────
                if (btnId && btnId.startsWith(pref)) {
                    m.text = btnId
                    m.body = btnId
                    rawMsg.message.conversation = btnId
                }
            } catch (e) {
                console.error('[BtnHandler]', e?.message || e)
            }
        }

        // ── AUTO STATUS VIEW & LIKE ─────────────────────────────────────
        if (m.key && m.key.remoteJid === 'status@broadcast') {
            const stSettings = global.db?.data?.settings || {}
            if (stSettings.autoStatusView) {
                conn.readMessages([m.key]).catch(() => {})
            }
            if (stSettings.autoStatusLike) {
                                const emojiList  = stSettings.statusLikeEmojis
                const likeEmoji  = Array.isArray(emojiList) && emojiList.length
                    ? emojiList[Math.floor(Math.random() * emojiList.length)]
                    : (stSettings.statusLikeEmoji || '❤️')
                const participant = m.key.participant || m.sender || m.key.remoteJid
                conn.sendMessage('status@broadcast',
                    { react: { text: likeEmoji, key: m.key } },
                    { statusJidList: [participant, conn.user?.id].filter(Boolean) }
                ).catch(() => {})
            }
            return
        }

        // Handle reaction messages separately
        if (m.mtype === 'reactionMessage') {
            handleReaction(conn, rawMsg).catch(() => {})
            return
        }

        // A number is an approval only when it quotes the exact, still-pending prompt.
        // Rewrite it into the ordinary project command so authorization and case-state
        // checks remain in the existing project-support handler.
        const approvalText = m.text?.trim() || ''
        if (approvalText === '1' || approvalText === '2') {
            try {
                const support = require('../Library/actions/project-support')
                const approval = support.resolveApprovalReply({
                    text: approvalText,
                    quotedText: m.quoted?.text,
                    quotedId: m.quoted?.id,
                    chat: m.chat
                })
                if (approval) {
                    const action = approval.action === 'approve'
                        ? `approve ${approval.caseId}${approval.mode ? ` ${approval.mode}` : ''}`
                        : `undo ${approval.caseId}`
                    m.text = `${getPrefix()}agent project ${action}`
                    m.body = m.text
                }
            } catch (error) {
                console.error('[PROJECT APPROVAL REPLY]', error?.message || error)
            }
        }

        // ── AUTO-LISTEN: voice notes are transcribed and handled as text ─────
        // A voice note (ptt audio, no text) is downloaded and transcribed via
        // Whisper (Casper groq-audio); the transcript becomes m.text/m.body so
        // the normal flow below — chat, commands, agent, builds — treats it
        // exactly as if typed. PMs: any voice note. Groups: owner only, so
        // the bot does not answer every member's voice notes — UNLESS
        // ChatBera is active in that group: ChatBera is the path answering
        // members there, and it can only answer (and voice-reply to) a
        // voice note that has been transcribed.
        // SELF-BOT: this account IS the owner's number, so the owner's own
        // voice notes arrive fromMe=true — in self-chat and in groups. They
        // are eligible (self-chat detected against conn.user.id; groups via
        // the owner check). Loop safety: bot-sent voice notes are registered
        // by id in voice-listen.js and skipped, and any fromMe transcript
        // still has to pass the fromMe trigger guard below, exactly like the
        // owner's typed messages. Quoting a voice note + .transcribe /
        // "bera transcribe this" still works explicitly via Commands/bera.js.
        try {
            const { isVoiceNoteMessage, applyVoiceTranscript } = require('../Library/actions/voice-listen')
            if (isVoiceNoteMessage(m)) {
                const voiceAuth = isAuthorized({
                    sender: m.sender,
                    alternates: [m.senderAlt, m.key?.participantAlt, m.key?.remoteJidAlt, m.msg?.contextInfo?.participantAlt].filter(Boolean)
                })
                const ownNumber = String(conn.user?.id || '').split('@')[0].split(':')[0]
                const chatNumber = String(m.chat || '').split('@')[0].split(':')[0]
                const isSelfChat = !m.isGroup && !!ownNumber && chatNumber === ownNumber
                const isOwnerVoice = voiceAuth.isOwner || isOwnAccountMessage(conn, m)
                // ChatBera-active group (same activation test the ChatBera
                // branch below uses): members' voice notes are transcribed
                // so ChatBera can answer them — and, per its voice-reply
                // rule, answer in voice (m.fromVoiceNote).
                const _cbPrefs = global.db?.data?.chatbera || {}
                const groupChatBeraActive = !!m.isGroup
                    && _cbPrefs.groupEnabled === true
                    && !!(getToggle(global.db?.data || {}, 'chatbera') || _cbPrefs.enabled?.[m.chat]
                        || (m.key?.remoteJidAlt ? _cbPrefs.enabled?.[m.key.remoteJidAlt] : undefined))
                const heard = await applyVoiceTranscript(m, conn, { isOwner: isOwnerVoice, isSelfChat, groupChatBeraActive })
                if (heard.status === 'failed') {
                    console.error('[VOICE LISTEN] failed', heard.stage || '', heard.error || '')
                    await conn.sendMessage(m.chat, { text: "🎙️ Sorry, I couldn't hear that voice note — transcription failed. Please try again or type it." }, { quoted: m }).catch(() => {})
                    return
                }
            }
        } catch (error) {
            console.error('[VOICE LISTEN]', error?.message || error)
        }

        const prefix = getPrefix()
        const noPrefix = getToggle(global.db?.data || {}, 'noPrefix')
        const rawText = m.text?.trim() || ''

        // Remember the chat's most recent image so a follow-up question
        // ("Agent whats this") can see it. Must run before the fromMe guard
        // below, which drops trigger-less self-chat photos.
        if (m.message?.imageMessage) {
            try {
                require('../Library/actions/vision').rememberRecentImage(m.chat, {
                    key: m.key,
                    message: m.message,
                    mimetype: m.mimetype || m.message.imageMessage.mimetype || 'image/jpeg'
                })
            } catch {}
        }

        // ChatBera style learning was removed on 2026-11-26 at Bera's
        // request, together with the training in ChatBera replies (it now
        // answers in plain English / Kiswahili / a natural mix). Bot-sent
        // replies are still registered in chatbera.sentReplies at the send
        // sites; nothing consumes them as style samples anymore.


        // fromMe guard — allow through if it's a "bera"/"agent" trigger
        if (m.fromMe) {
            const firstWord = rawText.split(/\s+/)[0].toLowerCase()
            const noPrefixHit = noPrefix && commandMap.has(firstWord)
            const isOwnerTrigger = /^(bera|agent)\b/i.test(rawText.trim())
            if (!rawText.startsWith(prefix) && !noPrefixHit && !isOwnerTrigger) {
                console.log(`[HANDLER] dropped reason=fromMe-guard text=${JSON.stringify(rawText.slice(0, 40))}`)
                return
            }
        }

        if (!m.text?.trim() && !m.mimetype) return

        // Cache for reaction triggers
        cacheMessage(m)

        const sender = m.sender
        const chat = m.chat

        let { authorized, isOwner } = isAuthorized({
            sender,
            alternates: [m.senderAlt, m.key?.participantAlt, m.key?.remoteJidAlt, m.msg?.contextInfo?.participantAlt].filter(Boolean)
        })
        if (!isOwner && isOwnAccountMessage(conn, m)) {
            authorized = true
            isOwner = true
        }
        const isSudo = !!(global.db?.data?.sudo || []).includes(sender)

        const existingUser = global.db?.data?.users?.[sender]
        if (existingUser?.banned) return

        let text = m.text?.trim() || ''

        // Command detection
        let isCmd, command, args, body
        if (text.startsWith(prefix) && prefix !== '') {
            isCmd = true
            command = text.slice(prefix.length).trim().split(/\s+/)[0].toLowerCase()
            body    = text.slice(prefix.length + command.length).trim()
            args    = body.split(/\s+/).filter(Boolean)
        } else if (noPrefix && text) {
            const firstWord = text.split(/\s+/)[0].toLowerCase()
            if (commandMap.has(firstWord)) {
                isCmd   = true
                command = firstWord
                body    = text.slice(firstWord.length).trim()
                args    = body.split(/\s+/).filter(Boolean)
            } else {
                isCmd = false; command = ''; args = []; body = ''
            }
        } else {
            isCmd = false; command = ''; args = []; body = ''
        }

        // ── .agent INTERCEPT: route through the full intent system first ──────────
        // When the user types ".agent <task>", we detect the intent of <task>.
        // If it's an actionable intent (not generic chat/AI), we skip bera.js and
        // run it through the same intent engine that "Bera ..." messages use.
        // This is what makes ".agent send X to 254xxx", ".agent kick @user" etc. work.
        let _agentForceMode = false
        const _PASSTHROUGH_INTENTS = new Set(['chat', 'agent', 'menu', 'search', 'wiki',
            'weather', 'define', 'translate', 'code_review', 'code_explain', 'bug_finder',
            'code_gen', 'image_gen', 'music', 'yt_audio', 'yt_video', 'download',
            'lyrics', 'media_lyrics', 'fun_joke', 'fun_fact', 'fun_quote', 'fun_coin',
            'fun_8ball', 'fun_truth', 'fun_dare', 'fun_ship', 'fun_trivia', 'fun_roast',
            'fun_story', 'fun_rap', 'fun_riddle', 'fun_motivate', 'gen_password',
            'list_tools'])
        if (isCmd && command === 'agent' && body && authorized) {
            const { detectIntent: _di } = require('../Library/router')
            const _preIntent = _di(body)
            if (!_PASSTHROUGH_INTENTS.has(_preIntent)) {
                // Actionable intent detected — redirect through the intent engine
                text = body
                isCmd = false
                command = ''; args = []; body = ''
                _agentForceMode = true
            }
        }

        // ── NON-COMMAND: only do lightweight group checks, then exit ──────
        if (!isCmd) {
            // ChatBera is evaluated BEFORE the private-mode gate below:
            // when ChatBera is ON it is the owner's public face and must
            // answer PMs even in private mode, while the agent and every
            // other NLP feature stay behind the gate. The agent-claim
            // check is recomputed here from the router's own logic (the
            // router further down computes the same thing as _agentAllowed)
            // so a message the agent should handle is never taken here.
            const _cbMentioned = m.isBeraMentioned || (m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []).some(j => j === conn.user?.id)
            // Toggle: settings.beraTrigger (default ON). When false, "bera/agent <text>" without prefix is ignored.
            const _cbTriggerOn   = global.db?.data?.settings?.beraTrigger !== false
            const _cbCustomTriggers = Array.isArray(global.db?.data?.settings?.beraTriggers)
                ? global.db.data.settings.beraTriggers.filter(Boolean).map(x => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                : []
            const _cbTriggerPattern = new RegExp(`^\\s*(?:bera|agent${_cbCustomTriggers.length ? '|' + _cbCustomTriggers.join('|') : ''})\\b`, 'i')
            // Only an explicit leading trigger or a direct mention activates the AI.
            const _cbBeraCall  = _cbTriggerOn && text && _cbTriggerPattern.test(text)
            // _agentForceMode: set when user used .agent <task> and we intercepted it above
            const _cbAgentClaimed   = _cbMentioned || _cbBeraCall || _agentForceMode
            // ── ChatBera mode: reply as the owner when activated ──────────────
            // ChatBera: global mode OR per-chat mode
            // Does NOT fire when the agent already handled the message (bera mentioned)
            const chatberaGlobal = getToggle(global.db?.data || {}, 'chatbera')
            const chatberaChat   = global.db?.data?.chatbera?.enabled?.[chat]
                || (m.key?.remoteJidAlt ? global.db?.data?.chatbera?.enabled?.[m.key.remoteJidAlt] : undefined)
            const chatberaOn = chatberaGlobal || chatberaChat
            // Skip if message is from a group (PMs only) unless group mode enabled
            const chatberaGroupOk = global.db?.data?.chatbera?.groupEnabled || false
            // Media replies (2026-11-27): with ChatBera on, an image,
            // sticker or GIF gets looked at via vision and answered
            // too — a bare image has no text, so without this the
            // branch below never fires for it. describeChatMedia
            // returns null for non-media and on any failure, which
            // keeps today's fallback: caption-only, or silence.
            let _cbMedia = null
            if (chatberaOn && !m.fromMe && !_cbAgentClaimed && (!m.isGroup || chatberaGroupOk)) {
                _cbMedia = await require('../Library/actions/chatbera-media').describeChatMedia(conn, m).catch(() => null)
            }
            if (chatberaOn && !m.fromMe && (text || _cbMedia) && !_cbAgentClaimed && (!m.isGroup || chatberaGroupOk)) {
                console.log('[CHATBERA] 🔥 Triggered for msg:', text.slice(0, 30), '| from:', sender)
                  try {
                      const { generateSimpleReply } = require('../Library/actions/beraai')
                      const { normalizeLanguage } = require('../Library/actions/tts')
                      const normalizedSender = String(sender || '').replace(/:\d+@/, '@').toLowerCase()
                      const chatberaPrefs = global.db?.data?.chatbera || {}
                      // Language flow: an explicitly stored preference (set
                      // when the person asked, e.g. "reply in Sheng") always
                      // wins. Otherwise detect THIS message's language and
                      // answer in kind, per message — Sheng gets a natural English/Kiswahili mix,
                      // Swahili gets Swahili, English gets English. The
                      // detected language is never saved as a preference.
                      const storedLanguage = chatberaPrefs.languagePreferences?.[normalizedSender]
                      const { detectMessageLanguage } = require('../Library/actions/language-routing')
                      const languagePreference = storedLanguage
                          ? normalizeLanguage(storedLanguage)
                          : detectMessageLanguage(text)
                      const voiceRepliesEnabled = chatberaPrefs.voiceReplies?.[normalizedSender] === true && !m.isGroup
                      conn.sendPresenceUpdate('composing', chat).catch(() => {})
                      await new Promise(r => setTimeout(r, 800 + Math.random() * 1500))
                      const peopleMemStr = require('../Library/actions/people-memory').formatForPrompt(sender, m.key?.remoteJidAlt)
                      const turnText = _cbMedia
                          ? require('../Library/actions/chatbera-media').composeMediaTurnText({ kind: _cbMedia.kind, description: _cbMedia.description, caption: text })
                          : text
                      const result = await generateSimpleReply(turnText, chat, languagePreference, { chatbera: true, peopleMemStr })
                      if (result.success && result.reply) {
                          // Voice-reply rule (Bera, 2026-11-26): a voice note in
                          // always gets a voice reply; a typed conversation gets
                          // its first 3 ChatBera replies in this chat as voice
                          // notes, then text. Voice mode (voiceRepliesEnabled)
                          // keeps today's behaviour exactly — text plus voice.
                          // A new-rule voice reply REPLACES the text; if the
                          // voice send cannot happen (reply too long for TTS,
                          // or TTS fails) the text goes out instead, so the
                          // reply is never lost and never sent twice.
                          const { shouldVoiceReply } = require('../Library/actions/voice-reply-rule')
                          const repliesSent = Number(chatberaPrefs.replyCounts?.[chat]) || 0
                          // Group voice-only: owner ran `.voice auto on`
                          // inside this group (chatbera.voiceChats[chat]).
                          // Every ChatBera reply here is a voice note
                          // INSTEAD of text — no first-3 limit. The voice
                          // branch below replaces the text and only falls
                          // back to text if TTS cannot send, so a reply
                          // is never lost.
                          const groupVoiceOnly = m.isGroup && chatberaPrefs.voiceChats?.[chat] === true
                          const wantVoice = shouldVoiceReply({ fromVoiceNote: m.fromVoiceNote === true, voiceModeOn: voiceRepliesEnabled, groupVoiceOnly, repliesSent })
                          let replySent = false
                          if (voiceRepliesEnabled) {
                              await sendGroupReply(conn, m, result.reply)
                              replySent = true
                              await sendOptInVoiceReply(conn, m, result.reply, languagePreference)
                          } else if (wantVoice && await sendOptInVoiceReply(conn, m, result.reply, languagePreference, { force: true })) {
                              replySent = true
                          } else {
                              await sendGroupReply(conn, m, result.reply)
                              replySent = true
                          }
                          // Count every ChatBera reply actually sent, whatever
                          // its form, persisted via db.write() (PostgreSQL-backed)
                          // so a restart does not reset the first-3 allowance.
                          if (replySent && global.db?.data) {
                              const chatberaStore = global.db.data.chatbera || (global.db.data.chatbera = {})
                              chatberaStore.replyCounts = chatberaStore.replyCounts || {}
                              chatberaStore.replyCounts[chat] = repliesSent + 1
                              // Register the sent reply text so ChatBera
                              // style learning can tell bot-sent replies
                              // apart from Bera's own messages (they both
                              // arrive fromMe on this self-bot account).
                              try {
                                  const { registerSentReply } = require('../Library/actions/style-learning')
                                  registerSentReply(chatberaStore, chat, result.reply)
                              } catch {}
                              await global.db.write().catch(() => {})
                          }
                          // People memory: learn durable facts this person
                          // stated about themselves. Fire-and-forget — the
                          // reply is already sent; learning never delays it
                          // and never learns from the owner's own messages
                          // (this branch only runs for !m.fromMe).
                          require('../Library/actions/people-memory')
                              .learnFromMessage({ jid: sender, altJid: m.key?.remoteJidAlt, text })
                              .catch(() => {})
                      }
                      conn.sendPresenceUpdate('paused', chat).catch(() => {})
                } catch (e) {
                    console.error('[CHATBERA]', e.message)
                }
            }

            // ── PRIVATE MODE GATE: if bot is private, non-owners get NO response ──
            // This blocks Bera Agent, auto-reply, and all NLP responses
            // for anyone who isn't the owner. Silent exit — no message sent.
            // (ChatBera is handled above the gate — when ON it answers PMs.)
            if (!authorized) return

            // Anti-viewonce (groups + DMs)
            await checkAntiViewOnce(conn, m)

            // Anti-spam / anti-link / anti-badwords for group messages
            if (m.isGroup) {
                cacheForAntiDelete(m, chat)
                // ── Soft-mute: auto-delete messages from muted members ──────────
                if (!isOwner && !m.fromMe) {
                    const mutedList = global.db?.data?.mutedMembers?.[chat]
                    if (Array.isArray(mutedList) && mutedList.includes(sender)) {
                        await conn.sendMessage(chat, { delete: m.key }).catch(() => {})
                        return
                    }
                }
                const spammed = await checkAntiSpam(conn, m, isOwner)
                if (spammed) return
                await checkAntiLink(conn, m, text, isOwner)
                const badword = await checkAntiBadwords(conn, m, text, isOwner)
                if (badword) return
                // ── Anti-Text: instantly delete any text message ──────────────
                if (text && !isOwner && !m.fromMe) {
                    const antitextOn = global.db?.data?.settings?.[`antitext_${chat}`]
                    if (antitextOn) {
                        await conn.sendMessage(chat, { delete: m.key }).catch(() => {})
                        return
                    }
                }
            }
            // Auto-reply (DM and group)
            // Auto-reply (DM and group)
            await checkAutoReply(conn, m, text)


            // ── GitHub Download — DMs only (groups: command prefix required) ────
            const ghUrlMatch = !m.isGroup && text && text.match(/https?:\/\/github\.com\/[\w.\-]+\/[\w.\-]+(?:\/[^\s]*)*/i)
            const ghDownloadIntent = text && /\b(download|get|send|fetch|grab|zip|clone|dl)\b/i.test(text)
            if (ghUrlMatch && (ghDownloadIntent || /github\.com\/[\w.\-]+\/[\w.\-]+\/blob\//.test(text))) {
                const ghUrl = ghUrlMatch[0]
                const isFile = ghUrl.includes('/blob/')
                try {
                    await conn.sendMessage(chat, { react: { text: '⏳', key: m.key } })
                    const makeReq = (urlStr) => new Promise((resolve, reject) => {
                        const u = new URL(urlStr)
                        const req = require('https').request({ hostname: u.hostname, path: u.pathname + u.search, headers: { 'User-Agent': 'Bera-AI' } }, res => {
                            if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location) return resolve(makeReq(res.headers.location))
                            if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode))
                            const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks)))
                        })
                        req.on('error', reject); req.setTimeout(60000, () => { req.destroy(); reject(new Error('timeout')) }); req.end()
                    })
                    let buf, fileName, mimetype, caption
                    if (isFile) {
                        const rawUrl = ghUrl.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/')
                        fileName = rawUrl.split('/').pop()
                        buf = await makeReq(rawUrl)
                        mimetype = 'application/octet-stream'
                        caption = '📄 *' + fileName + '*\n🔗 ' + ghUrl
                    } else {
                        const parts = ghUrl.replace('https://github.com/', '').split('/')
                        const owner = parts[0]; const repo = (parts[1] || '').replace('.git', '')
                        if (!owner || !repo) throw new Error('Invalid repo URL')
                        const branch = parts[3] || 'main'
                        const zipUrl = 'https://github.com/' + owner + '/' + repo + '/archive/refs/heads/' + branch + '.zip'
                        fileName = repo + '.zip'; mimetype = 'application/zip'
                        buf = await makeReq(zipUrl)
                        caption = '📦 *' + owner + '/' + repo + '* (' + branch + ')\n📏 ' + (buf.length / 1024).toFixed(1) + ' KB\n🔗 ' + ghUrl
                    }
                    await conn.sendMessage(chat, { react: { text: '✅', key: m.key } })
                    await conn.sendMessage(chat, { document: buf, fileName, mimetype, caption }, { quoted: m })
                } catch (e) {
                    await conn.sendMessage(chat, { react: { text: '❌', key: m.key } })
                    await conn.sendMessage(chat, { text: '❌ Download failed: ' + e.message }, { quoted: m })
                }
                return
            }
            // ═══════════════════════════════════════════════════════════════
            // BERA AGENT — Full Intent Router (fires before ChatBera)
            // Only fires when "bera" is said OR bot is @mentioned — in both
            // DMs and groups. Never fires on random messages.
            // ═══════════════════════════════════════════════════════════════
            const _agentMentioned = m.isBeraMentioned || (m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []).some(j => j === conn.user?.id)
            // Toggle: settings.beraTrigger (default ON). When false, "bera/agent <text>" without prefix is ignored.
            const _beraTriggerOn   = global.db?.data?.settings?.beraTrigger !== false
            const _customTriggers = Array.isArray(global.db?.data?.settings?.beraTriggers)
                ? global.db.data.settings.beraTriggers.filter(Boolean).map(x => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                : []
            const _triggerPattern = new RegExp(`^\\s*(?:bera|agent${_customTriggers.length ? '|' + _customTriggers.join('|') : ''})\\b`, 'i')
            // Only an explicit leading trigger or a direct mention activates the AI.
            const _agentBeraCall  = _beraTriggerOn && text && _triggerPattern.test(text)
            // _agentForceMode: set when user used .agent <task> and we intercepted it above
            const _agentAllowed   = _agentMentioned || _agentBeraCall || _agentForceMode
            if ((!m.fromMe || _agentForceMode || isOwner) && text && _agentAllowed) {
                const { detectIntent } = require('../Library/router')
                // Strip the trigger word ("bera" or "agent") from the start of the text
                // so "agent kick @user" → detectIntent("kick @user") → 'kick_user' (not 'agent')
                const _taskText = text.replace(/^\s*(bera|agent)[,:\s]+/i, '').trim() || text
                const intent = detectIntent(_taskText)
                // Use the stripped text inside all handlers for accurate parsing
                text = _taskText
                const agent  = require('../Library/actions/agent')
                const react  = (e) => conn.sendMessage(chat, { react: { text: e, key: m.key } }).catch((err) => { console.error('[HANDLER] Reaction send failed:', err?.message || err) })
                const reply  = async (t) => {
                    const sent = await sendGroupReply(conn, m, String(t))
                    try { if (sent?.key) referents.recordOutbound(chat, sent.key) } catch {}
                    return sent
                }
                const fmt    = (lines) => lines.split('\n').slice(0, 30).map(l => '┃ ' + l.slice(0, 90)).join('\n')
                if (['set_bio', 'set_bot_name', 'set_bot_ppic'].includes(intent)) {
                    return reply('🔒 Agent-driven changes to the bot WhatsApp profile are disabled.')
                }
                const projectBuild = require('../Library/actions/project-build')
                if (projectBuild.looksLikeProjectBuild(_taskText)) {
                    await react('🏗️')
                    try {
                        const result = await projectBuild.runProjectBuild(_taskText, { userId: sender, conn, chat, message: m })
                        await react(result.success ? '✅' : '⚠️')
                    } catch (e) {
                        await react('❌')
                        await reply(`❌ Project build failed: ${e.message}`)
                    }
                    return
                }

                // ── Compute isAdmin HERE — critical for all group commands ────────
                // isAdmin from the command path (line 3547+) is NOT in scope here.
                // Without this, every group command returns "❌ I need admin rights"
                // even when the bot IS actually an admin.
                let isAdmin = false
                let isSenderAdmin = false
                if (m.isGroup) {
                    try {
                        const _access = await getAccessContext({ conn, chat, sender, isOwner, authorized })
                        isAdmin = _access.isBotAdmin
                        isSenderAdmin = _access.isSenderAdmin
                    } catch (_e) {}
                }

                // ─────────────────────────────────────────────────────────────────

                // Phase 2 (§2): one dispatcher for `.agent` and natural-language
                // routing — identical tools, permissions and confirmation for
                // both paths. path is only a log label; handling is the same.
                if (await agentDispatch.dispatch({
                    conn, sender, isOwner,
                    access: { isGroup: m.isGroup, isSenderAdmin, isBotAdmin: isAdmin, isOwner },
                    chat, m, intent, text, reply, react,
                    path: _agentForceMode ? '.agent' : 'natural',
                })) return

                // WhatsApp message actions (react/pin/unpin/edit/delete/poll/
                // forward/send) are handled by agent-dispatch.dispatch() above.

                if (intent === 'bh_clone' && !projectBuild.looksLikeProjectBuild(text)) {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const words = text.split(/\s+/)
                    const skipWords = ['clone','redeploy','copy','duplicate','deploy','bot','server','for','as','named','called','to']
                    const nameCandidate = words.find(w => !skipWords.includes(w.toLowerCase()) && w.length > 2 && /^[a-zA-Z0-9-]+$/.test(w))
                    const phoneMatch = text.match(/(\d{6,15})/)
                    const newNameMatch = text.match(/(?:as|to)\s+([\w-]+)/i)
                    if (!nameCandidate) { await reply('Usage: deploy bot atassa  or  clone server atassa for 254712345678'); return }
                    await react('❌')
                    await reply('Cloning is not supported by the BeraHost API — there is no clone endpoint for deployments. To run a second copy, deploy a fresh instance of the bot instead (e.g. ".bh" or "deploy bot <name>").')
                    return
                }

                if (intent === 'bh_files') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const onMatch  = text.match(/(?:on|from|in)\s+(?:server\s+)?([\w-]+)/i)
                    const fileMatch = text.match(/(?:read|cat|get)\s+([\w/.~-]+\.\w+)/i)
                    const dirMatch  = text.match(/(?:ls|list|dir)\s+([\w/.~-]+)/i)
                    if (!onMatch) { await reply('Usage: list files on server atassa  or  read session/creds.json on atassa'); return }
                    await react('❌')
                    await reply('Server file access is not available through the BeraHost API — the API exposes deployments, logs and metrics, not a file manager.')
                    return
                }

                if (intent === 'bh_owner_list') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    await react('📋')
                    const r = await bh.listDeployments()
                    if (r.success) {
                        const deps = r.deployments || r.data || []
                        const rows = deps.map(d => d.id + ' | ' + (d.botName || d.name || d.botId || '') + ' | ' + bh.statusEmoji(d.status) + ' ' + d.status).join('\n')
                        await reply('Deployments (' + deps.length + '):\n' + (rows || 'None found'))
                    } else { await reply('Error: ' + r.error) }
                    return
                }

                if (intent === 'bh_reinstall') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nm = text.match(/(?:reinstall|clean install)\s+(?:server\s+)?([\w-]+)/i) || text.match(/server\s+([\w-]+)/i)
                    if (!nm) { await reply('Usage: reinstall server atassa'); return }
                    await react('❌')
                    await reply('Reinstall is not available through the BeraHost API. To refresh a deployment, stop it and start it again, or delete it and deploy fresh.')
                    return
                }

                if (intent === 'bh_suspend') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nm = text.match(/(?:suspend|disable|freeze)\s+(?:server\s+)?([\w-]+)/i)
                    if (!nm) { await reply('Usage: suspend server atassa'); return }
                    await react('🚫')
                    const list = await bh.listDeployments()
                    const deps = list?.deployments || list?.data || []
                    const dep = deps.find(d => String(d.id) === nm[1] || String(d.botName || d.name || d.botId || '').toLowerCase() === nm[1].toLowerCase())
                    if (!dep) { await reply('No deployment matches "' + nm[1] + '".'); return }
                    const r = await bh.stopDeployment(dep.id)
                    await reply(r && r.success === false ? 'Error: ' + (r.error || 'stop failed') : '⏸️ Suspended (stopped): ' + (dep.botName || dep.name || dep.id))
                    return
                }

                if (intent === 'bh_unsuspend') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nm = text.match(/(?:unsuspend|enable|restore)\s+(?:server\s+)?([\w-]+)/i)
                    if (!nm) { await reply('Usage: unsuspend server atassa'); return }
                    await react('✅')
                    const list = await bh.listDeployments()
                    const deps = list?.deployments || list?.data || []
                    const dep = deps.find(d => String(d.id) === nm[1] || String(d.botName || d.name || d.botId || '').toLowerCase() === nm[1].toLowerCase())
                    if (!dep) { await reply('No deployment matches "' + nm[1] + '".'); return }
                    const r = await bh.startDeployment(dep.id)
                    await reply(r && r.success === false ? 'Error: ' + (r.error || 'start failed') : '▶️ Resumed (started): ' + (dep.botName || dep.name || dep.id))
                    return
                }

                if (intent === 'bh_upgrade') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nm   = text.match(/(?:server|bot)\s+([\w-]+)/i)
                    const ram  = text.match(/(\d{3,5})\s*mb?\s*ram/i)
                    const cpu  = text.match(/(\d{1,4})\s*%?\s*cpu/i)
                    const disk = text.match(/(\d{3,6})\s*mb?\s*disk/i)
                    if (!nm) { await reply('Usage: upgrade server atassa 1024MB RAM 200% CPU'); return }
                    await react('❌')
                    await reply('Changing a deployment\'s RAM/CPU/disk is not available through the BeraHost API.')
                    return
                }

                if (intent === 'bh_console') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nm = text.match(/(?:on|in)\s+(?:server\s+)?([\w-]+)/i)
                    const cm = text.match(/(?:run|send|command)\s+"([^"]+)"/i) || text.match(/(?:run|send|command)\s+([^\s].+)$/i)
                    if (!nm || !cm) { await reply('Usage: run command "npm restart" on server atassa'); return }
                    await react('❌')
                    await reply('Console commands are not available through the BeraHost API — the API exposes deployments, logs and metrics only.')
                    return
                }

                if (intent === 'bh_server_info') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nm = text.match(/(?:server|bot|info|details|config)\s+([\w-]+)/i)
                    if (!nm) { await reply('Usage: server info atassa'); return }
                    await react('ℹ️')
                    const list = await bh.listDeployments()
                    const deps = list?.deployments || list?.data || []
                    const dep = deps.find(d => String(d.id) === nm[1] || String(d.botName || d.name || d.botId || '').toLowerCase() === nm[1].toLowerCase())
                    if (!dep) { await reply('No deployment matches "' + nm[1] + '".'); return }
                    const g = await bh.getDeployment(dep.id)
                    const d = g?.deployment || g?.data || g
                    await reply(bh.fmtDeploy(d))
                    return
                }

                if (intent === 'bh_set_client_key') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const km = text.match(/ptlc_[\w]+/)
                    if (!km) { await reply('Usage: setbhclientkey ptlc_yourKey\n\nGet it from: https://lordeagle.tech/account/api'); return }
                    if (!global.db.data.settings) global.db.data.settings = {}
                    global.db.data.settings.bhClientKey = km[0]
                    await global.db.write()
                    await reply('BeraHost client key saved! File manager + console commands are now unlocked.')
                    return
                }
                if (intent === 'bh_deploy') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    const botM = text.match(/\b(\d+)\b/)
                    const sessM = text.match(/([A-Za-z][A-Za-z0-9_~:;.]{8,})/)
                    if (!botM || !sessM) { await reply('Usage: deploy bot 1 Gifted~yourSession'); return }
                    await react('🚀'); await reply('Deploying bot ' + botM[1] + '...')
                    const dr = await bhr.deployBot(botM[1], sessM[1])
                    if (!dr.success) { await react('❌'); await reply('Deploy failed: ' + dr.error); return }
                    await reply('Deployment ' + dr.id + ' started — polling...')
                    const fin = await bhr.pollDeployment(dr.id)
                    const dep = fin.deployment || {}
                    await react(dep.status === 'running' ? '✅' : '⚠️')
                    await reply(bhr.fmtDeploy(dep))
                    return
                }
                if (intent === 'bh_list_deploys') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    await react('📋')
                    const r = await bhr.listDeployments()
                    if (!r.success) { await reply('Error: ' + r.error); return }
                    const rows = r.deployments.map((d,i) => (i+1) + '. ID ' + d.id + ' | ' + bhr.statusEmoji(d.status)).join('\n')
                    await reply('My Deployments:\n' + (rows || 'None'))
                    return
                }
                if (intent === 'bh_start_deploy') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    const idM = text.match(/\b(\d+)\b/)
                    if (!idM) { await reply('Usage: start deployment 5'); return }
                    await react('▶️')
                    const r = await bhr.startDeployment(idM[1])
                    await reply(r.success ? r.output : 'Error: ' + r.error)
                    return
                }
                if (intent === 'bh_stop_deploy') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    const idM = text.match(/\b(\d+)\b/)
                    if (!idM) { await reply('Usage: stop deployment 5'); return }
                    await react('⏹️')
                    const r = await bhr.stopDeployment(idM[1])
                    await reply(r.success ? r.output : 'Error: ' + r.error)
                    return
                }
                if (intent === 'bh_get_logs') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    const idM = text.match(/\b(\d+)\b/)
                    if (!idM) { await reply('Usage: logs for deployment 5'); return }
                    await react('📄')
                    const r = await bhr.getDeploymentLogs(idM[1])
                    await reply(r.success ? (r.logs||'No logs yet').slice(-3000) : 'Error: ' + r.error)
                    return
                }
                if (intent === 'bh_get_metrics') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    const idM = text.match(/\b(\d+)\b/)
                    if (!idM) { await reply('Usage: metrics for deployment 5'); return }
                    await react('📊')
                    const r = await bhr.getDeploymentMetrics(idM[1])
                    await reply(r.success ? 'CPU: '+r.cpu+'\nRAM: '+r.ram+'\nUptime: '+r.uptime : 'Error: '+r.error)
                    return
                }
                if (intent === 'bh_del_deploy') {
                    if (!isOwner) { await reply('Owner only.'); return }
                    const bhr = require('../Library/actions/berahost')
                    const idM = text.match(/\b(\d+)\b/)
                    if (!idM) { await reply('Usage: delete deployment 5'); return }
                    await react('🗑️')
                    const r = await bhr.deleteDeployment(idM[1])
                    await reply(r.success ? r.output : 'Error: ' + r.error)
                    return
                }
                if (intent === 'bh_plans') {
                    const bhr = require('../Library/actions/berahost')
                    await react('📦')
                    const r = await bhr.getPlans()
                    if (!r.success) { await reply('Error: ' + r.error); return }
                    const rows = (r.plans || []).map(p => '• *' + (p.name || p.id) + '* — ' + (p.priceKes === 0 ? 'Free' : 'KES ' + p.priceKes + '/month') + ' · ' + (p.botLimit ?? p.maxBots ?? '?') + ' bot(s), ' + (p.webLimit ?? p.maxWebApps ?? '?') + ' web app(s)').join('\n')
                    await reply('📦 *BeraHost Plans* (subscriptions — pay via PayHero checkout on the BeraHost dashboard):\n' + rows)
                    return
                }
                if (intent === 'bh_list_bots') {
                    const bhr = require('../Library/actions/berahost')
                    await react('🤖')
                    const r = await bhr.listBots()
                    if (!r.success) { await reply('Error: ' + r.error); return }
                    const rows = r.bots.map(b => b.id + '. ' + (b.name||'Bot '+b.id)).join('\n')
                    await reply('Available Bots:\n' + (rows || 'None listed'))
                    return
                }



                // ── Direct group name change ──────────────────────────────────
                if (intent === 'group_name_change' && m.isGroup) {
                    // Extract the new name from text: "change group name to X", "rename to X"
                    const nameM = text.match(/(?:rename|change|set|update)\s+(?:group\s+)?(?:name|title|subject)?\s*to\s+(.+)/i) ||
                                  text.match(/(?:group\s+name|name)\s*[:\-]?\s*(.{3,60})/i)
                    const rawName = nameM ? nameM[1].trim().replace(/["""]/g,'') : null
                    if (rawName && rawName.length >= 1) {
                        // Apply fancy font if requested
                        let finalName = rawName
                        if (/fancy|exceptional|stylish|cool|unicode|special/i.test(text)) {
                            // Built-in fancy styling: bold unicode
                            const bold = s => [...s].map(c => {
                                const code = c.charCodeAt(0)
                                if (code >= 65 && code <= 90) return String.fromCodePoint(code - 65 + 0x1D400)
                                if (code >= 97 && code <= 122) return String.fromCodePoint(code - 97 + 0x1D41A)
                                return c
                            }).join('')
                            finalName = bold(rawName)
                        }
                        try {
                            await react('✏️')
                            await conn.groupUpdateSubject(chat, finalName)
                            await reply('✅ Group name changed to: *' + finalName + '*')
                        } catch(e) { await reply('❌ Failed: ' + e.message + '\n(Bot must be admin)') }
                    } else {
                        await reply('❓ I could not figure out the name. Say: *Bera rename group to NewName*')
                    }
                    return
                }

                // ── Direct group description change ───────────────────────────
                if (intent === 'group_desc_change' && m.isGroup) {
                    const descM = text.match(/(?:description|desc|bio|about|info)\s*(?:to|:)?\s*(.{5,})/i) ||
                                  text.match(/(?:set|change|update)\s+(?:group\s+)?(?:description|desc|bio)\s*(?:to|:)?\s*(.{5,})/i)
                    const rawDesc = descM ? descM[1].trim().replace(/["""]/g,'') : null
                    if (rawDesc) {
                        try {
                            await react('📝')
                            await conn.groupUpdateDescription(chat, rawDesc)
                            await reply('✅ Group description updated!')
                        } catch(e) { await reply('❌ Failed: ' + e.message + '\n(Bot must be admin)') }
                    } else {
                        await reply('❓ I could not figure out the description. Say: *Bera set group description to New Bio Here*')
                    }
                    return
                }

                // ── Direct group icon change ──────────────────────────────────
                if (intent === 'group_icon_change' && m.isGroup) {
                    const quoted = m.quoted
                    if (!quoted || !/image/.test(quoted.mimetype || '')) {
                        return reply('📸 Quote an image and say *Bera set this as group icon*')
                    }
                    try {
                        await react('🖼️')
                        const buf = await conn.downloadMediaMessage({ key: quoted.key, message: quoted.message })
                        await conn.updateProfilePicture(chat, buf)
                        await reply('✅ Group icon updated!')
                    } catch(e) { await reply('❌ Failed: ' + e.message) }
                    return
                }


                // ══ AGENT: GROUP MEMBER ACTIONS ══════════════════════════════════
                if (intent === 'kick_user' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to kick members.'); return }
                    const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const target   = mentions[0] || (m.quoted && m.quoted.sender)
                    if (!target) { await reply('❓ Mention or quote the member to kick.'); return }
                    try {
                        await react('👢')
                        await conn.groupParticipantsUpdate(chat, [target], 'remove')
                        await reply('✅ Kicked *@' + target.split('@')[0] + '* from the group.', { mentions: [target] })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'add_user' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to add members.'); return }
                    const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const phoneMatch = text.match(/\b(\d{6,15})\b/)
                    const target = mentions[0] || (phoneMatch ? phoneMatch[1] + '@s.whatsapp.net' : null)
                    if (!target) { await reply('❓ Mention the person or provide their number.'); return }
                    try {
                        await react('➕')
                        await conn.groupParticipantsUpdate(chat, [target], 'add')
                        await reply('✅ Added *' + target.split('@')[0] + '* to the group!')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'promote_user' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to promote members.'); return }
                    const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const target   = mentions[0] || (m.quoted && m.quoted.sender)
                    if (!target) { await reply('❓ Mention or quote the member to promote.'); return }
                    try {
                        await react('⬆️')
                        await conn.groupParticipantsUpdate(chat, [target], 'promote')
                        await reply('✅ Promoted *@' + target.split('@')[0] + '* to admin!', { mentions: [target] })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'demote_user' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to demote admins.'); return }
                    const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const target   = mentions[0] || (m.quoted && m.quoted.sender)
                    if (!target) { await reply('❓ Mention or quote the admin to demote.'); return }
                    try {
                        await react('⬇️')
                        await conn.groupParticipantsUpdate(chat, [target], 'demote')
                        await reply('✅ *@' + target.split('@')[0] + '* is no longer admin.', { mentions: [target] })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'mute_group' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to mute the group.'); return }
                    try {
                        await react('🔇')
                        await conn.groupSettingUpdate(chat, 'announcement')
                        await reply('🔇 Group muted — only admins can send messages now.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'unmute_group' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to unmute the group.'); return }
                    try {
                        await react('🔊')
                        await conn.groupSettingUpdate(chat, 'not_announcement')
                        await reply('🔊 Group unmuted — all members can now send messages.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'kick_all' && m.isGroup) {
                    if (!isOwner) { await reply('❌ Only the bot owner can kick all members.'); return }
                    try {
                        await react('💥')
                        const meta = await conn.groupMetadata(chat)
                        const targets = meta.participants
                            .filter(p => !p.admin && p.id !== conn.user.id)
                            .map(p => p.id)
                        if (!targets.length) { await reply('No non-admin members to kick.'); return }
                        await conn.groupParticipantsUpdate(chat, targets, 'remove')
                        await reply('✅ Kicked ' + targets.length + ' members.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'tag_all' && m.isGroup) {
                    try {
                        await react('📢')
                        const meta = await conn.groupMetadata(chat)
                        const participants = meta.participants.map(p => p.id)
                        const tags = participants.map(p => '@' + p.split('@')[0]).join(' ')
                        const tagText = (text.replace(/\b(?:tag|mention|ping)\s+(?:all|everyone|everybody)/i,'').trim() || 'Hey everyone!') + '\n' + tags
                        await conn.sendMessage(chat, { text: tagText, mentions: participants }, { quoted: m })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'leave_group' && m.isGroup) {
                    if (!isOwner) { await reply('❌ Only the bot owner can make me leave.'); return }
                    try {
                        await react('👋')
                        await reply('Leaving group now. Goodbye! 👋')
                        await delay(1500)
                        await conn.groupLeave(chat)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_info' && m.isGroup) {
                    try {
                        await react('ℹ️')
                        const meta = await conn.groupMetadata(chat)
                        const admins  = meta.participants.filter(p => p.admin)
                        const members = meta.participants.length
                        const desc    = meta.desc || 'No description'
                        await reply(
                            '╭══〘 *ℹ️ GROUP INFO* 〙═⊷\n' +
                            '┃ 📛 Name: *' + meta.subject + '*\n' +
                            '┃ 👥 Members: *' + members + '*\n' +
                            '┃ 🛡️ Admins: *' + admins.length + '*\n' +
                            '┃ 📝 Desc: ' + desc.slice(0,100) + '\n' +
                            '┃ 🆔 ID: ' + chat + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'warn_user' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ I need admin rights to warn members.'); return }
                    const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const target   = mentions[0] || (m.quoted && m.quoted.sender)
                    if (!target) { await reply('❓ Mention or quote the member to warn.'); return }
                    const phone = target.split('@')[0]
                    await conn.sendMessage(chat, { text: '⚠️ *WARNING* ⚠️\n@' + phone + ' has been warned by admin. Next violation may result in removal.', mentions: [target] }, { quoted: m })
                    return
                }

                // ══ AGENT: ANTI-FEATURES TOGGLE ════════════════════════════════
                if ((intent === 'antidelete_on' || intent === 'antidelete_off') && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin rights.'); return }
                    const on = intent === 'antidelete_on'
                    if (!global.db.data.groups[chat]) global.db.data.groups[chat] = {}
                    global.db.data.groups[chat].antidelete = on
                    await global.db.write()
                    await react(on ? '🔔' : '🔕')
                    await reply((on ? '✅ Anti-delete *enabled*' : '✅ Anti-delete *disabled*') + ' for this group.')
                    return
                }

                if ((intent === 'antilink_on' || intent === 'antilink_off') && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin rights.'); return }
                    const on = intent === 'antilink_on'
                    if (!global.db.data.groups[chat]) global.db.data.groups[chat] = {}
                    global.db.data.groups[chat].antilink = on
                    await global.db.write()
                    await react(on ? '🔗' : '✂️')
                    await reply((on ? '✅ Anti-link *enabled*' : '✅ Anti-link *disabled*') + ' — links will ' + (on ? 'now be blocked.' : 'no longer be blocked.'))
                    return
                }

                if ((intent === 'welcome_on' || intent === 'welcome_off') && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin rights.'); return }
                    const on = intent === 'welcome_on'
                    if (!global.db.data.groups[chat]) global.db.data.groups[chat] = {}
                    global.db.data.groups[chat].welcome = on
                    await global.db.write()
                    await react(on ? '🎉' : '🔕')
                    await reply((on ? '✅ Welcome messages *enabled*' : '✅ Welcome messages *disabled*'))
                    return
                }

                if ((intent === 'bye_on' || intent === 'bye_off') && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin rights.'); return }
                    const on = intent === 'bye_on'
                    if (!global.db.data.groups[chat]) global.db.data.groups[chat] = {}
                    global.db.data.groups[chat].bye = on
                    await global.db.write()
                    await react(on ? '👋' : '🔕')
                    await reply((on ? '✅ Goodbye messages *enabled*' : '✅ Goodbye messages *disabled*'))
                    return
                }

                // ══ AGENT: CODE EXECUTION (uses evaljs.js plugin) ═══════════════
                if (intent === 'js_eval') {
                    if (!isOwner && !isSudo) { await reply('❌ Code execution is owner/sudo only.'); return }
                    // Match code block, OR explicit "eval code: ...", OR bare "eval <expr>"
                    const codeMatch = text.match(/```(?:js|javascript)?\s*([\s\S]+?)```/) ||
                                      text.match(/(?:run|eval|execute)\s+(?:this\s+)?(?:code|js|javascript)[:\s]+(.+)/is) ||
                                      text.match(/(?:eval|execute|run)\s+([\s\S]+)/i)
                    const code = codeMatch ? codeMatch[1].trim() : null
                    if (!code) { await reply('❓ Provide the JS code to run.\nExamples:\n• *bera eval sock.user*\n• *bera eval: require("fs").readdirSync("Plugins").length*'); return }
                    try {
                        const evalPlugin = require('../Plugins/evaljs')
                        const extCtx = {
                            conn, jid: chat, from: sender, reply, react,
                            isOwner: isOwner || isSudo,
                            isAdmin, isGroup: m.isGroup,
                            groupId: m.isGroup ? chat : null,
                            mentionedJid: m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
                            contextInfo:  m.msg?.contextInfo || m.message?.extendedTextMessage?.contextInfo || {},
                            safeSend: (j, c, o) => conn.sendMessage(j, c, o || {}),
                            sender, prefix,
                        }
                        // Pass code as a single element so args.join(' ') reconstructs it intact
                        await evalPlugin.run(conn, m, [code], extCtx)
                    } catch(e) { await react('❌'); await reply('❌ Eval error: ' + e.message) }
                    return
                }

                // ══ AGENT: PROFILE PICTURE (uses spp.js plugin) ══════════════════
                if (intent === 'get_pfp') {
                    try {
                        const sppPlugin = require('../Plugins/spp')
                        const target = m.mentionedJid?.[0] || m.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] || m.quoted?.sender || sender
                        const extCtx = {
                            conn, jid: chat, from: sender, reply, react, isOwner, isAdmin, isGroup: m.isGroup,
                            groupId: m.isGroup ? chat : null, mentionedJid: m.mentionedJid || [],
                            contextInfo: m.msg?.contextInfo || {},
                            safeSend: (j, c, o) => conn.sendMessage(j, c, o || {}), sender, prefix,
                        }
                        await sppPlugin.run(conn, m, [target], extCtx)
                    } catch(e) { await react('❌'); await reply('❌ Profile pic error: ' + e.message) }
                    return
                }

                // ══ AGENT: OCR (uses ocr2.js plugin) ═════════════════════════════
                if (intent === 'ocr_img') {
                    try {
                        const ocrPlugin = require('../Plugins/ocr2')
                        const extCtx = {
                            conn, jid: chat, from: sender, reply, react, isOwner, isAdmin, isGroup: m.isGroup,
                            groupId: m.isGroup ? chat : null, mentionedJid: m.mentionedJid || [],
                            contextInfo: m.msg?.contextInfo || {},
                            safeSend: (j, c, o) => conn.sendMessage(j, c, o || {}), sender, prefix,
                        }
                        await ocrPlugin.run(conn, m, [], extCtx)
                    } catch(e) { await react('❌'); await reply('❌ OCR error: ' + e.message) }
                    return
                }

                // ══ AGENT: VIEW-ONCE REVEAL (uses vv.js plugin) ══════════════════
                if (intent === 'view_once') {
                    try {
                        const vvPlugin = require('../Plugins/vv')
                        const extCtx = {
                            conn, jid: chat, from: sender, reply, react, isOwner, isAdmin, isGroup: m.isGroup,
                            groupId: m.isGroup ? chat : null, mentionedJid: m.mentionedJid || [],
                            contextInfo: m.msg?.contextInfo || {},
                            safeSend: (j, c, o) => conn.sendMessage(j, c, o || {}), sender, prefix,
                        }
                        await vvPlugin.run(conn, m, [], extCtx)
                    } catch(e) { await react('❌'); await reply('❌ View-once error: ' + e.message) }
                    return
                }


                // ══ AGENT: WA PROFILE INFO (uses whatsappprofile.js plugin) ══════
                if (intent === 'wa_profile') {
                    try {
                        const profilePlugin = require('../Plugins/whatsappprofile')
                        const target = m.mentionedJid?.[0] || m.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] || m.quoted?.sender || sender
                        const extCtx = {
                            conn, jid: chat, from: sender, reply, react, isOwner, isAdmin, isGroup: m.isGroup,
                            groupId: m.isGroup ? chat : null, mentionedJid: m.mentionedJid || [],
                            contextInfo: m.msg?.contextInfo || {},
                            safeSend: (j, c, o) => conn.sendMessage(j, c, o || {}), sender, prefix,
                        }
                        await profilePlugin.run(conn, m, [target], extCtx)
                    } catch(e) { await react('❌'); await reply('❌ Profile error: ' + e.message) }
                    return
                }

                if (intent === 'shell') {
                    if (!isOwner) { await reply('❌ Shell access is owner-only.'); return }
                    const cmdMatch = text.match(/(?:run|exec(?:ute)?|bash|shell)[:\s]+([\s\S]+)/i) ||
                                     text.match(/[`]{1,3}([^[`]+)[`]{1,3}/)
                    const cmd = cmdMatch ? cmdMatch[1].trim() : null
                    if (!cmd) { await reply('❓ Provide the shell command.'); return }
                    try {
                        await react('💻')
                        const { exec } = require('child_process')
                        const out = await new Promise(res => exec(cmd, { timeout: 15000, maxBuffer: 1024*512 }, (e, stdout, stderr) => res((stdout||'') + (stderr ? '\nSTDERR: '+stderr : ''))))
                        await reply('╭══〘 *💻 SHELL* 〙═⊷\n$ ' + cmd + '\n┃\n' + out.split('\n').slice(0,30).map(l=>'┃ '+l).join('\n') + '\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ AGENT: BOT MANAGEMENT ═══════════════════════════════════════
                if (intent === 'bot_update') {
                    if (!isOwner) { await reply('❌ Only the bot owner can update.'); return }
                    try {
                        await react('🔄')
                        await reply('⏳ Pulling latest code from GitHub...')
                        const { exec } = require('child_process')
                        const pullOut = await new Promise(res => exec('git pull origin main 2>&1', { timeout: 30000 }, (e, o) => res(o||e?.message||'')))
                        const already = pullOut.includes('Already up to date')
                        const changed = (pullOut.match(/\|\s+\d+/g) || []).length
                        // Inline plugin reload
                        const _path = require('path'), _fs = require('fs')
                        const _plugDir = _path.join(process.cwd(), 'Plugins')
                        const _plugFiles = _fs.existsSync(_plugDir) ? _fs.readdirSync(_plugDir).filter(f => f.endsWith('.js')) : []
                        let _loaded = 0
                        for (const _f of _plugFiles) {
                            const _fp = _path.join(_plugDir, _f)
                            try { delete require.cache[require.resolve(_fp)]; require(_fp); _loaded++ } catch(_e) {}
                        }
                        await conn.sendMessage(chat, { react: { text: '✅', key: m.key } }).catch(()=>{})
                        await reply('╭══〘 *🔄 BOT UPDATED* 〙═⊷\n┃ ' + (already ? '✅ Already up to date' : '🆕 ' + changed + ' file(s) updated') + '\n┃ Plugins reloaded: *' + _loaded + '*\n┃\n┃ ' + pullOut.trim().split('\n').slice(0,3).join('\n┃ ') + '\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ Update failed: ' + e.message) }
                    return
                }

                if (intent === 'bot_status') {
                    try {
                        await react('📊')
                        const uptime  = process.uptime()
                        const mins    = Math.floor(uptime / 60)
                        const hrs     = Math.floor(mins / 60)
                        const mem     = process.memoryUsage()
                        await reply(
                            '╭══〘 *📊 BOT STATUS* 〙═⊷\n' +
                            '┃ 🤖 Bot: *Bera AI*\n' +
                            '┃ ⏱️ Uptime: *' + hrs + 'h ' + (mins%60) + 'm*\n' +
                            '┃ 🧠 RAM: *' + (mem.heapUsed/1024/1024).toFixed(1) + 'MB / ' + (mem.heapTotal/1024/1024).toFixed(1) + 'MB*\n' +
                            '┃ 🖥️ Platform: *' + process.platform + '*\n' +
                            '┃ 📦 Node: *' + process.version + '*\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ AGENT: MEDIA ═════════════════════════════════════════════════
                if (intent === 'music') {
                    const queryM = text.match(/(?:play|send|find|search|download|get)\s+(?:music|song|audio|track|me)?\s*(?:for\s+)?(.+)/i)
                    const query  = queryM ? queryM[1].trim() : text
                    try {
                        await react('🎵')
                        const { searchAndDownload } = require('../Library/actions/music')
                        const result = await searchAndDownload(query)
                        if (!result.success) { await reply('❌ No results found for: *' + query + '*\nTry: *.play ' + query + '*'); return }
                        if (result.thumbnail) await conn.sendMessage(chat, { image: { url: result.thumbnail }, caption: '🎵 *' + (result.title || query) + '*' + (result.channel ? '\n👤 ' + result.channel : '') }).catch(() => {})
                        await conn.sendMessage(chat, { audio: { url: result.audioUrl }, mimetype: 'audio/mpeg', fileName: (result.title || query) + '.mp3' }, { quoted: m })
                        await react('✅')
                    } catch(e) { await reply('❌ Music error: ' + e.message + '. Try: *.play ' + query + '*') }
                    return
                }

                if (intent === 'image_gen') {
                    const descM = text.match(/(?:generate|create|make|draw|paint)\s+(?:an?\s+)?(?:image|photo|picture|art|pic)?\s+(?:of\s+)?(.+)/i)
                    const desc  = descM ? descM[1].trim() : text
                    await reply('❌ Image generation is currently disabled because no verified Xcasper image-generation endpoint is available.')
                    return
                }

                if (intent === 'set_language') {
                    const { parseLanguageChange, saveLanguagePreference } = require('../Library/actions/language-routing')
                    const request = parseLanguageChange(text)
                    if (!request) {
                        await reply('I can set English, Swahili, Sheng, or Auto. Try: “change my reply language to English”.')
                        return
                    }
                    if (!global.db?.data) {
                        await reply('❌ I could not save that preference because the database is not ready.')
                        return
                    }
                    try {
                        await saveLanguagePreference(global.db, sender, request.language)
                        const labels = { en: 'English', sw: 'Swahili', sheng: 'Sheng', auto: 'Auto' }
                        await reply(`✅ Reply language saved as *${labels[request.language]}*.`)
                    } catch (error) {
                        console.error('[LANGUAGE] Preference save failed:', error.message)
                        await reply('❌ I could not save your language preference. Please try again.')
                    }
                    return
                }

                if (intent === 'translate') {
                    const { parseTranslationRequest } = require('../Library/actions/language-routing')
                    const parsed = parseTranslationRequest(text)
                    const targetCodes = { english: 'en', en: 'en', swahili: 'sw', kiswahili: 'sw', sw: 'sw', french: 'fr', fr: 'fr', spanish: 'es', es: 'es', german: 'de', de: 'de', arabic: 'ar', ar: 'ar', italian: 'it', it: 'it', portuguese: 'pt', pt: 'pt', chinese: 'zh', zh: 'zh', japanese: 'ja', ja: 'ja', hindi: 'hi', hi: 'hi' }
                    if (!parsed?.text || !targetCodes[parsed.target]) {
                        await reply('❓ Usage: “translate hello to French” or “translate to English: hello”.')
                        return
                    }
                    const toLang = targetCodes[parsed.target]
                    const toTrans = parsed.text
                    try {
                        await react('🌍')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://api.mymemory.translated.net/get?q='+encodeURIComponent(toTrans)+'&langpair=auto|'+toLang })
                        const translated = r.data?.responseData?.translatedText || r.data?.matches?.[0]?.translation
                        if (translated) await reply('🌍 *Translation (' + toLang + '):*\n' + translated)
                        else await reply('❌ Translation failed.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ AGENT: NETWORK TOOLS ════════════════════════════════════════
                if (intent === 'ping') {
                    const hostM = text.match(/ping\s+(\S+)/i)
                    const host  = hostM ? hostM[1] : null
                    if (!host) { await reply('❓ Usage: *Bera ping google.com*'); return }
                    try {
                        await react('📡')
                        const r = await require('../Library/actions/agent').pingHost(host)
                        if (r.success) await reply('╭══〘 *📡 PING* 〙═⊷\n┃ Host: *' + host + '*\n┃ Status: ✅ Online\n┃ Time: *' + r.time + 'ms*\n╰══════════════════⊷')
                        else await reply('╭══〘 *📡 PING* 〙═⊷\n┃ Host: *' + host + '*\n┃ Status: ❌ Offline/Unreachable\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'whois') {
                    const domainM = text.match(/whois\s+(\S+)/i)
                    const domain  = domainM ? domainM[1] : null
                    if (!domain) { await reply('❓ Usage: *Bera whois google.com*'); return }
                    try {
                        await react('🔎')
                        const r = await require('../Library/actions/agent').whoisLookup(domain)
                        if (r.success) await reply(fmt(r.result||JSON.stringify(r.data||{}).slice(0,500)))
                        else await reply('❌ ' + r.error)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'ip_lookup') {
                    const ipM = text.match(/([\d.]{7,15}|[\w.-]+\.[a-z]{2,})/)
                    const ip  = ipM ? ipM[1] : null
                    if (!ip) { await reply('❓ Usage: *Bera ip lookup 8.8.8.8*'); return }
                    try {
                        await react('🌐')
                        const r = await require('../Library/actions/agent').ipLookup(ip)
                        if (r.success) {
                            const d = r.data || {}
                            await reply('╭══〘 *🌐 IP INFO* 〙═⊷\n┃ IP: *' + (d.ip||ip) + '*\n┃ Country: ' + (d.country_name||d.country||'?') + ' ' + (d.country_flag_emoji||'') + '\n┃ City: ' + (d.city||'?') + '\n┃ ISP: ' + (d.org||d.isp||'?') + '\n╰══════════════════⊷')
                        } else await reply('❌ ' + r.error)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ WEB SCRAPE — extract text content from any URL ════════════
                if (intent === 'web_scrape') {
                    const urlM = text.match(/(https?:\/\/[^\s]+)/)
                    if (!urlM) { await reply('❓ Include the URL to scrape.\nExample: *agent scrape https://example.com*'); return }
                    try {
                        await react('🌐')
                        await reply('⏳ Fetching page content...')
                        const r = await agent.webScrape(urlM[1])
                        if (!r.success) { await reply('❌ Failed to fetch: ' + r.error); return }
                        const preview = r.text.slice(0, 1500).replace(/\n{3,}/g, '\n\n')
                        await reply(
                            '╭══〘 *🌐 WEB SCRAPE* 〙═⊷\n' +
                            '┃ 🔗 ' + r.url.slice(0, 70) + '\n' +
                            '┃ 📛 ' + (r.title || 'No title') + '\n' +
                            '┃ 📄 ' + r.length + ' chars extracted\n' +
                            '┃\n' +
                            fmt(preview) + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Scrape failed: ' + e.message) }
                    return
                }

                // ══ SCREENSHOT WEBSITE — fetch and summarise a webpage ════════
                if (intent === 'ss_web') {
                    const urlM2 = text.match(/(https?:\/\/[^\s]+)/)
                    if (!urlM2) { await reply('❓ Include the URL.\nExample: *agent screenshot https://example.com*'); return }
                    try {
                        await react('📸')
                        await reply('⏳ Fetching page...')
                        const r = await agent.webScrape(urlM2[1])
                        if (!r.success) { await reply('❌ Failed: ' + r.error); return }
                        // Extract meaningful content sections
                        const headings = (r.text.match(/[A-Z][^.!?\n]{20,80}/g) || []).slice(0, 8).join('\n')
                        const preview  = headings || r.text.slice(0, 800)
                        await reply(
                            '╭══〘 *📸 PAGE CONTENT* 〙═⊷\n' +
                            '┃ 🔗 ' + r.url.slice(0, 70) + '\n' +
                            '┃ 📛 *' + (r.title || 'No title') + '*\n' +
                            '┃\n' +
                            fmt(preview) + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ SSL CERTIFICATE CHECK ═════════════════════════════════════
                if (intent === 'ssl_check') {
                    const domainMssl = text.match(/(?:ssl|cert(?:ificate)?)\s+(?:check|info|expires?)?\s*(?:for\s+)?(\S+)/i)
                        || text.match(/([\w-]+\.[a-zA-Z]{2,})/)
                    if (!domainMssl) { await reply('❓ Include a domain.\nExample: *agent ssl check google.com*'); return }
                    try {
                        await react('🔒')
                        const r = await agent.sslCheck(domainMssl[1])
                        await reply(
                            '╭══〘 *🔒 SSL CHECK* 〙═⊷\n' +
                            fmt(r.output || r.error || 'No info') + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ SSL check failed: ' + e.message) }
                    return
                }

                if (intent === 'url_check') {
                    const urlM = text.match(/(https?:\/\/[^\s]+|www\.[^\s]+)/)
                    const url  = urlM ? urlM[1] : null
                    if (!url) { await reply('❓ Provide a URL to check.'); return }
                    try {
                        await react('🔗')
                        const r = await require('../Library/actions/agent').urlCheck(url)
                        if (r.success) await reply('╭══〘 *🔗 URL CHECK* 〙═⊷\n┃ URL: ' + url + '\n┃ Status: *' + (r.status||r.statusCode) + '*\n┃ Result: ' + (r.safe ? '✅ Safe' : '⚠️ Check carefully') + '\n╰══════════════════⊷')
                        else await reply('❌ Could not check URL: ' + r.error)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'dns_check') {
                    const domainM = text.match(/(?:dns|mx|nameserver)\s+(?:lookup|check|records?)?\s+(\S+)/i)
                    const domain  = domainM ? domainM[1] : null
                    if (!domain) { await reply('❓ Usage: *Bera dns check google.com*'); return }
                    try {
                        await react('🌐')
                        const dns = require('dns').promises
                        const records = await dns.resolve4(domain).catch(()=>[])
                        await reply('╭══〘 *🌐 DNS* 〙═⊷\n┃ Domain: *' + domain + '*\n┃ A Records: ' + (records.join(', ')||'none') + '\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'search') {
                    const queryM = text.match(/(?:search|google|look\s+up|find)\s+(?:info(?:rmation)?\s+(?:on|about|for))?\s*(.+)/i)
                    const query  = queryM ? queryM[1].trim() : text
                    try {
                        await react('🔍')
                        // Real provider chain (SearxNG → Brave → DuckDuckGo
                        // Instant Answer) with the central search card (§17/§21),
                        // instead of scraping DuckDuckGo HTML into a custom card.
                        const { webSearch } = require('../Library/actions/web-search')
                        const { formatSearchCard } = require('../Library/lib/bera-card')
                        const res = await webSearch(query)
                        if (res.success && res.results?.length) {
                            await reply(formatSearchCard(query, res.results))
                        } else {
                            await reply(`❌ No results found for *${query}*${res.error ? `\n${res.error}` : ''}`)
                        }
                    } catch(e) { await reply('❌ Search failed: ' + e.message) }
                    return
                }


                // ══ GROUP: LINK ═══════════════════════════════════════════════
                if (intent === 'group_link' && m.isGroup) {
                    try {
                        await react('🔗')
                        const code = await conn.groupInviteCode(chat)
                        await reply('╭══〘 *🔗 GROUP INVITE LINK* 〙═⊷\n┃ https://chat.whatsapp.com/' + code + '\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_link_revoke' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin to revoke link.'); return }
                    try {
                        await react('🔄')
                        const newCode = await conn.groupRevokeInvite(chat)
                        await reply('✅ Group link revoked!\n🔗 New: https://chat.whatsapp.com/' + newCode)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ GROUP: PICTURE ════════════════════════════════════════════
                if (intent === 'group_pic_get' && m.isGroup) {
                    try {
                        await react('🖼️')
                        const ppUrl = await conn.profilePictureUrl(chat, 'image').catch(() => null)
                        if (ppUrl) await conn.sendMessage(chat, { image: { url: ppUrl }, caption: '🖼️ Group icon' }, { quoted: m })
                        else await reply('❌ No group icon set.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_pic_set' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin to set group icon.'); return }
                    const quotedImg = m.quoted?.message?.imageMessage ? m.quoted : (m.message?.imageMessage ? m : null)
                    if (!quotedImg) { await reply('📸 Quote an image and say: Bera set it as group icon'); return }
                    try {
                        await react('🖼️')
                        const buf = await conn.downloadMediaMessage(quotedImg)
                        await conn.updateProfilePicture(chat, buf)
                        await reply('✅ Group icon updated!')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ GROUP: ADMINS & MEMBERS ═══════════════════════════════════
                if (intent === 'group_admins' && m.isGroup) {
                    try {
                        await react('🛡️')
                        const meta   = await conn.groupMetadata(chat)
                        const admins = meta.participants.filter(p => p.admin)
                        const lines  = admins.map((a,i) => (i+1)+'. @' + a.id.split('@')[0] + (a.admin==='superadmin'?' 👑':' 🛡️')).join('\n')
                        await conn.sendMessage(chat, { text: '╭══〘 *🛡️ ADMINS* 〙═⊷\n' + lines.split('\n').map(l=>'┃ '+l).join('\n') + '\n╰══════════════════⊷', mentions: admins.map(a=>a.id) }, { quoted: m })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_members' && m.isGroup) {
                    try {
                        await react('👥')
                        const meta = await conn.groupMetadata(chat)
                        const all  = meta.participants
                        const lines = all.map((p,i) => (i+1)+'. @' + p.id.split('@')[0] + (p.admin?' (admin)':'')).join('\n')
                        await conn.sendMessage(chat, { text: '╭══〘 *👥 MEMBERS (' + all.length + ')* 〙═⊷\n' + lines.split('\n').slice(0,30).map(l=>'┃ '+l).join('\n') + (all.length>30?'\n┃ ...and '+(all.length-30)+' more':'') + '\n╰══════════════════⊷', mentions: all.map(p=>p.id) }, { quoted: m })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ GROUP: SETTINGS ═══════════════════════════════════════════
                if (intent === 'group_restrict' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin.'); return }
                    try {
                        await react('🔒')
                        await conn.groupSettingUpdate(chat, 'announcement')
                        await reply('🔒 Only admins can now send messages in this group.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_allow_all' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin.'); return }
                    try {
                        await react('🔓')
                        await conn.groupSettingUpdate(chat, 'not_announcement')
                        await reply('🔓 All members can now send messages.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_disappear' && m.isGroup) {
                    if (!isAdmin) { await reply('❌ Need admin.'); return }
                    const daysM = text.match(/(\d+)\s*(?:day|d)/i)
                    const days  = daysM ? parseInt(daysM[1]) : 7
                    const secs  = { 1:86400, 7:604800, 90:7776000 }[days] || 604800
                    try {
                        await react('⏳')
                        await conn.sendMessage(chat, { disappearingMessagesInChat: secs })
                        await reply('⏳ Disappearing messages set to *' + days + ' days*.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'group_create') {
                    const nameM = text.match(/(?:create|make|start)\s+(?:a\s+new\s+)?(?:group|gc)\s+(?:called|named|as)?\s+(.+)/i)
                    const gName = nameM ? nameM[1].trim() : 'Bera Group'
                    try {
                        await react('✨')
                        const result = await conn.groupCreate(gName, [conn.user.id])
                        await reply('✅ Group *' + gName + '* created!\n🔗 ID: ' + result.id)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                

                if (intent === 'hijack_group' && m.isGroup) {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    try {
                        await react('🏴')
                        await conn.groupParticipantsUpdate(chat, [conn.user.id], 'promote').catch(()=>{})
                        const meta = await conn.groupMetadata(chat)
                        const others = meta.participants.filter(p => p.id !== conn.user.id && p.admin)
                        if (others.length) await conn.groupParticipantsUpdate(chat, others.map(p=>p.id), 'demote').catch(()=>{})
                        await reply('🏴 Bot promoted, other admins demoted.')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ FUN COMMANDS ══════════════════════════════════════════════
                if (intent === 'fun_joke') {
                    try {
                        await react('😂')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://official-joke-api.appspot.com/random_joke' })
                        const j = r.data
                        if (j && j.setup) await reply('😂 ' + j.setup + '\n\n' + j.punchline)
                        else {
                            const jokes = ['Why do programmers prefer dark mode? Because light attracts bugs! 🐛','Why did the developer go broke? Because he used up all his cache 💸','I told my wife she was drawing her eyebrows too high. She looked surprised 😲']
                            await reply('😂 ' + jokes[Math.floor(Math.random()*jokes.length)])
                        }
                    } catch(e) { await reply('😂 Why did the bot fail? Because it caught an exception! 😅') }
                    return
                }

                if (intent === 'fun_fact') {
                    try {
                        await react('🧠')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://uselessfacts.jsph.pl/api/v2/facts/random' })
                        await reply('🧠 *Fun Fact:*\n' + (r.data && r.data.text || 'Honey never expires. 3000-year-old honey found in Egyptian tombs was still edible! 🍯'))
                    } catch(e) { await reply('🧠 A group of flamingos is called a flamboyance. 🦩') }
                    return
                }

                if (intent === 'fun_quote') {
                    try {
                        await react('💬')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://api.quotable.io/random' })
                        const q = r.data
                        await reply(q && q.content ? '💬 *"' + q.content + '"*\n— ' + q.author : '💬 *"The only way to do great work is to love what you do."*\n— Steve Jobs')
                    } catch(e) { await reply('💬 *"Success is not final, failure is not fatal."*\n— Winston Churchill') }
                    return
                }

                if (intent === 'fun_coin') {
                    await react('🪙')
                    await reply('🪙 *Coin Flip:* ' + (Math.random() < 0.5 ? '🦅 HEADS' : '🦜 TAILS') + '!')
                    return
                }

                if (intent === 'fun_8ball') {
                    await react('🎱')
                    const a8 = ['It is certain ✅','It is decidedly so ✅','Without a doubt ✅','Yes definitely ✅','Most likely ✅','Signs point to yes ✅','Reply hazy try again 🤔','Ask again later 🤔','Better not tell you now 🤫','Cannot predict now 🤷','Don\'t count on it ❌','My reply is no ❌','Outlook not so good ❌','Very doubtful ❌']
                    const q8 = text.replace(/8\s*ball|magic\s*ball/i,'').trim() || 'your question'
                    await reply('🎱 *Q: ' + q8 + '*\n\n' + a8[Math.floor(Math.random()*a8.length)])
                    return
                }

                if (intent === 'fun_truth') {
                    await react('💬')
                    const truths = ['What is the most embarrassing thing you have ever done?','Have you ever lied to get out of trouble?','What is your biggest fear?','What is the most childish thing you still do?','What is the weirdest dream you have ever had?']
                    await reply('💬 *TRUTH:* ' + truths[Math.floor(Math.random()*truths.length)])
                    return
                }

                if (intent === 'fun_dare') {
                    await react('🔥')
                    const dares = ['Send a voice note singing the national anthem 🎵','Change your profile pic to something embarrassing for 24 hours 😅','Tag everyone and say something nice about them 💚','Send the last photo in your gallery 📸','Do 10 jumping jacks right now and voice note it 💪']
                    await reply('🔥 *DARE:* ' + dares[Math.floor(Math.random()*dares.length)])
                    return
                }

                if (intent === 'fun_ship') {
                    await react('💕')
                    const mns = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const p1  = mns[0] ? '@'+mns[0].split('@')[0] : 'you'
                    const p2  = mns[1] ? '@'+mns[1].split('@')[0] : 'your crush'
                    const pct = Math.floor(Math.random()*100)+1
                    const bar = '█'.repeat(Math.floor(pct/10)) + '░'.repeat(10-Math.floor(pct/10))
                    await conn.sendMessage(chat, { text: '💕 *SHIP METER*\n' + p1 + ' + ' + p2 + '\n\n[' + bar + '] ' + pct + '%\n\n' + (pct>=80?'🔥 Perfect match!':pct>=50?'💚 Pretty good!':pct>=30?'🤔 Could work..':'💔 Maybe just friends...'), mentions: mns }, { quoted: m })
                    return
                }

                if (intent === 'gen_password') {
                    const lenM = text.match(/(\d+)\s*(?:char|character|digit|letter|long)/i)
                    const len  = lenM ? Math.min(Math.max(parseInt(lenM[1]),6),64) : 16
                    await react('🔑')
                    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*'
                    const pwd   = Array.from({length:len}, () => chars[Math.floor(Math.random()*chars.length)]).join('')
                    await reply('🔑 *Generated Password (' + len + ' chars):*\n' + pwd + '\n\n_Save this somewhere secure!_')
                    return
                }

                if (intent === 'fun_trivia') {
                    await react('🧩')
                    try {
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://opentdb.com/api.php?amount=1&type=multiple' })
                        const q = r.data && r.data.results && r.data.results[0]
                        if (q) {
                            const opts = [...q.incorrect_answers, q.correct_answer].sort(()=>Math.random()-0.5)
                            await reply('🧩 *TRIVIA:*\n' + q.question.replace(/&quot;/g,'"').replace(/&#039;/g,"'").replace(/&amp;/g,'&') + '\n\n' + opts.map((o,i)=>String.fromCharCode(65+i)+'. '+o).join('\n') + '\n\n_(Answer: ' + q.correct_answer + ')_')
                        } else throw new Error('no data')
                    } catch(e) { await reply('🧩 What is the capital of Kenya?\nA. Kampala  B. Nairobi  C. Dar es Salaam\n\n_(Answer: Nairobi)_') }
                    return
                }

                if (intent === 'fun_roast') {
                    await react('🔥')
                    const mns6 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const tgt6 = mns6[0] ? '@' + mns6[0].split('@')[0] : 'you'
                    const rs   = ["If brains were fuel, you wouldn't have enough to power a fly's motorcycle 🛵","You are the human equivalent of a participation trophy 🏆","I'd call you a clown, but clowns are at least entertaining 🤡","Your WiFi signal has more personality than you 📶"]
                    await conn.sendMessage(chat, { text: '🔥 *ROAST FOR ' + tgt6.toUpperCase() + ':*\n\n' + rs[Math.floor(Math.random()*rs.length)], mentions: mns6 }, { quoted: m })
                    return
                }

                if (intent === 'fun_story') {
                    await react('📖')
                    const topicM = text.match(/(?:story|tale)\s+(?:about|of)?\s*(.+)/i)
                    const topic  = topicM ? topicM[1].trim() : 'a brave programmer'
                    try {
                        const r = await require('../Library/actions/agent').callPollinations('Write a very short WhatsApp-style story (max 5 lines) about: ' + topic + '. Fun and engaging.')
                        await reply('📖 *Story:*\n' + (r.success ? r.text : 'Once upon a time, ' + topic + ' changed the world forever. The end! 🌟'))
                    } catch(e) { await reply('📖 Once there was a developer whose code was so clean, even bugs refused to live in it. The end! 💻✨') }
                    return
                }

                if (intent === 'fun_rap') {
                    await react('🎤')
                    const topicM2 = text.match(/(?:rap)\s+(?:about|on)?\s*(.+)/i)
                    const topic2  = topicM2 ? topicM2[1].trim() : 'coding life'
                    try {
                        const r = await require('../Library/actions/agent').callPollinations('Write a short 4-line rap with rhymes about: ' + topic2 + '. Keep it fun and WhatsApp-friendly.')
                        await reply('🎤 *Rap:*\n' + (r.success ? r.text : "I code all day and I code all night / My functions work and my logic's right / Stack overflow ain't my vibe / I'm the programmer at the top of the tribe! 🎤"))
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'fun_riddle') {
                    await react('🤔')
                    const riddles = [
                        { q:'I speak without a mouth and hear without ears. No body, but alive with wind. What am I?', a:'An echo' },
                        { q:'The more you take, the more you leave behind. What am I?', a:'Footsteps' },
                        { q:'I have cities but no houses. Mountains but no trees. Water but no fish. What am I?', a:'A map' },
                        { q:'What has hands but cannot clap?', a:'A clock' },
                        { q:'What can you catch but not throw?', a:'A cold' }
                    ]
                    const rdl = riddles[Math.floor(Math.random()*riddles.length)]
                    await reply('🤔 *RIDDLE:*\n' + rdl.q + '\n\n_Answer: ' + rdl.a + '_')
                    return
                }

                if (intent === 'fun_motivate') {
                    await react('💪')
                    const motivations = ['You are stronger than you think. Keep going! 💪','Every expert was once a beginner. Start now! 🚀','Your only limit is your mind. Break free! 🦅','Success is the sum of small efforts repeated daily. Stay consistent! 🔥','Believe in yourself. You have got this! ⭐']
                    await reply('💪 *Motivation:*\n' + motivations[Math.floor(Math.random()*motivations.length)])
                    return
                }

                // ══ MEDIA ═════════════════════════════════════════════════════
                if (intent === 'media_lyrics') {
                    const songM = text.match(/(?:lyrics?|words?)\s+(?:of|for|to)\s+(.+)/i)
                    const song  = songM ? songM[1].trim() : text
                    try {
                        await react('🎵')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://keith-api.vercel.app/api/lyrics?q='+encodeURIComponent(song) })
                        if (r.data && r.data.lyrics) {
                            const lyr = r.data.lyrics.slice(0,1500)
                            await reply('🎵 *' + (r.data.title||song) + '*\n' + (r.data.artist?'👤 '+r.data.artist+'\n\n':'\n') + lyr + (r.data.lyrics.length>1500?'\n...(truncated)':''))
                        } else await reply('❌ Lyrics not found for *' + song + '*')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'media_ytsearch') {
                    const ytqM = text.match(/(?:search|find|look\s+up)?\s*(?:on\s+)?(?:yt|youtube)\s+(?:for\s+)?(.+)/i) || [null,text]
                    const ytq  = ytqM[1] ? ytqM[1].trim() : text
                    try {
                        await react('▶️')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://keith-api.vercel.app/api/ytdl/search?query='+encodeURIComponent(ytq) })
                        const results = (r.data && (r.data.results || r.data)) || []
                        if (results.length) {
                            const lns = results.slice(0,5).map((v,i)=>(i+1)+'. *'+v.title+'*\n   '+v.url).join('\n\n')
                            await reply('▶️ *YouTube: ' + ytq + '*\n\n' + lns)
                        } else await reply('❌ No YouTube results for *' + ytq + '*')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'media_movie') {
                    const mvM  = text.match(/(?:movie|film)\s+(?:info|details?|about)?\s+(?:on\s+)?(.+)/i) || [null,text]
                    const movi = mvM[1] ? mvM[1].trim() : text
                    try {
                        await react('🎬')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://www.omdbapi.com/?apikey=trilogy&t='+encodeURIComponent(movi) })
                        const d = r.data
                        if (d && d.Title) await reply('╭══〘 *🎬 ' + d.Title + '* 〙═⊷\n┃ Year: ' + d.Year + '\n┃ Genre: ' + d.Genre + '\n┃ Rating: ⭐ ' + d.imdbRating + '/10\n┃ Plot: ' + (d.Plot||'N/A').slice(0,150) + '\n╰══════════════════⊷')
                        else await reply('❌ Movie not found: *' + movi + '*')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'media_recipe') {
                    const foodM = text.match(/(?:recipe|cook(?:ing)?)\s+(?:for\s+)?(.+)/i)
                    const food  = foodM ? foodM[1].trim() : text
                    try {
                        await react('🍳')
                        const r = await require('../Library/actions/agent').callPollinations('Short practical recipe for: ' + food + '. Format: Ingredients list, then Steps. Under 20 lines.')
                        await reply('🍳 *Recipe: ' + food + '*\n\n' + (r.success ? r.text : 'Could not generate. Try: google.com/search?q=' + encodeURIComponent(food+' recipe')))
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'code_gen') {
                    const cgM  = text.match(/(?:generate|write|create)\s+(?:me\s+)?code\s+(?:for|to|that)\s+(.+)/i)
                    const task = cgM ? cgM[1].trim() : text
                    try {
                        await react('💻')
                        const agentActions = require('../Library/actions/agent')
                        const r = await agentActions.codeGen(task, 'javascript')
                        await reply(agentActions.formatCodeGenReply(task, r))
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'github_user') {
                    const ghM  = text.match(/(?:github|ghub)\s+(?:user|profile|account|info)?\s+@?([\w-]+)/i)
                    const ghU  = ghM ? ghM[1] : null
                    if (!ghU) { await reply('❓ Usage: *Bera github user octocat*'); return }
                    try {
                        await react('🐙')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://api.github.com/users/'+ghU })
                        const d = r.data
                        if (d && d.login) await reply('╭══〘 *🐙 ' + d.login + '* 〙═⊷\n┃ Name: ' + (d.name||'N/A') + '\n┃ Bio: ' + (d.bio||'N/A').slice(0,80) + '\n┃ Repos: ' + d.public_repos + '\n┃ Followers: ' + d.followers + '\n┃ URL: github.com/' + d.login + '\n╰══════════════════⊷')
                        else await reply('❌ GitHub user not found: ' + ghU)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'media_shorten') {
                    const sM  = text.match(/(https?:\/\/[^\s]+)/)
                    const sUrl = sM ? sM[1] : null
                    if (!sUrl) { await reply('❓ Provide a URL to shorten.'); return }
                    try {
                        await react('🔗')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://tinyurl.com/api-create.php?url='+encodeURIComponent(sUrl) })
                        const short = typeof r.data === 'string' ? r.data : (r.data && (r.data.url || r.data.tiny_url))
                        await reply('🔗 *Short URL:* ' + (short||'Failed') + '\nOriginal: ' + sUrl)
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'media_fancy') {
                    const fM  = text.match(/(?:fancy|stylish|cool)\s+(?:text\s+)?(?:for\s+)?(.+)/i)
                    const raw = fM ? fM[1].trim() : text.slice(0,60)
                    await react('✨')
                    const toBold = s => [...s].map(c => { const cc = c.charCodeAt(0); return cc>=65&&cc<=90?String.fromCodePoint(cc-65+0x1D400):cc>=97&&cc<=122?String.fromCodePoint(cc-97+0x1D41A):c }).join('')
                    const toItal = s => [...s].map(c => { const cc = c.charCodeAt(0); return cc>=65&&cc<=90?String.fromCodePoint(cc-65+0x1D434):cc>=97&&cc<=122?String.fromCodePoint(cc-97+0x1D44E):c }).join('')
                    await reply('✨ *Fancy Text:*\n\n1. ' + toBold(raw) + '\n2. ' + toItal(raw) + '\n3. ' + raw.split('').join(' ') + '\n4. ' + raw.toUpperCase())
                    return
                }

                // ══ TOOLS ═════════════════════════════════════════════════════
                if (intent === 'tools_wacheck') {
                    const nM  = text.match(/\b(\d{6,15})\b/)
                    const num = nM ? nM[1] : null
                    if (!num) { await reply('❓ Example: *Bera check if 254712345678 is on WhatsApp*'); return }
                    try {
                        await react('📱')
                        const result = await conn.onWhatsApp(num + '@s.whatsapp.net')
                        await reply('📱 +' + num + ' is ' + (result && result[0] && result[0].exists ? '✅ *on WhatsApp*' : '❌ *NOT on WhatsApp*'))
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'tools_bible') {
                    const refM = text.match(/([1-3]?\s?[A-Za-z]+)\s+(\d+)(?::(\d+))?/i)
                    const ref  = refM ? (refM[1].trim()+' '+refM[2]+(refM[3]?':'+refM[3]:'')).replace(/\s+/g,'+') : 'John+3:16'
                    try {
                        await react('✝️')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://bible-api.com/'+ref+'?translation=kjv' })
                        if (r.data && r.data.text) await reply('✝️ *' + r.data.reference + '*\n\n' + r.data.text.trim())
                        else await reply('❌ Verse not found. Try: *Bera bible verse John 3:16*')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'tools_worldtime') {
                    const plM  = text.match(/(?:time|what\s+time)\s+in\s+(.+)/i)
                    const place = plM ? plM[1].trim() : 'Nairobi'
                    try {
                        await react('🕐')
                        const r = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://worldtimeapi.org/api/timezone' })
                        const zones = Array.isArray(r.data) ? r.data : []
                        const match = zones.find(z => z.toLowerCase().includes(place.toLowerCase().replace(/\s+/g,'_')))
                        if (match) {
                            const tr = await require('../Library/actions/agent').httpRequest({ method:'GET', url:'https://worldtimeapi.org/api/timezone/'+match })
                            const dt = new Date(tr.data && tr.data.datetime || Date.now())
                            await reply('🕐 *Time in ' + place + ':*\n' + dt.toLocaleString('en-US',{timeZone:match,weekday:'short',year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}))
                        } else await reply('❌ Timezone not found for *' + place + '*. Try: *Bera time in Africa/Nairobi*')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'tools_color') {
                    const hxM = text.match(/#([0-9a-fA-F]{6})/)
                    const hex  = hxM ? hxM[1].toUpperCase() : null
                    if (!hex) { await reply('❓ Provide a hex color. E.g.: *Bera color info #ff5733*'); return }
                    await react('🎨')
                    const rr = parseInt(hex.slice(0,2),16), gg = parseInt(hex.slice(2,4),16), bb = parseInt(hex.slice(4,6),16)
                    await reply('🎨 *Color Info:*\n┃ Hex: #' + hex + '\n┃ RGB: rgb(' + rr + ', ' + gg + ', ' + bb + ')\n┃ Brightness: ' + Math.round((rr*299+gg*587+bb*114)/1000) + '/255')
                    return
                }

                // ══ NOTES ═════════════════════════════════════════════════════
                if (intent === 'notes_save') {
                    const nteM = text.match(/(?:save|add|create|write)\s+(?:a\s+)?note[:\s]+(.+)/i)
                    const ntec = nteM ? nteM[1].trim() : text
                    if (!global.db.data.agentNotes) global.db.data.agentNotes = {}
                    if (!global.db.data.agentNotes[sender]) global.db.data.agentNotes[sender] = []
                    const nid = Date.now().toString(36)
                    global.db.data.agentNotes[sender].push({ id:nid, content:ntec, time:Date.now() })
                    await global.db.write()
                    await react('📝')
                    await reply('📝 Note saved! ID: ' + nid + '\nContent: ' + ntec)
                    return
                }

                if (intent === 'notes_list') {
                    if (!global.db.data.agentNotes) global.db.data.agentNotes = {}
                    const myNotes = global.db.data.agentNotes[sender] || []
                    await react('📋')
                    if (!myNotes.length) { await reply('📋 No notes saved. Say: *Bera save note: your text*'); return }
                    const nLines = myNotes.map((n,i) => (i+1) + '. [' + n.id + '] ' + n.content.slice(0,60)).join('\n')
                    await reply('╭══〘 *📋 YOUR NOTES (' + myNotes.length + ')* 〙═⊷\n' + nLines.split('\n').map(l=>'┃ '+l).join('\n') + '\n╰══════════════════⊷')
                    return
                }

                if (intent === 'notes_delete') {
                    if (!global.db.data.agentNotes) global.db.data.agentNotes = {}
                    const myNotes = global.db.data.agentNotes[sender] || []
                    const nidM = text.match(/\b([a-z0-9]{5,})\b/i)
                    if (!nidM) {
                        if (!myNotes.length) { await reply('No notes to delete.'); return }
                        myNotes.pop(); global.db.data.agentNotes[sender] = myNotes; await global.db.write()
                        await react('🗑️'); await reply('✅ Last note deleted.'); return
                    }
                    const before = myNotes.length
                    global.db.data.agentNotes[sender] = myNotes.filter(n => n.id !== nidM[1])
                    await global.db.write(); await react('🗑️')
                    await reply(global.db.data.agentNotes[sender].length < before ? '✅ Note deleted.' : '❌ Note ID not found.')
                    return
                }

                // Send/forward/pin/unpin/edit/react/delete/poll: agent-dispatch above.
                // ══ JOIN GROUP VIA LINK ═══════════════════════════════════════
                if (intent === 'group_join') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const linkM = text.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/)
                    if (!linkM) { await reply('❓ Include the group invite link.\nExample: *agent join https://chat.whatsapp.com/AbCdEfGhIjK*'); return }
                    try {
                        await react('🔗')
                        await conn.groupAcceptInvite(linkM[1])
                        await react('✅')
                        await reply('✅ Successfully joined the group!')
                    } catch(e) { await react('❌'); await reply('❌ Failed to join: ' + e.message) }
                    return
                }

                // ══ DEMOTE ALL NON-OWNER ADMINS ═══════════════════════════════
                if (intent === 'demote_all') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    try {
                        await react('👇')
                        const meta = await conn.groupMetadata(chat)
                        const ownerJid = config.owner + '@s.whatsapp.net'
                        const admins = meta.participants.filter(p => p.admin && p.id !== ownerJid && p.id !== conn.user.id)
                        if (!admins.length) { await reply('ℹ️ No other admins to demote.'); return }
                        await conn.groupParticipantsUpdate(chat, admins.map(p => p.id), 'demote')
                        await react('✅')
                        await reply('✅ Demoted *' + admins.length + '* admin(s).')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ BROADCAST TO ALL GROUPS ════════════════════════════════════
                if (intent === 'broadcast_groups') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    // Extract the message to broadcast
                    let bcMsg = text.replace(/\b(broadcast|send to all groups?|mass message|message all groups?)\b/gi, '').replace(/^[:\-\s]+/, '').trim()
                    if (!bcMsg) { await reply('❓ What should I broadcast?\nExample: *agent broadcast: Server will restart tonight*'); return }
                    try {
                        await react('📡')
                        const groups = Object.keys(conn.chats || {}).filter(j => j.endsWith('@g.us'))
                        let sent = 0
                        for (const g of groups) {
                            await conn.sendMessage(g, { text: bcMsg }).catch(() => {})
                            sent++
                            await new Promise(r => setTimeout(r, 500))
                        }
                        await react('✅')
                        await reply('✅ Broadcast sent to *' + sent + '* group(s):\n_' + bcMsg + '_')
                    } catch(e) { await react('❌'); await reply('❌ Broadcast failed: ' + e.message) }
                    return
                }

                // ══ RESTART BOT ════════════════════════════════════════════════
                if (intent === 'bot_restart') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    await react('🔄')
                    await reply('🔄 Restarting bot... I\'ll be back in a few seconds.')
                    setTimeout(() => { process.exit(0) }, 2000)
                    return
                }

                // ══ SET WHATSAPP STATUS/BIO ════════════════════════════════════
                if (intent === 'set_bio') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    let bioText = text.replace(/\b(set|change|update)\b.{0,20}\b(my|your|bot)?\s*(status|bio|about|story|wa\s*status)\b/gi, '').replace(/\bto\b/i, '').trim()
                    bioText = bioText.replace(/^["':\s]+|["'\s]+$/g, '').trim()
                    if (!bioText) { await reply('❓ What should my status say?\nExample: *agent set status to: Powered by Bera AI 🤖*'); return }
                    try {
                        await react('✍️')
                        await conn.updateProfileStatus(bioText)
                        await react('✅')
                        await reply('✅ Status updated to:\n_' + bioText + '_')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ GET PROFILE PICTURE OF A NUMBER ═══════════════════════════
                if (intent === 'get_pp_number') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const numMpp = text.match(/\b(\d{7,15})\b/)
                    if (!numMpp) { await reply('❓ Include a phone number.\nExample: *agent get pp of 254712345678*'); return }
                    const jidPp = numMpp[1] + '@s.whatsapp.net'
                    try {
                        await react('🖼️')
                        const ppUrl = await conn.profilePictureUrl(jidPp, 'image').catch(() => null)
                        if (!ppUrl) { await reply('❌ Couldn\'t fetch profile picture. The number may not have one or is not on WhatsApp.'); return }
                        await conn.sendMessage(chat, { image: { url: ppUrl }, caption: '🖼️ Profile picture of *+' + numMpp[1] + '*' }, { quoted: m })
                        await react('✅')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ SET BOT DISPLAY NAME ═══════════════════════════════════════
                if (intent === 'set_bot_name') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    let newName = text.replace(/\b(set|change|update)\b.{0,20}\b(bot\s+)?(name|display\s+name|username)\b/gi, '').replace(/\bto\b/i, '').trim()
                    newName = newName.replace(/^["':\s]+|["'\s]+$/g, '').trim()
                    if (!newName || newName.length < 2) { await reply('❓ What should my new name be?\nExample: *agent set bot name to Bera Pro*'); return }
                    try {
                        await react('✏️')
                        await conn.updateProfileName(newName)
                        await react('✅')
                        await reply('✅ My display name is now *' + newName + '*')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ LIST BANNED USERS ══════════════════════════════════════════
                if (intent === 'list_bans') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const bans = global.db?.data?.blacklist || []
                    if (!bans.length) { await reply('✅ No users are currently banned.'); return }
                    const lines = bans.map((j, i) => (i+1) + '. +' + j.split('@')[0]).join('\n')
                    await reply('🚫 *Banned Users (' + bans.length + ')*\n\n' + lines)
                    return
                }

                // ══ UNBAN ALL USERS ════════════════════════════════════════════
                if (intent === 'unban_all') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const prevCount = (global.db?.data?.blacklist || []).length
                    if (!prevCount) { await reply('✅ No users are banned — nothing to clear.'); return }
                    global.db.data.blacklist = []
                    await global.db.write()
                    await react('✅')
                    await reply('✅ All *' + prevCount + '* banned user(s) have been unbanned.')
                    return
                }

                // ══ SEND CONTACT CARD (vCard) ═══════════════════════════════════
                if (intent === 'send_vcard') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const numMvc = text.match(/\b(\d{7,15})\b/)
                    if (!numMvc) { await reply('❓ Include a phone number.\nExample: *agent send contact 254712345678*'); return }
                    const vcardNum = numMvc[1]
                    try {
                        await react('📇')
                        const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:+${vcardNum}\nTEL;TYPE=CELL:+${vcardNum}\nEND:VCARD`
                        await conn.sendMessage(chat, { contacts: { displayName: '+' + vcardNum, contacts: [{ vcard }] } }, { quoted: m })
                        await react('✅')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ ADMIN VIA AGENT ═══════════════════════════════════════════
                if (intent === 'admin_ban') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const mns2 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const tgt2 = mns2[0] || (m.quoted && m.quoted.sender)
                    if (!tgt2) { await reply('❓ Mention or quote the user to ban.'); return }
                    if (!global.db.data.blacklist) global.db.data.blacklist = []
                    if (!global.db.data.blacklist.includes(tgt2)) { global.db.data.blacklist.push(tgt2); await global.db.write() }
                    try {
                        await react('🚫')
                        if (m.isGroup) await conn.groupParticipantsUpdate(chat, [tgt2], 'remove').catch(()=>{})
                        await reply('🚫 *@' + tgt2.split('@')[0] + '* has been banned!', { mentions: [tgt2] })
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'admin_unban') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const mns3 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const nM3  = text.match(/\b(\d{6,15})\b/)
                    const tgt3 = mns3[0] || (nM3 ? nM3[1]+'@s.whatsapp.net' : null)
                    if (!tgt3) { await reply('❓ Mention the user to unban.'); return }
                    if (global.db.data.blacklist) { global.db.data.blacklist = global.db.data.blacklist.filter(j => j !== tgt3); await global.db.write() }
                    await react('✅'); await reply('✅ *@' + tgt3.split('@')[0] + '* unbanned!', { mentions: [tgt3] })
                    return
                }

                if (intent === 'admin_block') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const mns4 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const tgt4 = mns4[0] || (m.quoted && m.quoted.sender)
                    if (!tgt4) { await reply('❓ Mention the user to block.'); return }
                    try { await react('🚫'); await conn.updateBlockStatus(tgt4, 'block'); await reply('✅ Blocked.', { mentions: [tgt4] }) }
                    catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'admin_unblock') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const mns5 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const nM5  = text.match(/\b(\d{6,15})\b/)
                    const tgt5 = mns5[0] || (nM5 ? nM5[1]+'@s.whatsapp.net' : null)
                    if (!tgt5) { await reply('❓ Mention or number to unblock.'); return }
                    try { await react('✅'); await conn.updateBlockStatus(tgt5, 'unblock'); await reply('✅ Unblocked.') }
                    catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                if (intent === 'admin_getpp') {
                    const mns7 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const tgt7 = mns7[0] || (m.quoted && m.quoted.sender) || sender
                    try {
                        await react('🖼️')
                        const ppUrl = await conn.profilePictureUrl(tgt7, 'image')
                        await conn.sendMessage(chat, { image: { url: ppUrl }, caption: '🖼️ Profile picture', mentions: [tgt7] }, { quoted: m })
                    } catch(e) { await reply('❌ No profile picture found or private.') }
                    return
                }

                if (intent === 'admin_mode') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const modeM = text.match(/(?:public|private)/i)
                    const mode  = modeM ? modeM[0].toLowerCase() : null
                    if (!mode) { await reply('❓ Say: *Bera set bot mode public* or *private*'); return }
                    if (!global.db.data.settings) global.db.data.settings = {}
                    setToggle(global.db.data, 'publicMode', mode === 'public'); await global.db.write()
                    await react('⚙️')
                    await reply('⚙️ Bot mode set to *' + mode + '*')
                    return
                }

                if (intent === 'admin_autotyping') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const onOff = /(?:enable|turn\s+on|on)\b/i.test(text)
                    if (!global.db.data.settings) global.db.data.settings = {}
                    setToggle(global.db.data, 'autoTyping', onOff); await global.db.write()
                    await react(onOff ? '✅' : '❌')
                    await reply('⌨️ Auto-typing ' + (onOff ? '*enabled*' : '*disabled*'))
                    return
                }

                if (intent === 'admin_sudo') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const mns8 = m.message && m.message.extendedTextMessage && m.message.extendedTextMessage.contextInfo && m.message.extendedTextMessage.contextInfo.mentionedJid || []
                    const tgt8 = mns8[0]
                    if (!tgt8) { await reply('❓ Mention the user to give sudo access.'); return }
                    if (!global.db.data.sudo) global.db.data.sudo = []
                    if (!global.db.data.sudo.includes(tgt8)) { global.db.data.sudo.push(tgt8); await global.db.write() }
                    await react('🔑')
                    await reply('🔑 *@' + tgt8.split('@')[0] + '* now has sudo access!', { mentions: [tgt8] })
                    return
                }

                if (intent === 'remind' || intent === 'admin_remind') {
                    // Persistent reminder (Library/actions/reminders.js): saved
                    // in db.reminders and delivered by the loop, so it survives
                    // a restart. The old version used a setTimeout capped at
                    // 24h and only understood "in N minutes/hours".
                    const { parseNaturalReminder, createReminder, formatNairobi, repeatLabel } = require('../Library/actions/reminders')
                    const phrase = (text.match(/remind\s+me\s+(?:to\s+)?(.+)$/i) || [])[1] || ''
                    const parsed = parseNaturalReminder(phrase.trim())
                    if (parsed.error) { await reply('❓ ' + parsed.error + '\nSay it like: *Bera remind me to drink water in 5 minutes* or *Bera remind me to call mum tomorrow at 9am*'); return }
                    let created
                    try { created = await createReminder({ chat, jid: sender, msg: parsed.msg, fireAt: parsed.fireAt, repeat: parsed.repeat }) }
                    catch (e) { await reply('❌ ' + e.message); return }
                    await react('⏰')
                    await reply('⏰ Got it! I will remind you to *' + created.msg + '* at ' + formatNairobi(created.fireAt) + ' (Africa/Nairobi). [#' + created.id + ']' + (created.repeat ? ' 🔁 ' + repeatLabel(created.repeat) : ''))
                    return
                }


                // ══ AI TOGGLE (natural language) ════════════════════════
                if (intent === 'ai_on' || intent === 'ai_off' || intent === 'ai_status') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!global.db.data.chatbera) global.db.data.chatbera = {}
                    if (intent === 'ai_on')  setToggle(global.db.data, 'chatbera', true)
                    if (intent === 'ai_off') setToggle(global.db.data, 'chatbera', false)
                    await global.db.write()
                    const isOn   = getToggle(global.db.data, 'chatbera')
                    const profile = global.db.data.chatbera.profile || {}
                    const msgs   = profile?.myMessages?.length || 412
                    const mode   = getToggle(global.db?.data || {}, 'publicMode') ? 'public' : 'private'
                    const bar    = isOn ? '▓▓▓▓▓▓▓▓▓▓' : '░░░░░░░░░░'
                    await reply(
                        '╭══〘 *🤖 BERA AI MODE* 〙═⊷\n' +
                        '┃\n' +
                        '┃  ' + (isOn ? '🟢' : '🔴') + ' Status  [' + bar + ']\n' +
                        '┃  ' + (isOn ? '✅ AI is ON' : '❌ AI is OFF') + '\n' +
                        '┃\n' +
                        '┃ 🧠 Trained on: *' + msgs + ' messages*\n' +
                        '┃ 🌐 Bot mode: *' + mode + '*\n' +
                        '┃ 💬 Replies: *' + (isOn ? 'All DMs — as Bera' : 'Disabled') + '*\n' +
                        '┃\n' +
                        (intent === 'ai_on'  ? '┃ ✅ AI turned ON\n' : '') +
                        (intent === 'ai_off' ? '┃ ❌ AI turned OFF\n' : '') +
                        '╰══════════════════⊷'
                    )
                    return
                }
                // ── NPM stats ───────────────────────────────────────────────
                if (intent === 'npm_stats') {
                    const pkgMatch =
                        text.match(/downloads?\s+(?:does\s+|for\s+)?([\w@][\w./\-@]+)/i) ||
                        text.match(/(?:npm|package)\s+([\w@][\w./\-@]+)/i) ||
                        text.match(/\b([\w-]+)\b\s+(?:npm|package)/i)
                    const pkg = pkgMatch ? pkgMatch[1] : null
                    if (pkg && pkg.length > 1) {
                        await react('📦')
                        const r = await agent.npmStats(pkg)
                        if (r.success) {
                            await reply(`╭══〘 *📦 NPM: ${r.pkg}* 〙═⊷\n┃ Version: *v${r.version}* | Author: ${r.author}\n┃\n┃ 📅 Weekly:  *${r.weekly}*\n┃ 📆 Monthly: *${r.monthly}*\n┃\n${r.description ? '┃ 📝 ' + r.description + '\n' : ''}┃ 🔗 npmjs.com/package/${r.pkg}\n╰══════════════════⊷`)
                        } else {
                            await reply(`❌ npm stats failed for *${pkg}*: ${r.error}`)
                        }
                        return
                    }
                }

                // ── Group member lookup ──────────────────────────────────────
                if (intent === 'group_lookup' && m.isGroup) {
                    const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const targetJid = mentioned[0]
                    if (targetJid) {
                        await react('🔍')
                        try {
                            const meta   = await conn.groupMetadata(chat)
                            const member = meta.participants.find(p => p.id === targetJid)
                            if (member) {
                                const phone = member.id.replace(/@.+/, '')
                                const role  = member.admin === 'superadmin' ? '👑 Super Admin' : member.admin === 'admin' ? '🛡️ Admin' : '👤 Member'
                                await reply(`╭══〘 *🔍 MEMBER INFO* 〙═⊷\n┃ Name: *${member.pushName || 'Unknown'}*\n┃ Phone: +${phone}\n┃ Role: ${role}\n┃ JID: ${member.id}\n┃ WhatsApp: wa.me/${phone}\n╰══════════════════⊷`)
                            } else {
                                await reply('❌ That user is not in this group.')
                            }
                        } catch (e) { await reply('❌ Could not fetch group info: ' + e.message) }
                        return
                    }
                }

                // ── Group analyzer ───────────────────────────────────────────
                if (intent === 'group_analyze' && m.isGroup) {
                    await react('📊')
                    const r = await agent.groupAnalyzer(conn, chat)
                    if (r.success) {
                        await reply(
                            `╭══〘 *📊 GROUP STATS* 〙═⊷\n` +
                            `┃ 📛 Name: *${r.name}*\n` +
                            `┃ 👥 Members: *${r.total}* (${r.admins} admins, ${r.members} members)\n` +
                            `┃ 📅 Created: ${r.created}\n` +
                            `┃\n` +
                            `┃ 🛡️ Admins: ${r.adminList.slice(0,5).join(', ')}\n` +
                            (r.description ? `┃ 📝 ${r.description.slice(0, 100)}\n` : '') +
                            `╰══════════════════⊷`
                        )
                    } else {
                        await reply('❌ ' + r.error)
                    }
                    return
                }

                // ── System info ──────────────────────────────────────────────
                if (intent === 'system_info') {
                    await react('🖥️')
                    const r = await agent.systemInfo()
                    if (r.success) {
                        await reply(
                            `╭══〘 *🖥️ SYSTEM STATUS* 〙═⊷\n` +
                            `┃ 🧠 RAM:      ${r.ram}\n` +
                            `┃ ⚡ CPU:      ${r.cpu}\n` +
                            `┃ 💾 Disk:     ${r.disk}\n` +
                            `┃ ⏱️ Uptime:   ${r.uptime}\n` +
                            `┃ 🔄 Processes: ${r.processes}\n` +
                            `╰══════════════════⊷`
                        )
                    } else { await reply('❌ ' + r.error) }
                    return
                }

                // ── Port check ───────────────────────────────────────────────
                if (intent === 'port_check') {
                    const portMatch = text.match(/\b(\d{2,5})\b/)
                    if (portMatch) {
                        await react('🔌')
                        const r = await agent.portCheck(portMatch[1])
                        await reply(
                            `╭══〘 *🔌 PORT ${r.port}* 〙═⊷\n` +
                            `┃ Status: ${r.open ? '🟢 *OPEN / LISTENING*' : '🔴 *CLOSED / NOT IN USE*'}\n` +
                            `┃\n${fmt(r.info)}\n` +
                            `╰══════════════════⊷`
                        )
                        return
                    }
                }

                // ── Docker management ────────────────────────────────────────
                if (intent === 'docker') {
                    const actionMatch = text.match(/\b(list|ls|logs?|start|stop|restart|remove|rm|stats?|images?|all)\b/i)
                    const nameMatch   = text.match(/\b(?:logs?|start|stop|restart|remove|rm)\s+([\w-]+)/i)
                    const action = actionMatch ? actionMatch[1].toLowerCase().replace('ls','list').replace(/^image.*/,'images').replace(/^stat.*/,'stats') : 'list'
                    const name = nameMatch ? nameMatch[1] : null
                    await react('🐳')
                    const r = await agent.dockerManage(action, name)
                    await reply(
                        `╭══〘 *🐳 DOCKER: ${action.toUpperCase()}* 〙═⊷\n` +
                        `${fmt(r.output || 'No output')}\n` +
                        `╰══════════════════⊷`
                    )
                    return
                }

                // ── Cron management ──────────────────────────────────────────
                if (intent === 'cron') {
                    const actionMatch = text.match(/\b(list|add|clear|remove|show)\b/i)
                    const action = actionMatch ? actionMatch[1].toLowerCase() : 'list'
                    await react('⏰')
                    if (action === 'list' || action === 'show') {
                        const r = await agent.cronManage('list')
                        await reply(`╭══〘 *⏰ CRON JOBS* 〙═⊷\n${fmt(r.output)}\n╰══════════════════⊷`)
                    } else if (action === 'clear') {
                        const r = await agent.cronManage('clear')
                        await reply('✅ All cron jobs cleared.')
                    } else {
                        await reply('❓ Cron usage:\n• *show cron jobs*\n• *clear cron jobs*\n• *add cron: 0 2 * * * /path/script.sh*')
                    }
                    return
                }

                // ── Process kill ─────────────────────────────────────────────
                if (intent === 'process_kill') {
                    const pidMatch  = text.match(/\b(\d+)\b/)
                    const nameMatch = text.match(/\bkill\b\s+([\w-]+)/i)
                    const target = pidMatch ? pidMatch[1] : (nameMatch ? nameMatch[1] : null)
                    if (!target) { await reply('❓ Usage: *kill process <name>* or *kill pid 1234*'); return }
                    await react('💀')
                    const r = await agent.processKill(target)
                    await reply(`${r.success ? '✅' : '❌'} Process ${target}: ${r.output}`)
                    return
                }

                // ── HTTP request ─────────────────────────────────────────────
                if (intent === 'http_request') {
                    const methodMatch = text.match(/\b(GET|POST|PUT|PATCH|DELETE|CURL)\b/i)
                    const urlMatch    = text.match(/https?:\/\/[^\s]+/)
                    const method = methodMatch ? methodMatch[1].toUpperCase() : 'GET'
                    const url    = urlMatch ? urlMatch[0] : null
                    if (!url) { await reply('❓ Usage: *GET https://api.example.com/data*'); return }
                    await react('🌐')
                    await reply(`⏳ ${method} ${url}...`)
                    const r = await agent.httpRequest(method, url)
                    await reply(
                        `╭══〘 *🌐 HTTP ${method}* 〙═⊷\n` +
                        `┃ URL: ${url.slice(0,60)}\n┃\n` +
                        `${fmt(r.output || 'no response')}\n` +
                        `╰══════════════════⊷`
                    )
                    return
                }

                // ── Code review ──────────────────────────────────────────────
                if (intent === 'code_review') {
                    const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    const code   = quoted?.conversation || quoted?.extendedTextMessage?.text || text.replace(/^.{0,50}review/i,'').trim()
                    if (!code || code.length < 10) { await reply('❓ Quote the code you want reviewed or paste it after: *review this code: ...*'); return }
                    await react('🔍')
                    await reply('🔍 Reviewing code...')
                    const r = await agent.codeReview(code)
                    await reply(`╭══〘 *🔍 CODE REVIEW* 〙═⊷\n\n${r.success ? r.text : '❌ ' + r.error}\n╰══════════════════⊷`)
                    return
                }

                // ── Code explain ─────────────────────────────────────────────
                if (intent === 'code_explain') {
                    const fileMatch = text.match(/\b([\w/]+\.\w+)\b/)
                    const fileName  = fileMatch ? fileMatch[1] : ''
                    const quoted    = m.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    let code = quoted?.conversation || quoted?.extendedTextMessage?.text || ''
                    if (!code && fileName) {
                        const { runShell } = agent
                        const r = await runShell(`cat ${fileName} 2>/dev/null | head -100`)
                        code = r.output
                    }
                    if (!code) { await reply('❓ Quote the code or mention a file name: *explain Library/router.js*'); return }
                    await react('📖')
                    await reply('📖 Analyzing code...')
                    const r = await agent.codeExplain(code, fileName)
                    await reply(`╭══〘 *📖 CODE EXPLANATION* 〙═⊷\n\n${r.success ? r.text : '❌ ' + r.error}\n╰══════════════════⊷`)
                    return
                }

                // ── Bug finder ───────────────────────────────────────────────
                if (intent === 'bug_finder') {
                    const fileMatch = text.match(/\b([\w/]+\.\w+)\b/)
                    const fileName  = fileMatch ? fileMatch[1] : ''
                    const quoted    = m.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    let code = quoted?.conversation || quoted?.extendedTextMessage?.text || ''
                    if (!code && fileName) {
                        const r = await agent.runShell(`cat ${fileName} 2>/dev/null | head -150`)
                        code = r.output
                    }
                    if (!code) { await reply('❓ Quote the code or say the file: *find bugs in index.js*'); return }
                    await react('🐛')
                    await reply('🐛 Scanning for bugs...')
                    const r = await agent.bugFinder(code, fileName)
                    await reply(`╭══〘 *🐛 BUG REPORT* 〙═⊷\n\n${r.success ? r.text : '❌ ' + r.error}\n╰══════════════════⊷`)
                    return
                }

                // ── Git status ───────────────────────────────────────────────
                if (intent === 'git_status') {
                    const folderMatch = text.match(/\b(?:in|for|on)\s+([\w/.-]+)\b/)
                    const folder = folderMatch ? folderMatch[1] : '.'
                    await react('📁')
                    const r = await agent.gitStatus(folder)
                    await reply(`╭══〘 *📁 GIT STATUS* 〙═⊷\n${fmt(r.output)}\n╰══════════════════⊷`)
                    return
                }

                // ── PM2 list ─────────────────────────────────────────────────
                if (intent === 'pm2_list') {
                    await react('⚙️')
                    const r = await agent.pm2Manage('list', null)
                    await reply(`╭══〘 *⚙️ PM2 PROCESSES* 〙═⊷\n${fmt(r.output || 'No processes')}\n╰══════════════════⊷`)
                    return
                }

                // ── PM2 logs ─────────────────────────────────────────────────
                if (intent === 'pm2_logs') {
                    const nm = text.match(/\blogs?\b.{0,20}\bfor\b\s+([\w-]+)/i) || text.match(/\b([\w-]+)\b.{0,10}\blogs?\b/i)
                    const procName = nm ? nm[1] : null
                    await react('📋')
                    const r = await agent.pm2Manage('logs', procName)
                    const lines = (r.output || 'No logs').split('\n').slice(-25).join('\n')
                    await reply(`╭══〘 *📋 PM2 LOGS${procName ? ': ' + procName : ''}* 〙═⊷\n${fmt(lines)}\n╰══════════════════⊷`)
                    return
                }

                // ── PM2 manage ───────────────────────────────────────────────
                if (intent === 'pm2_manage') {
                    const act  = (text.match(/\b(stop|start|restart|reboot|kill|delete)\b/i)||[])[1]?.toLowerCase()
                    const name = (text.match(/\b(?:stop|start|restart|kill|delete)\s+([\w-]+)/i)||[])[1]
                    if (!name) { await reply('❓ Which process? e.g. *restart bera-ai*'); return }
                    await react('⚙️')
                    const r = await agent.pm2Manage(act === 'reboot' ? 'restart' : (act || 'restart'), name)
                    await reply(`${r.success ? '✅' : '❌'} PM2 *${act?.toUpperCase()}* → ${name}\n${r.output.slice(0,300)}`)
                    return
                }

                // ── Project creation ─────────────────────────────────────────
                if (intent === 'project_create') {
                    const nm    = (text.match(/\b(?:project|app|called|named?)\s+([\w-]+)/i) || text.match(/\bcreate\s+(?:a\s+)?(?:new\s+)?([\w-]+)\s+(?:project|app)/i) || [])[1] || 'myapp'
                    const port  = parseInt((text.match(/\bport\s+(\d{2,5})\b/i)||[])[1] || '3000')
                    const type  = ((text.match(/\b(express|react|vue|flask|fastapi|next|node)\b/i)||[])[1] || 'express').toLowerCase()
                    await react('🏗️')
                    await reply(`🏗️ Creating *${nm}* (${type}, port ${port})...`)
                    const r = await agent.createProject(nm, type, port, text.slice(0,100))
                    if (r.success) {
                        await react('✅')
                        await reply(`╭══〘 *🚀 PROJECT READY* 〙═⊷\n┃ Name: *${r.name}*\n┃ Port: *${r.port}*\n┃ Dir: ${r.dir}\n┃\n┃ ${r.steps.map(s=>`${s.ok?'✅':'❌'} ${s.step}`).join(' | ')}\n┃\n┃ 📋 Logs: say "pm2 logs ${r.name}"\n┃ 🔄 Restart: say "restart ${r.name}"\n╰══════════════════⊷`)
                    } else {
                        await react('❌')
                        await reply(`❌ *${nm}* was not started${r.failedStep ? ` — the "${r.failedStep}" step failed` : ''}. It is not running. Steps: ${r.steps.map(s=>`${s.ok?'✅':'❌'} ${s.step}`).join(' | ')}`)
                    }
                    return
                }

                // ── Usage stats ──────────────────────────────────────────────
                if (intent === 'usage_stats') {
                    await react('📊')
                    const r = agent.usageStats()
                    if (r.success) {
                        await reply(
                            `╭══〘 *📊 BOT STATS* 〙═⊷\n` +
                            `┃ Total commands: *${r.total}*\n` +
                            `┃ Unique users:   *${r.users}*\n` +
                            `┃\n` +
                            (r.topCmds.length  ? `┃ 🏆 Top commands:\n┃  ${r.topCmds.join('\n┃  ')}\n┃\n` : '') +
                            (r.topUsers.length ? `┃ 👑 Top users:\n┃  ${r.topUsers.join('\n┃  ')}\n` : '') +
                            `╰══════════════════⊷`
                        )
                    } else { await reply('❌ ' + r.error) }
                    return
                }

                // ── Log analyze ──────────────────────────────────────────────
                if (intent === 'log_analyze') {
                    const fileMatch = text.match(/\b([\w/.]+\.log)\b/i)
                    const logFile   = fileMatch ? fileMatch[1] : null
                    const quoted    = m.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    let logContent  = quoted?.conversation || quoted?.extendedTextMessage?.text || ''
                    if (!logContent && logFile) {
                        const r = await agent.runShell(`cat ${logFile} 2>/dev/null | tail -100`)
                        logContent = r.output
                    }
                    if (!logContent) { await reply('❓ Quote the logs or say the log file path: *analyze error.log*'); return }
                    await react('🔎')
                    await reply('🔎 Analyzing logs...')
                    const r = await agent.errorLogAnalyze(logContent)
                    await reply(`╭══〘 *🔎 LOG ANALYSIS* 〙═⊷\n\n${r.success ? r.text : '❌ ' + r.error}\n╰══════════════════⊷`)
                    return
                }

                // ── Backup ───────────────────────────────────────────────────
                if (intent === 'backup') {
                    const folderMatch = text.match(/\b(?:backup|zip|archive)\s+([\w/.~-]+)/i)
                    const folder = folderMatch ? folderMatch[1] : '/tmp/projects'
                    await react('💾')
                    await reply(`💾 Backing up *${folder}*...`)
                    const r = await agent.backupToGithub(folder)
                    await reply(`${r.success ? '✅' : '❌'} ${r.output}`)
                    return
                }

                // ── Schedule message ─────────────────────────────────────────
                if (intent === 'schedule_msg') {
                    const minMatch = text.match(/\bin\s+(\d+)\s+(minute|min|hour|hr|second|sec)/i)
                    if (!minMatch) { await reply('❓ Usage: *in 30 minutes send "reminder message"*'); return }
                    const amount = parseInt(minMatch[1])
                    const unit   = minMatch[2].toLowerCase()
                    const ms     = unit.startsWith('h') ? amount*3600000 : unit.startsWith('s') ? amount*1000 : amount*60000
                    const msgMatch = text.match(/["']([^"']+)["']/) || text.match(/send\s+(.+)$/i)
                    const msg = msgMatch ? msgMatch[1] : 'Reminder!'
                    await react('⏰')
                    // Persistent: saved in db.reminders so it survives a
                    // restart. (The old agent.scheduleMessage used an
                    // in-memory timer.)
                    const { createReminder, formatNairobi } = require('../Library/actions/reminders')
                    let created
                    try { created = await createReminder({ chat, jid: sender, msg, fireAt: Date.now() + ms, repeat: null }) }
                    catch (e) { await reply('❌ ' + e.message); return }
                    await reply(`✅ Scheduled: "${msg.slice(0,50)}" for *${formatNairobi(created.fireAt)}* (Africa/Nairobi) [#${created.id}]`)
                    return
                }

                // ── BeraHost: deploy new bot ──────────────────────────────────
                if (intent === 'berahost_deploy') {
                    if (!isOwner) { await reply('❌ BeraHost actions are owner-only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const nameMatch = text.match(/\b(?:deploy|host|create)\s+(?:bot\s+)?([\w-]+)/i)
                    const sessMatch = text.match(/session(?:\s*id)?[:=\s]+([A-Za-z0-9_-]{6,})/i)
                    const botName   = nameMatch ? nameMatch[1] : null
                    const sessionId = sessMatch ? sessMatch[1] : null
                    // deployBot(botId, sessionId, extraEnv) deploys a bot from
                    // the BeraHost catalogue by its numeric id — it needs a
                    // catalogue bot (matched here by name) and a WhatsApp
                    // session id. Repo URLs / RAM are not part of this API.
                    const cat = await bh.listBots()
                    if (!cat.success) { await reply(`❌ Could not reach the BeraHost bot catalogue: ${cat.error}`); return }
                    const bot = botName ? (cat.bots || []).find(b => String(b.name || '').toLowerCase().includes(botName.toLowerCase())) : null
                    if (!bot) {
                        const names = (cat.bots || []).slice(0, 10).map(b => b.name).filter(Boolean).join(', ')
                        await reply(`❓ I can't deploy that yet — BeraHost bot deployments start from a bot in the catalogue${names ? ` (${names})` : ''} plus a WhatsApp session id. Try: *deploy <bot name> on berahost with session <session id>*`)
                        return
                    }
                    if (!sessionId) { await reply(`❓ Found catalogue bot *${bot.name}* — now I need its WhatsApp session id to deploy it.`); return }
                    await react('🚀')
                    await reply(`🚀 Deploying *${bot.name}* on BeraHost...`)
                    const r = await bh.deployBot(bot.id, sessionId, {})
                    await react(r.success ? '✅' : '❌')
                    await reply(r.success
                        ? `✅ Deployment started for *${bot.name}*\n🆔 ID: ${r.id}\n📊 Status: ${r.status || 'queued'}`
                        : `❌ Deploy failed: ${r.error}`)
                    return
                }

                // ── BeraHost: list deployments ────────────────────────────────
                if (intent === 'berahost_list') {
                    if (!isOwner) { await reply('❌ BeraHost actions are owner-only.'); return }
                    const bh = require('../Library/actions/berahost')
                    await react('🌐')
                    const [bots, webs] = await Promise.all([bh.listDeployments(), bh.listWebDeployments()])
                    if (!bots.success && !webs.success) { await reply(`❌ Could not list deployments: ${bots.error || webs.error}`); return }
                    const botLines = (bots.deployments || []).map((d, i) => `┃ ${i+1}. 🤖 *${d.bot?.name || 'Bot ' + (d.botId ?? '?')}* [${d.id}] — ${bh.statusEmoji(d.status)}`)
                    const webLines = (webs.deployments || []).map((d, i) => `┃ ${i+1}. 🌍 *${d.customName || d.repoUrl || 'Web app'}* [${d.id}] — ${bh.statusEmoji(d.status)}${(d.url || d.liveUrl) ? ' — ' + (d.url || d.liveUrl) : ''}`)
                    const lines = [...botLines, ...webLines]
                    await reply(`╭══〘 *🌐 BERAHOST DEPLOYMENTS* 〙═⊷\n┃ Bots: ${botLines.length} · Web: ${webLines.length}\n┃\n${lines.length ? lines.join('\n') : '┃ Nothing deployed yet'}\n╰══════════════════⊷`)
                    return
                }

                // ── BeraHost: power action ────────────────────────────────────
                if (intent === 'berahost_power') {
                    if (!isOwner) { await reply('❌ BeraHost actions are owner-only.'); return }
                    const bh = require('../Library/actions/berahost')
                    const actMatch  = text.match(/\b(start|stop|restart|kill)\b/i)
                    const nameMatch = text.match(/\b(?:start|stop|restart|kill)\b\s+([\w-]+)/i)
                    const action = actMatch  ? actMatch[1].toLowerCase()  : 'restart'
                    const name   = nameMatch ? nameMatch[1] : null
                    if (!name) { await reply('❓ Which deployment? e.g. *restart my-bot on berahost*'); return }
                    await react('⚙️')
                    const list = await bh.listDeployments()
                    if (!list.success) { await reply(`❌ Could not list deployments: ${list.error}`); return }
                    const found = (list.deployments || []).find(d =>
                        String(d.id) === name ||
                        String(d.bot?.name || '').toLowerCase() === name.toLowerCase() ||
                        String(d.bot?.name || '').toLowerCase().includes(name.toLowerCase()))
                    if (!found) { await reply(`❌ No BeraHost deployment matches "${name}".`); return }
                    let r
                    if (action === 'start') r = await bh.startDeployment(found.id)
                    else if (action === 'restart') { const s = await bh.stopDeployment(found.id); r = s.success ? await bh.startDeployment(found.id) : s }
                    else r = await bh.stopDeployment(found.id) // stop / kill
                    await reply(`${r.success ? '✅' : '❌'} *${action.toUpperCase()}* → ${found.bot?.name || 'deployment ' + found.id}\n${r.output || r.error || ''}`)
                    return
                }

                // ── BeraHost: resources ───────────────────────────────────────
                if (intent === 'berahost_resources') {
                    if (!isOwner) { await reply('❌ BeraHost actions are owner-only.'); return }
                    const bh = require('../Library/actions/berahost')
                    await react('📊')
                    const list = await bh.listDeployments()
                    if (!list.success) { await reply(`❌ Could not list deployments: ${list.error}`); return }
                    if (!list.deployments.length) { await reply('📭 No BeraHost deployments to report on.'); return }
                    const rows = await Promise.all(list.deployments.slice(0,5).map(async d => {
                        const label = d.bot?.name || 'Bot ' + (d.botId ?? d.id)
                        const res = await bh.getDeploymentMetrics(d.id)
                        return res.success
                            ? `┃ *${label}*: ${res.status} | CPU:${res.cpu} RAM:${res.ram} Up:${res.uptime}`
                            : `┃ *${label}*: metrics unavailable`
                    }))
                    await reply(`╭══〘 *📊 DEPLOYMENT RESOURCES* 〙═⊷\n${rows.join('\n')}\n╰══════════════════⊷`)
                    return
                }

                // ── GitHub token ─────────────────────────────────────────────
                if (intent === 'github_token') {
                    await react('🔑')
                    const r = await agent.githubTokenRegen(global.db?.data?.github?.token)
                    await reply(r.success
                        ? `╭══〘 *🔑 GITHUB TOKEN* 〙═⊷\n┃ Account: *${r.username}*\n┃ Status: ✅ Active\n┃\n┃ ${r.message.replace(/\n/g,'\n┃ ')}\n╰══════════════════⊷`
                        : `❌ GitHub token error: ${r.error}`)
                    return
                }

                // ── Git status ───────────────────────────────────────────────
                if (intent === 'git_status') {
                    const folder = (text.match(/\b(?:in|for|on)\s+([\w/.~-]+)\b/)||[])[1] || '.'
                    await react('📁')
                    const r = await agent.gitStatus(folder)
                    await reply(`╭══〘 *📁 GIT STATUS* 〙═⊷\n${fmt(r.output)}\n╰══════════════════⊷`)
                    return
                }

                // ══ RENAME GROUP ═══════════════════════════════════════════════
                if (intent === 'set_group_name') {
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    let newGName = text.replace(/\b(rename|change|set|update)\b.{0,20}\b(group|gc|chat)\b.{0,10}\b(name\b)?/gi, '').replace(/\bto\b/i, '').trim()
                    newGName = newGName.replace(/^["':\s]+|["'\s]+$/g, '').trim()
                    if (!newGName || newGName.length < 2) { await reply('❓ What should the group be named?\nExample: *agent rename this group to Tech Masters*'); return }
                    try {
                        await react('✏️')
                        await conn.groupUpdateSubject(chat, newGName)
                        await react('✅')
                        await reply('✅ Group renamed to *' + newGName + '*')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message + ' (Need admin rights)') }
                    return
                }

                // ══ SET GROUP DESCRIPTION ══════════════════════════════════════
                if (intent === 'set_group_desc') {
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    let descText = text.replace(/\b(set|change|update)\b.{0,20}\b(group\s+)?(description|desc|about|bio|info)\b/gi, '').replace(/\bto\b/i, '').trim()
                    descText = descText.replace(/^["':\s]+|["'\s]+$/g, '').trim()
                    if (!descText || descText.length < 2) { await reply('❓ What should the description say?\nExample: *agent set group description to: Welcome to our coding group!*'); return }
                    try {
                        await react('📝')
                        await conn.groupUpdateDescription(chat, descText)
                        await react('✅')
                        await reply('✅ Group description updated!')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ SET GROUP PHOTO ════════════════════════════════════════════
                if (intent === 'set_group_photo') {
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    const imgSrc = m.quoted || (m.message?.imageMessage ? m : null)
                    if (!imgSrc) { await reply('❓ Quote an image and say:\n*agent set this as group photo*'); return }
                    try {
                        await react('🖼️')
                        const buf = await conn.downloadMediaMessage(imgSrc)
                        await conn.updateProfilePicture(chat, buf)
                        await react('✅')
                        await reply('✅ Group photo updated!')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ PROMOTE ALL MEMBERS TO ADMIN ═══════════════════════════════
                if (intent === 'promote_all') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    try {
                        await react('👑')
                        const meta    = await conn.groupMetadata(chat)
                        const members = meta.participants.filter(p => !p.admin).map(p => p.id)
                        if (!members.length) { await reply('ℹ️ All members are already admins.'); return }
                        // Promote in batches of 10
                        for (let i = 0; i < members.length; i += 10) {
                            await conn.groupParticipantsUpdate(chat, members.slice(i, i+10), 'promote')
                            await new Promise(r => setTimeout(r, 500))
                        }
                        await react('✅')
                        await reply('✅ Promoted *' + members.length + '* member(s) to admin!')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ KICK ALL NON-ADMIN MEMBERS ═════════════════════════════════
                if (intent === 'kick_non_admins') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    try {
                        await react('🧹')
                        const meta    = await conn.groupMetadata(chat)
                        const botJid  = conn.user.id
                        const ownerJid = config.owner + '@s.whatsapp.net'
                        const toKick  = meta.participants.filter(p => !p.admin && p.id !== botJid && p.id !== ownerJid).map(p => p.id)
                        if (!toKick.length) { await reply('ℹ️ No non-admin members to remove.'); return }
                        await reply('⚠️ Removing *' + toKick.length + '* non-admin member(s)...')
                        for (let i = 0; i < toKick.length; i += 10) {
                            await conn.groupParticipantsUpdate(chat, toKick.slice(i, i+10), 'remove')
                            await new Promise(r => setTimeout(r, 600))
                        }
                        await react('✅')
                        await reply('✅ Done! Removed *' + toKick.length + '* member(s). Only admins remain.')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ GET ALL MEMBER NUMBERS ════════════════════════════════════
                if (intent === 'get_all_numbers') {
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    try {
                        await react('📋')
                        const meta    = await conn.groupMetadata(chat)
                        const numbers = meta.participants.map(p => '+' + p.id.split('@')[0]).join('\n')
                        await reply('📋 *Group Members (' + meta.participants.length + ')*\n\n' + numbers)
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ CHECK IF NUMBER IS ON WHATSAPP ════════════════════════════
                if (intent === 'check_wa') {
                    const numMchk = text.match(/\b(\d{7,15})\b/)
                    if (!numMchk) { await reply('❓ Include a phone number.\nExample: *agent check if 254712345678 is on WhatsApp*'); return }
                    try {
                        await react('🔍')
                        // Baileys onWhatsApp accepts phone number + @s.whatsapp.net
                        const results = await conn.onWhatsApp(numMchk[1] + '@s.whatsapp.net')
                        const found   = Array.isArray(results) ? results[0] : results
                        if (found && found.exists) {
                            await react('✅')
                            await reply('✅ *+' + numMchk[1] + '* is on WhatsApp!\n📱 JID: ' + (found.jid || numMchk[1] + '@s.whatsapp.net'))
                        } else {
                            await react('❌')
                            await reply('❌ *+' + numMchk[1] + '* is NOT on WhatsApp or number is invalid.')
                        }
                    } catch(e) { await react('❌'); await reply('❌ Check failed: ' + e.message) }
                    return
                }

                // ══ SET BOT PROFILE PICTURE ═══════════════════════════════════
                if (intent === 'set_bot_ppic') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const imgSrc2 = m.quoted || (m.message?.imageMessage ? m : null)
                    if (!imgSrc2) { await reply('❓ Quote an image and say:\n*agent set this as your profile pic*'); return }
                    try {
                        await react('🖼️')
                        const buf2 = await conn.downloadMediaMessage(imgSrc2)
                        await conn.updateProfilePicture(conn.user.id, buf2)
                        await react('✅')
                        await reply('✅ My profile picture has been updated!')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ SAVE NOTE ══════════════════════════════════════════════════
                if (intent === 'save_note') {
                    let noteText = text.replace(/\b(save|store|remember|note\s+down|write\s+down)\b.{0,15}\b(note|this|reminder)?\b\s*:?\s*/i, '').trim()
                    noteText = noteText || (m.quoted ? (m.quoted.text || '') : '')
                    if (!noteText || noteText.length < 2) { await reply('❓ What should I save?\nExample: *agent save note: Meeting tomorrow 3pm*'); return }
                    if (!global.db.data.notes) global.db.data.notes = {}
                    if (!global.db.data.notes[sender]) global.db.data.notes[sender] = []
                    const noteId = Date.now()
                    global.db.data.notes[sender].push({ id: noteId, text: noteText, time: new Date().toLocaleString() })
                    await global.db.write()
                    await react('📝')
                    await reply('📝 *Note saved!*\n\n_' + noteText + '_\n\nSay *agent show my notes* to view all.')
                    return
                }

                // ══ GET NOTES ═════════════════════════════════════════════════
                if (intent === 'get_notes') {
                    const myNotes = (global.db?.data?.notes?.[sender] || [])
                    if (!myNotes.length) { await reply('📝 You have no saved notes.\nSay *agent save note: your text here* to save one.'); return }
                    const lines = myNotes.map((n, i) => `${i+1}. ${n.text}\n   _${n.time}_`).join('\n\n')
                    await reply('📝 *Your Notes (' + myNotes.length + ')*\n\n' + lines)
                    return
                }

                // ══ CLEAR NOTES ═══════════════════════════════════════════════
                if (intent === 'clear_notes') {
                    const prev = (global.db?.data?.notes?.[sender] || []).length
                    if (!prev) { await reply('📝 No notes to clear.'); return }
                    if (!global.db.data.notes) global.db.data.notes = {}
                    global.db.data.notes[sender] = []
                    await global.db.write()
                    await react('🗑️')
                    await reply('✅ Cleared *' + prev + '* note(s).')
                    return
                }

                // ══ SOFT-MUTE A MEMBER ════════════════════════════════════════
                if (intent === 'mute_member') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    const muteTargetJids = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const muteTarget = muteTargetJids[0] || (m.quoted && m.quoted.sender)
                    if (!muteTarget) { await reply('❓ Mention the user to mute.\nExample: *agent mute @user*'); return }
                    if (!global.db.data.mutedMembers) global.db.data.mutedMembers = {}
                    if (!global.db.data.mutedMembers[chat]) global.db.data.mutedMembers[chat] = []
                    if (!global.db.data.mutedMembers[chat].includes(muteTarget)) {
                        global.db.data.mutedMembers[chat].push(muteTarget)
                        await global.db.write()
                    }
                    await react('🔇')
                    await conn.sendMessage(chat, {
                        text: '🔇 *@' + muteTarget.split('@')[0] + '* has been muted. Their messages will be auto-deleted.',
                        mentions: [muteTarget]
                    }, { quoted: m })
                    return
                }

                // ══ UNMUTE A MEMBER ═══════════════════════════════════════════
                if (intent === 'unmute_member') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    const unmuteTargetJids = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const unmuteTarget = unmuteTargetJids[0] || (m.quoted && m.quoted.sender)
                    if (!unmuteTarget) { await reply('❓ Mention the user to unmute.'); return }
                    if (global.db.data.mutedMembers?.[chat]) {
                        global.db.data.mutedMembers[chat] = global.db.data.mutedMembers[chat].filter(j => j !== unmuteTarget)
                        await global.db.write()
                    }
                    await react('🔊')
                    await conn.sendMessage(chat, {
                        text: '🔊 *@' + unmuteTarget.split('@')[0] + '* has been unmuted.',
                        mentions: [unmuteTarget]
                    }, { quoted: m })
                    return
                }

                // ══ REVEAL BOT NUMBER ══════════════════════════════════════════
                if (intent === 'reveal_bot_number') {
                    const botNum = (conn.user?.id || '').split(':')[0].split('@')[0]
                    await reply(
                        '╭══〘 *🤖 BOT INFO* 〙═⊷\n' +
                        '┃ 📱 Number: *+' + botNum + '*\n' +
                        '┃ 🔗 wa.me/' + botNum + '\n' +
                        '┃ 🆔 JID: ' + conn.user?.id + '\n' +
                        '┃ 📛 Name: ' + (conn.user?.name || 'Bera AI') + '\n' +
                        '╰══════════════════⊷'
                    )
                    return
                }

                // ══ LOCK GROUP INFO (admin-only edit) ═════════════════════════
                if (intent === 'lock_group_info') {
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    try {
                        await react('🔒')
                        // 'locked' = only admins can edit group info (name, icon, desc)
                        // Do NOT call 'not_announcement' here — that changes who can send messages
                        await conn.groupSettingUpdate(chat, 'locked')
                        await react('✅')
                        await reply('🔒 Group info is now *locked* — only admins can edit the name, photo and description.')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ GENERATE OTP / RANDOM CODE ════════════════════════════════
                if (intent === 'generate_otp') {
                    const lenM  = text.match(/\b(\d+)[- ]?digit\b/i)
                    const len   = lenM ? Math.min(parseInt(lenM[1]), 12) : 6
                    const isPin = /\bpin\b/i.test(text)
                    const otp   = isPin
                        ? String(Math.floor(Math.random() * Math.pow(10, len))).padStart(len, '0')
                        : Array.from({length: len}, () => Math.floor(Math.random() * 10)).join('')
                    const typeStr = /passphrase/i.test(text)
                        ? ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']
                            .sort(() => Math.random() - 0.5).slice(0, 3).join('-')
                        : otp
                    await react('🔑')
                    await reply(
                        '╭══〘 *🔑 ' + (isPin ? 'PIN' : 'OTP') + ' GENERATED* 〙═⊷\n' +
                        '┃\n' +
                        '┃  🔢 Code: *' + typeStr + '*\n' +
                        '┃  📏 Length: ' + len + ' digit' + (len > 1 ? 's' : '') + '\n' +
                        '┃\n' +
                        '┃  ⚠️ _One-time use only_\n' +
                        '╰══════════════════⊷'
                    )
                    return
                }

                // ══ WHOIS LOOKUP ═══════════════════════════════════════════════
                if (intent === 'whois_lookup') {
                    const domainM = text.match(/([\w-]+\.[a-zA-Z]{2,})/i)
                    if (!domainM) { await reply('❓ Include a domain.\nExample: *agent whois google.com*'); return }
                    try {
                        await react('🔍')
                        const { exec } = require('child_process')
                        const out = await new Promise((res, rej) => exec('whois ' + domainM[1] + ' 2>&1', { timeout: 10000 }, (e, o) => e && !o ? rej(e) : res(o || '')))
                        const lines = out.split('\n').filter(l => /registrar|expir|creat|status|name\s*server/i.test(l)).slice(0, 12).join('\n')
                        await reply('╭══〘 *🔍 WHOIS: ' + domainM[1] + '* 〙═⊷\n' + fmt(lines || 'No WHOIS data found') + '\n╰══════════════════⊷')
                    } catch(e) { await react('❌'); await reply('❌ WHOIS failed: ' + e.message) }
                    return
                }

                // ══ PING HOST ══════════════════════════════════════════════════
                if (intent === 'ping_host') {
                    const hostM = text.match(/([\w.-]+\.[a-zA-Z]{2,}|\d{1,3}(?:\.\d{1,3}){3})/i)
                    if (!hostM) { await reply('❓ Include a host.\nExample: *agent ping google.com*'); return }
                    try {
                        await react('🏓')
                        const { exec } = require('child_process')
                        const out = await new Promise((res, rej) => exec('ping -c 4 ' + hostM[1] + ' 2>&1', { timeout: 15000 }, (e, o) => res(o || e?.message || 'No response')))
                        const summary = out.split('\n').filter(l => /rtt|ping|ms|loss|transmitted/i.test(l)).join('\n') || out.split('\n').slice(-5).join('\n')
                        await reply('╭══〘 *🏓 PING: ' + hostM[1] + '* 〙═⊷\n' + fmt(summary || out.slice(0, 300)) + '\n╰══════════════════⊷')
                    } catch(e) { await react('❌'); await reply('❌ Ping failed: ' + e.message) }
                    return
                }

                // ══ TRANSFER GROUP OWNERSHIP ═══════════════════════════════════
                if (intent === 'transfer_owner') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    const toJids = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
                    const toNum  = text.match(/\b(\d{7,15})\b/)
                    const newOwner = toJids[0] || (toNum ? toNum[1] + '@s.whatsapp.net' : null) || (m.quoted && m.quoted.sender)
                    if (!newOwner) { await reply('❓ Mention the user to make owner.\nExample: *agent make @user the group owner*'); return }
                    try {
                        await react('👑')
                        await conn.groupParticipantsUpdate(chat, [newOwner], 'promote')
                        await conn.groupParticipantsUpdate(chat, [newOwner], 'super_admin').catch(() => {})
                        await react('✅')
                        await reply('👑 *@' + newOwner.split('@')[0] + '* has been made group owner!', { mentions: [newOwner] })
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ PM ALL GROUP MEMBERS ═══════════════════════════════════════
                if (intent === 'pm_all_members') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    let pmMsg = text.replace(/\b(pm|message|text|send)\b.{0,20}\b(all\s+)?(members?|participants?|everyone)\b/gi, '').replace(/^[:\-\s]+/, '').trim()
                    pmMsg = pmMsg || (m.quoted ? (m.quoted.text || '') : '')
                    if (!pmMsg || pmMsg.length < 2) { await reply('❓ What message should I send?\nExample: *agent pm all members: Group meeting at 5pm tonight!*'); return }
                    try {
                        await react('📨')
                        const meta    = await conn.groupMetadata(chat)
                        const botJid  = conn.user.id
                        const members = meta.participants.filter(p => p.id !== botJid)
                        await reply('📨 Sending to *' + members.length + '* members...')
                        let success = 0
                        for (const p of members) {
                            await conn.sendMessage(p.id, { text: pmMsg }).catch(() => {})
                            success++
                            await new Promise(r => setTimeout(r, 800))
                        }
                        await react('✅')
                        await reply('✅ Message delivered to *' + success + '* member(s)!')
                    } catch(e) { await react('❌'); await reply('❌ Failed: ' + e.message) }
                    return
                }

                // ══ GROUP PROTECTION STATUS ════════════════════════════════════
                if (intent === 'group_protection') {
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    const gSettings = global.db?.data?.settings?.[chat] || {}
                    const checkOn   = (key) => gSettings[key] ? '🟢 ON' : '🔴 OFF'
                    await reply(
                        '╭══〘 *🛡️ GROUP PROTECTION* 〙═⊷\n' +
                        '┃\n' +
                        '┃ 🔗 Anti-Link:     ' + checkOn('antilink') + '\n' +
                        '┃ 🚫 Anti-Spam:     ' + checkOn('antispam') + '\n' +
                        '┃ 🗑️ Anti-Delete:   ' + checkOn('antidelete') + '\n' +
                        '┃ 🤖 Anti-Bot:      ' + checkOn('antibot') + '\n' +
                        '┃ 🔞 Anti-Nsfw:     ' + checkOn('antinsfw') + '\n' +
                        '┃ 👋 Welcome Msg:   ' + checkOn('welcome') + '\n' +
                        '┃ 👋 Goodbye Msg:   ' + checkOn('bye') + '\n' +
                        '┃ 📝 Bad Words:     ' + checkOn('antibadwords') + '\n' +
                        '┃\n' +
                        '┃ Say *agent enable anti-link* to toggle any.\n' +
                        '╰══════════════════⊷'
                    )
                    return
                }

                // ══ TOGGLE BAD WORD FILTER ════════════════════════════════════
                if (intent === 'toggle_badwords') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    if (!global.db.data.settings) global.db.data.settings = {}
                    if (!global.db.data.settings[chat]) global.db.data.settings[chat] = {}
                    const isEnable = /enable|turn\s+on|on\b/i.test(text)
                    global.db.data.settings[chat].antibadwords = isEnable
                    await global.db.write()
                    await react(isEnable ? '✅' : '❌')
                    await reply((isEnable ? '✅ Bad word filter *ENABLED*' : '❌ Bad word filter *DISABLED*') + '\nMessages containing profanity will be auto-deleted.')
                    return
                }

                // ══ TOGGLE ANTI-SPAM ═══════════════════════════════════════════
                if (intent === 'toggle_antispam') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    if (!m.isGroup) { await reply('❌ Must be used in a group.'); return }
                    if (!global.db.data.settings) global.db.data.settings = {}
                    if (!global.db.data.settings[chat]) global.db.data.settings[chat] = {}
                    const isEnable2 = /enable|turn\s+on|on\b/i.test(text)
                    global.db.data.settings[chat].antispam = isEnable2
                    await global.db.write()
                    await react(isEnable2 ? '✅' : '❌')
                    await reply((isEnable2 ? '✅ Anti-spam *ENABLED*' : '❌ Anti-spam *DISABLED*'))
                    return
                }

                // ══ COUNTDOWN ═════════════════════════════════════════════════
                if (intent === 'countdown') {
                    const numCd  = text.match(/(\d+)\s*(sec(?:ond)?s?|min(?:ute)?s?|hour?s?)/i)
                    if (!numCd) { await reply('❓ Format: *agent countdown 3 minutes*'); return }
                    const amount = parseInt(numCd[1])
                    const unit   = numCd[2].toLowerCase()
                    const ms     = unit.startsWith('h') ? amount*3600000 : unit.startsWith('m') ? amount*60000 : amount*1000
                    if (ms > 3600000) { await reply('❌ Countdown limit is 1 hour max.'); return }
                    await react('⏳')
                    await reply('⏳ *Countdown started:* ' + amount + ' ' + unit + '\nI\'ll ping here when it\'s done!')
                    setTimeout(async () => {
                        try {
                            await conn.sendMessage(chat, { text: '🔔 *TIME\'S UP!*\nYour ' + amount + ' ' + unit + ' countdown has ended! ⏰' }, { quoted: m })
                        } catch(e) {}
                    }, ms)
                    return
                }

                // ══════════════════════════════════════════════════════════════════
                // ██████████   ADVANCED AGENT COMMANDS v3.0   ████████████████████
                // ══════════════════════════════════════════════════════════════════
                const adv = require('../Library/actions/advanced')

                // ══ CALL USER ═════════════════════════════════════════════════════
                if (intent === 'call_user' || intent === 'video_call') {
                    if (!isOwner) { await reply('❌ Only the owner can initiate calls.'); return }
                    const isVideo = intent === 'video_call' || /video/i.test(text)
                    const mentions = m.mentionedJid || []
                    const rawNum = text.match(/\+?(\d{7,15})/)
                    const target = mentions[0] || (rawNum ? rawNum[1] + '@s.whatsapp.net' : null)
                    if (!target) { await reply('❓ Tag the person to call.\nExample: *agent call @user*'); return }
                    try {
                        await react(isVideo ? '📹' : '📞')
                        if (typeof conn.call === 'function') await conn.call([target], isVideo)
                        else await conn.sendMessage(target, { text: '📞 *Incoming call from ' + (config.botName || 'Bera AI') + '* — pick up!' })
                        await reply((isVideo ? '📹 Video' : '📞 Audio') + ' call initiated to @' + target.split('@')[0] + '!')
                    } catch(e) { await react('❌'); await reply('❌ Call failed: ' + e.message) }
                    return
                }

                // ══ LEAVE GROUP ═══════════════════════════════════════════════════
                if (intent === 'leave_group') {
                    if (!isOwner) { await reply('❌ Only the owner can make me leave.'); return }
                    if (!m.isGroup) { await reply('❓ Use this inside a group.'); return }
                    try {
                        await react('👋')
                        await reply('👋 Goodbye everyone! Bera AI is leaving this group now...')
                        setTimeout(async () => { try { await conn.groupLeave(chat) } catch(_) {} }, 1500)
                    } catch(e) { await react('❌'); await reply('❌ Failed to leave: ' + e.message) }
                    return
                }

                // ══ LEAVE ALL GROUPS ══════════════════════════════════════════════
                if (intent === 'leave_all_groups') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    try {
                        await react('🚪')
                        const allChats = Object.keys(conn.chats || {}).filter(j => j.endsWith('@g.us'))
                        if (!allChats.length) { await reply('❓ Not currently in any groups.'); return }
                        await reply('⏳ Leaving ' + allChats.length + ' groups...')
                        let left = 0
                        for (const g of allChats) {
                            try { await conn.groupLeave(g); left++ } catch(_) {}
                            await new Promise(r => setTimeout(r, 800))
                        }
                        await reply('✅ Left *' + left + '* groups!')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ CREATE GROUP ══════════════════════════════════════════════════
                if (intent === 'create_group') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const nameM = text.match(/(?:group|gc)\s+(?:named?|called|titled?)?\s*["'`]?([^@"'`\n]{2,40})["'`]?/i)
                        || text.match(/(?:create|make|start|form)\s+(?:a\s+)?(?:new\s+)?group\s+(.+)/i)
                    const gName = (nameM ? nameM[1].replace(/^(named?|called?)\s+/i,'').trim() : null) || 'Bera Group'
                    const mentions = m.mentionedJid || []
                    try {
                        await react('👥')
                        const participants = [sender, ...mentions].filter(Boolean)
                        await conn.groupCreate(gName, participants)
                        await reply('✅ Group *' + gName + '* created with ' + participants.length + ' member(s)!')
                    } catch(e) { await react('❌'); await reply('❌ Failed to create group: ' + e.message) }
                    return
                }

                // ══ LIST GROUPS ═══════════════════════════════════════════════════
                if (intent === 'list_groups') {
                    try {
                        await react('📋')
                        const groups = Object.entries(conn.chats || {}).filter(([j]) => j.endsWith('@g.us'))
                        if (!groups.length) { await reply('❓ Not in any groups currently.'); return }
                        const lines = groups.slice(0, 30).map(([, g], i) => (i+1) + '. ' + (g.name || g.subject || 'Unnamed group'))
                        await reply(
                            '╭══〘 *📋 MY GROUPS* 〙═⊷\n' +
                            lines.map(l => '┃❍ ' + l).join('\n') + '\n' +
                            '┃\n┃ Total: *' + groups.length + '* groups\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ REVOKE GROUP LINK ══════════════════════════════════════════════
                if (intent === 'revoke_link') {
                    if (!isAdmin) { await reply('❌ I need admin rights to revoke the link.'); return }
                    if (!m.isGroup) { await reply('❓ Use this command in a group.'); return }
                    try {
                        await react('🔄')
                        await conn.groupRevokeInvite(chat)
                        const newCode = await conn.groupInviteCode(chat)
                        await reply(
                            '╭══〘 *🔄 LINK REVOKED* 〙═⊷\n' +
                            '┃ ✅ Old link revoked!\n' +
                            '┃ 🔗 New link:\n' +
                            '┃ https://chat.whatsapp.com/' + newCode + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Revoke failed: ' + e.message) }
                    return
                }

                // ══ TEXT TO SPEECH ════════════════════════════════════════════════
                if (intent === 'tts_msg') {
                    const ttsText = text.replace(/^(tts|text\s+to\s+speech|speak|say|read\s+aloud|send\s+(a\s+)?voice\s+(note|message))\s*/i, '').trim()
                    if (!ttsText) { await reply('❓ What should I say?\nExample: *bera say Hello everyone!*'); return }
                    try {
                        await react('🔊')
                        const r = await adv.tts(ttsText)
                        if (!r.success) { await react('❌'); await reply('❌ TTS failed: ' + r.error); return }
                        await conn.sendMessage(chat, {
                            audio:    r.buf,
                            mimetype: 'audio/mpeg',
                            ptt:      false,
                            fileName: 'bera-tts.mp3',
                        }, { quoted: m })
                        await react('✅')
                    } catch(e) { await react('❌'); await reply('❌ TTS error: ' + e.message) }
                    return
                }

                // ══ AUTO REPLY SET ════════════════════════════════════════════════
                if (intent === 'auto_reply_set') {
                    const msgM = text.match(/(?:auto.?reply|automatic\s+reply|away\s+message)\s+(?:to\s+|as\s+|:\s*)?(.+)/i)
                    const msg = msgM ? msgM[1].trim().replace(/^["'`]|["'`]$/g, '') : null
                    if (!msg) { await reply('❓ Format: *agent set auto reply "I am busy, will reply later"*'); return }
                    if (!global.db.data.settings) global.db.data.settings = {}
                    global.db.data.settings.autoReply = msg
                    global.db.data.settings.autoReplyEnabled = true
                    await global.db.write()
                    await react('✅')
                    await reply('✅ *Auto reply enabled!*\n📨 Message: _' + msg + '_\n\n_Every DM will get this auto-reply._')
                    return
                }

                // ══ AUTO REPLY OFF ════════════════════════════════════════════════
                if (intent === 'auto_reply_off') {
                    if (!global.db.data.settings) global.db.data.settings = {}
                    global.db.data.settings.autoReplyEnabled = false
                    await global.db.write()
                    await react('❌')
                    await reply('❌ Auto reply *disabled*.')
                    return
                }

                // ══ SUMMARIZE CHAT ════════════════════════════════════════════════
                if (intent === 'summarize_chat') {
                    if (!m.isGroup) { await reply('❓ This only works in a group chat.'); return }
                    try {
                        await react('📝')
                        await reply('⏳ Analyzing recent group messages...')
                        const { generateAdvancedReply } = require('../Library/actions/beraai')
                        const prompt = 'Summarize the recent conversation in this WhatsApp group. Give a concise bullet-point list of the main topics that were discussed. Be brief and factual.'
                        const r = await generateAdvancedReply(prompt, chat, conn, m, { agentMode: false, MAX_LOOPS: 1 })
                        await reply(
                            '╭══〘 *📝 CHAT SUMMARY* 〙═⊷\n' +
                            (r?.reply || 'Unable to summarize — not enough message history.').split('\n').slice(0,20).map(l => '┃ ' + l).join('\n') + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Summary failed: ' + e.message) }
                    return
                }

                // ══ WEATHER ══════════════════════════════════════════════════════
                if (intent === 'weather_check') {
                    const cityM = text.match(/(?:weather|temperature|forecast|climate|hot|cold|warm|cool)\s+(?:in|at|for|of|today\s+in)?\s+([\w\s]+?)(?:\?|$|\.|,)/i)
                        || text.match(/(?:in|at|for)\s+([\w\s]+?)(?:\?|$|\.|,)/i)
                    const city = (cityM ? cityM[1].trim() : text.replace(/weather|temperature|forecast|in|at|for|of|today|now|current|report/gi, '').trim()) || 'Nairobi'
                    if (!city || city.length < 2) { await reply('❓ Which city?\nExample: *agent weather Nairobi*'); return }
                    try {
                        await react('🌤️')
                        const r = await adv.weather(city)
                        if (!r.success) { await reply('❌ ' + r.error); return }
                        await reply(
                            '╭══〘 *' + r.emoji + ' WEATHER — ' + r.name.toUpperCase() + '* 〙═⊷\n' +
                            '┃ 📍 ' + r.name + ', ' + r.country + '\n' +
                            '┃ 🌡️ Temp: *' + r.temp_c + '°C* (' + r.temp_f + '°F)\n' +
                            '┃ 🤔 Feels like: *' + r.feels + '°C*\n' +
                            '┃ ' + r.emoji + ' Condition: *' + r.desc + '*\n' +
                            '┃ 💧 Humidity: *' + r.humidity + '%*\n' +
                            '┃ 💨 Wind: *' + r.wind + ' km/h*\n' +
                            '┃ ☁️ Cloud cover: *' + r.cloud + '%*\n' +
                            '┃ 🌅 Sunrise: *' + (r.sunrise || 'N/A') + '*   🌇 Sunset: *' + (r.sunset || 'N/A') + '*\n' +
                            '┃ 🔆 UV Index: *' + r.uv + '*   👁️ Visibility: *' + r.visibility + 'km*\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Weather failed: ' + e.message) }
                    return
                }

                // ══ CRYPTO PRICE ══════════════════════════════════════════════════
                if (intent === 'crypto_check') {
                    const coinM = text.match(/\b(btc|eth|bnb|sol|xrp|ada|doge|dot|matic|ltc|link|avax|atom|trx|xlm|shib|uni|aave|near|ftm|usdt|usdc|bitcoin|ethereum|solana|dogecoin)\b/i)
                    const coin = coinM ? coinM[1] : text.replace(/price|value|worth|how|much|is|of|check|crypto|coin/gi, '').trim().split(/\s+/)[0]
                    if (!coin || coin.length < 2) { await reply('❓ Which coin?\nExample: *agent crypto btc*\nCoins: btc, eth, bnb, sol, xrp, ada, doge, shib, matic...'); return }
                    try {
                        await react('💰')
                        const r = await adv.crypto_price(coin)
                        if (!r.success) { await reply('❌ ' + r.error); return }
                        const fn = n => n ? (n >= 1e9 ? (n/1e9).toFixed(2)+'B' : n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(2)+'K' : n.toFixed(4)) : 'N/A'
                        await reply(
                            '╭══〘 *💰 ' + r.name + ' (' + r.symbol + ')* 〙═⊷\n' +
                            '┃ 💵 Price: *$' + (r.price_usd?.toLocaleString() || 'N/A') + '*\n' +
                            '┃ ' + r.trend + ' 24h Change: *' + r.price_change_24h + '%*\n' +
                            '┃ 📈 24h High: *$' + fn(r.high_24h) + '*   📉 Low: *$' + fn(r.low_24h) + '*\n' +
                            '┃ 💹 Market Cap: *$' + fn(r.market_cap) + '*\n' +
                            '┃ 🔄 24h Volume: *$' + fn(r.volume_24h) + '*\n' +
                            '┃ 🏆 Rank: *#' + (r.rank || 'N/A') + '*\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Crypto check failed: ' + e.message) }
                    return
                }

                // ══ CURRENCY CONVERT ══════════════════════════════════════════════
                if (intent === 'currency_convert') {
                    const cM = text.match(/(\d+(?:\.\d+)?)\s*([A-Za-z]{3})\s+(?:to|in|into)\s+([A-Za-z]{3})/i)
                        || text.match(/(?:convert|exchange)\s+(\d+(?:\.\d+)?)\s*([A-Za-z]{3})\s+(?:to|into)\s+([A-Za-z]{3})/i)
                    if (!cM) { await reply('❓ Format: *agent convert 100 USD to KES*\nOr: *agent 500 KES to USD*'); return }
                    try {
                        await react('💱')
                        const r = await adv.currency(cM[1] || '1', cM[2], cM[3])
                        if (!r.success) { await reply('❌ ' + r.error); return }
                        await reply(
                            '╭══〘 *💱 CURRENCY CONVERSION* 〙═⊷\n' +
                            '┃ 💰 *' + r.amount + ' ' + r.from + '* = *' + r.result + ' ' + r.to + '*\n' +
                            '┃ 📊 Rate: 1 ' + r.from + ' = ' + r.rate + ' ' + r.to + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Conversion failed: ' + e.message) }
                    return
                }

                // ══ NEWS SEARCH ═══════════════════════════════════════════════════
                if (intent === 'news_search') {
                    const topicM = text.match(/(?:news|latest|breaking|top)\s+(?:news\s+)?(?:about|on|for|regarding)?\s*(.+)/i)
                        || text.match(/what'?s\s+happening\s+(?:with|in)?\s*(.+)/i)
                    const topic = (topicM ? topicM[1].trim() : 'world news') || 'world news'
                    try {
                        await react('📰')
                        const r = await adv.news(topic)
                        if (!r.success) { await reply('❌ Could not fetch news: ' + r.error); return }
                        const lines = r.articles.map((a, i) => (i+1) + '. *' + a.title.slice(0, 70) + '*\n   📰 ' + a.source + (a.pubDate ? '  |  ' + a.pubDate : '')).join('\n\n')
                        await reply('╭══〘 *📰 NEWS: ' + topic.toUpperCase().slice(0, 25) + '* 〙═⊷\n\n' + lines + '\n\n╰══════════════════⊷')
                    } catch(e) { await react('❌'); await reply('❌ News failed: ' + e.message) }
                    return
                }

                // ══ MOVIE INFO ════════════════════════════════════════════════════
                if (intent === 'movie_search') {
                    const mvM = text.match(/(?:movie|film|show|series)\s+(?:info|about|details?|rating|review|cast|plot|summary)?\s*(?:of\s+|for\s+)?(.+)/i)
                        || text.match(/(?:tell\s+me\s+about)\s+(?:the\s+(?:movie|film)\s+)?(.+)/i)
                    const title = (mvM ? mvM[1].trim().replace(/[?.]/g, '').trim() : text.replace(/movie|film|info|about|details|rating|review/gi, '').trim()) || null
                    if (!title || title.length < 2) { await reply('❓ Which movie?\nExample: *agent movie Inception*'); return }
                    try {
                        await react('🎬')
                        const r = await adv.movie_info(title)
                        if (!r.success) { await reply('❌ ' + r.error); return }
                        const plot = (r.Plot || 'N/A').match(/.{1,70}/g)?.slice(0, 3).map(l => '┃ ' + l).join('\n') || '┃ N/A'
                        await reply(
                            '╭══〘 *🎬 ' + r.Title + '* 〙═⊷\n' +
                            '┃ 📅 Year: *' + r.Year + '*   ⏱️ Runtime: *' + r.Runtime + '*\n' +
                            '┃ 🎭 Genre: *' + r.Genre + '*\n' +
                            '┃ 🌟 IMDB: *' + r.imdbRating + '/10*   Votes: ' + r.imdbVotes + '\n' +
                            '┃ 🏆 Awards: ' + (r.Awards || 'N/A').slice(0, 60) + '\n' +
                            '┃ 🎬 Director: ' + (r.Director || 'N/A') + '\n' +
                            '┃ 🎭 Cast: ' + (r.Actors || 'N/A').slice(0, 80) + '\n' +
                            '┃ 🌍 Country: ' + r.Country + '   🗣️ ' + r.Language + '\n' +
                            '┃\n┃ 📖 *Plot:*\n' + plot + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Movie lookup failed: ' + e.message) }
                    return
                }

                // ══ IP INFO ═══════════════════════════════════════════════════════
                if (intent === 'ip_lookup') {
                    const ipM = text.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/)
                        || text.match(/(?:ip\s+(?:info|lookup|check|locate|trace)?\s+)([\w.]+)/i)
                    if (!ipM) { await reply('❓ Include an IP address.\nExample: *agent ip info 8.8.8.8*'); return }
                    try {
                        await react('🌍')
                        const r = await adv.ip_info(ipM[1])
                        if (!r.success) { await reply('❌ ' + r.error); return }
                        await reply(
                            '╭══〘 *🌍 IP INFO* 〙═⊷\n' +
                            '┃ 📡 IP: *' + r.query + '*\n' +
                            '┃ 🌍 Location: *' + r.city + ', ' + r.regionName + ', ' + r.country + '*\n' +
                            '┃ 🗺️ Coordinates: ' + r.lat + ', ' + r.lon + '\n' +
                            '┃ ⏰ Timezone: *' + r.timezone + '*\n' +
                            '┃ 🏢 ISP: *' + r.isp + '*\n' +
                            '┃ 🏗️ Org: ' + (r.org || 'N/A') + '\n' +
                            '┃ 📱 Mobile: ' + (r.mobile ? '✅' : '❌') + '   🛡️ Proxy: ' + (r.proxy ? '⚠️ Yes' : '✅ No') + '   ☁️ Hosting: ' + (r.hosting ? 'Yes' : 'No') + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ IP lookup failed: ' + e.message) }
                    return
                }

                // ══ SPEEDTEST ═════════════════════════════════════════════════════
                if (intent === 'speedtest') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    try {
                        await react('⚡')
                        await reply('⏳ Running speed test... (takes ~15 seconds)')
                        const r = await adv.speedtest()
                        if (!r.success) { await reply('❌ ' + r.error); return }
                        await reply('╭══〘 *⚡ SPEEDTEST* 〙═⊷\n' + fmt(r.output) + '\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ ENCODE TEXT ═══════════════════════════════════════════════════
                if (intent === 'encode_text') {
                    const typeM = text.match(/\b(base64|hex|binary|url|morse|rot13|reverse)\b/i)
                    const encType = typeM ? typeM[1] : 'base64'
                    const rawText = text.replace(/encode|encrypt|convert|to\s+(base64|hex|binary|url|morse|rot13|reverse)/gi, '').trim()
                    if (!rawText) { await reply('❓ What to encode?\nExample: *agent encode base64 Hello World*\nTypes: base64, hex, binary, url, morse, rot13, reverse'); return }
                    const r = adv.encode(rawText, encType)
                    if (!r.success) { await reply('❌ ' + r.error); return }
                    await reply(
                        '╭══〘 *🔐 ENCODED* 〙═⊷\n' +
                        '┃ Type: *' + encType.toUpperCase() + '*\n' +
                        '┃ Input: _' + rawText.slice(0, 60) + '_\n' +
                        '┃\n' +
                        (r.result.match(/.{1,70}/g) || [r.result]).map(l => '┃ ' + l).join('\n') + '\n' +
                        '╰══════════════════⊷'
                    )
                    return
                }

                // ══ DECODE TEXT ═══════════════════════════════════════════════════
                if (intent === 'decode_text') {
                    const typeM2 = text.match(/\b(base64|hex|binary|url|morse)\b/i)
                    const decType = typeM2 ? typeM2[1] : 'base64'
                    const rawText2 = text.replace(/decode|decrypt|convert\s+back|from\s+(base64|hex|binary|url|morse)/gi, '').trim()
                    if (!rawText2) { await reply('❓ What to decode?\nExample: *agent decode base64 SGVsbG8gV29ybGQ=*'); return }
                    const r2 = adv.decode(rawText2, decType)
                    if (!r2.success) { await reply('❌ ' + r2.error); return }
                    await reply('╭══〘 *🔓 DECODED* 〙═⊷\n┃ Type: *' + decType.toUpperCase() + '*\n┃ Result: *' + r2.result.slice(0, 300) + '*\n╰══════════════════⊷')
                    return
                }

                // ══ HASH TEXT ═════════════════════════════════════════════════════
                if (intent === 'hash_text') {
                    const algoM = text.match(/\b(md5|sha1|sha256|sha512|sha3)\b/i)
                    const algo = algoM ? algoM[1] : 'md5'
                    const hashInput = text.replace(/hash|md5|sha1|sha256|sha512|sha3|generate|of|this|text|string|checksum/gi, '').trim()
                    if (!hashInput) { await reply('❓ What to hash?\nExample: *agent hash sha256 mypassword*\nAlgos: md5, sha1, sha256, sha512'); return }
                    const hr = adv.hash(hashInput, algo)
                    if (!hr.success) { await reply('❌ ' + hr.error); return }
                    await reply('╭══〘 *#️⃣ HASH* 〙═⊷\n┃ Algo: *' + hr.algo.toUpperCase() + '*\n┃ Input: _' + hashInput.slice(0, 60) + '_\n┃\n┃ ' + hr.result + '\n╰══════════════════⊷')
                    return
                }

                // ══ TRUTH OR DARE ═════════════════════════════════════════════════
                if (intent === 'truth_or_dare') {
                    const isTruth = /\btruth\b/i.test(text) && !/\bdare\b/i.test(text)
                    const isDare  = /\bdare\b/i.test(text) && !/\btruth\b/i.test(text)
                    const pick    = isTruth ? adv.truth() : isDare ? adv.dare() : (Math.random() > 0.5 ? adv.truth() : adv.dare())
                    const emoji   = pick.type === 'truth' ? '🤔' : '😈'
                    await reply('╭══〘 *' + emoji + ' ' + pick.type.toUpperCase() + '* 〙═⊷\n┃\n┃ ' + pick.text + '\n┃\n╰══════════════════⊷')
                    return
                }

                // ══ WORD OF THE DAY ═══════════════════════════════════════════════
                if (intent === 'word_day') {
                    const r = adv.word_of_day()
                    await reply('╭══〘 *📚 WORD OF THE DAY* 〙═⊷\n┃ 📖 *' + r.word + '*\n┃\n' + (r.definitions || []).map(d => '┃ 💡 ' + d).join('\n') + '\n╰══════════════════⊷')
                    return
                }

                // ══ HOROSCOPE ════════════════════════════════════════════════════
                if (intent === 'horoscope_check') {
                    const signs = ['aries','taurus','gemini','cancer','leo','virgo','libra','scorpio','sagittarius','capricorn','aquarius','pisces']
                    const signM = text.match(new RegExp('\\b(' + signs.join('|') + ')\\b', 'i'))
                    const sign = signM ? signM[1].toLowerCase() : 'aries'
                    try {
                        await react('⭐')
                        const r = await adv.horoscope(sign)
                        const EMOJI = {aries:'♈',taurus:'♉',gemini:'♊',cancer:'♋',leo:'♌',virgo:'♍',libra:'♎',scorpio:'♏',sagittarius:'♐',capricorn:'♑',aquarius:'♒',pisces:'♓'}
                        await reply(
                            '╭══〘 *' + (EMOJI[sign] || '⭐') + ' HOROSCOPE — ' + sign.toUpperCase() + '* 〙═⊷\n' +
                            '┃ 📅 ' + (r.date || new Date().toDateString()) + '\n' +
                            '┃\n' +
                            (r.text || '').match(/.{1,75}/g)?.map(l => '┃ ' + l).join('\n') + '\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ RIDDLE ════════════════════════════════════════════════════════
                if (intent === 'riddle_check') {
                    const r = adv.get_riddle()
                    await reply('╭══〘 *🧩 RIDDLE* 〙═⊷\n┃\n┃ ' + r.question + '\n┃\n┃ _Reply "answer" to reveal!_\n╰══════════════════⊷')
                    if (!global.db.data.riddles) global.db.data.riddles = {}
                    global.db.data.riddles[chat] = r.answer
                    setTimeout(() => { try { if (global.db.data.riddles?.[chat]) delete global.db.data.riddles[chat] } catch(_) {} }, 120000)
                    return
                }

                // ══ MOTIVATIONAL QUOTE ════════════════════════════════════════════
                if (intent === 'quote_check') {
                    try {
                        const r = await adv.get_quote()
                        await reply('╭══〘 *💬 QUOTE* 〙═⊷\n┃\n┃ _"' + r.quote + '"_\n┃\n┃ — *' + r.author + '*\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ GROUP ACTIVITY ════════════════════════════════════════════════
                if (intent === 'group_activity') {
                    if (!m.isGroup) { await reply('❓ Use this in a group.'); return }
                    try {
                        await react('📊')
                        const meta   = await conn.groupMetadata(chat)
                        const total  = meta.participants?.length || 0
                        const admins = (meta.participants || []).filter(p => p.admin).length
                        const created = meta.creation ? new Date(meta.creation * 1000).toLocaleDateString() : 'N/A'
                        await reply(
                            '╭══〘 *📊 GROUP STATS* 〙═⊷\n' +
                            '┃ 📛 Name: *' + (meta.subject || 'N/A') + '*\n' +
                            '┃ 👥 Total members: *' + total + '*\n' +
                            '┃ 👑 Admins: *' + admins + '*\n' +
                            '┃ 👤 Regular: *' + (total - admins) + '*\n' +
                            '┃ 🗓️ Created: *' + created + '*\n' +
                            '┃ 👤 Creator: @' + (meta.owner || meta.creator || '?').split('@')[0] + '\n' +
                            '┃ 🔒 Restricted: *' + (meta.restrict ? 'Yes' : 'No') + '*\n' +
                            '┃ ✏️ Messaging: *' + (meta.announce ? 'Admins only' : 'Everyone') + '*\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ ' + e.message) }
                    return
                }

                // ══ STALK USER ════════════════════════════════════════════════════
                if (intent === 'stalk_user') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const mentions = m.mentionedJid || []
                    const rawNumS = text.match(/\+?(\d{7,15})/)
                    const targetS = mentions[0] || (rawNumS ? rawNumS[1] + '@s.whatsapp.net' : null)
                    if (!targetS) { await reply('❓ Tag or provide the number.\nExample: *agent stalk @user*'); return }
                    await react('👀')
                    await reply('👀 Tracking *@' + targetS.split('@')[0] + '* — will notify when they come online!\n_Runs for 30 minutes._')
                    let notified = 0
                    const trackInterval = setInterval(async () => {
                        try {
                            const presence = conn.presences?.[targetS]?.[targetS]
                            if (presence?.lastKnownPresence === 'available' && notified < 5) {
                                notified++
                                await conn.sendMessage(chat, { text: '🔔 *STALK ALERT!*\n👤 @' + targetS.split('@')[0] + ' just came *ONLINE!* 🟢\n⏰ ' + new Date().toLocaleTimeString() }, { quoted: m })
                            }
                        } catch(_) {}
                    }, 15000)
                    setTimeout(() => {
                        clearInterval(trackInterval)
                        conn.sendMessage(chat, { text: '⏰ Stalk tracking for @' + targetS.split('@')[0] + ' ended (30 min limit).' }).catch(() => {})
                    }, 30 * 60 * 1000)
                    return
                }

                // ══ CHECK ONLINE ══════════════════════════════════════════════════
                if (intent === 'check_online') {
                    const mentions = m.mentionedJid || []
                    const rawNumO = text.match(/\+?(\d{7,15})/)
                    const targetO = mentions[0] || (rawNumO ? rawNumO[1] + '@s.whatsapp.net' : null)
                    if (!targetO) { await reply('❓ Tag or provide the number.\nExample: *agent check online @user*'); return }
                    try {
                        await react('🔍')
                        const status = await conn.fetchStatus(targetO).catch(() => null)
                        const presence = conn.presences?.[targetO]?.[targetO]
                        const lastSeen = presence?.lastSeen ? new Date(presence.lastSeen * 1000).toLocaleString() : 'Unknown'
                        const isOnline = presence?.lastKnownPresence === 'available'
                        await reply(
                            '╭══〘 *🔍 ONLINE STATUS* 〙═⊷\n' +
                            '┃ 👤 @' + targetO.split('@')[0] + '\n' +
                            '┃ 🟢 Status: *' + (isOnline ? 'ONLINE ✅' : 'Offline ❌') + '*\n' +
                            '┃ 👁️ Last seen: *' + lastSeen + '*\n' +
                            (status?.status ? '┃ 📝 Bio: _' + status.status.slice(0, 60) + '_\n' : '') +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await react('❌'); await reply('❌ Could not check status: ' + e.message) }
                    return
                }

                // ══ BROADCAST TO CONTACTS ═════════════════════════════════════════
                if (intent === 'broadcast_contacts') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    const bcastM = text.match(/(?:broadcast|blast|send)\s+(?:to\s+all\s+(?:my\s+|saved\s+)?contacts?)?\s*:?\s*(.+)/i)
                    const bcastMsg = bcastM ? bcastM[1].trim() : null
                    if (!bcastMsg) { await reply('❓ What message to broadcast?\nExample: *agent broadcast: Hello everyone!*'); return }
                    try {
                        await react('📡')
                        const contacts = Object.keys(conn.chats || {}).filter(j => j.endsWith('@s.whatsapp.net') && j !== conn.user?.id)
                        if (!contacts.length) { await reply('❓ No contacts in chat list.'); return }
                        await reply('⏳ Broadcasting to *' + contacts.length + '* contacts...')
                        let sent = 0, failed = 0
                        for (const jid of contacts.slice(0, 50)) {
                            try { await conn.sendMessage(jid, { text: bcastMsg }); sent++ } catch(_) { failed++ }
                            await new Promise(r => setTimeout(r, 500))
                        }
                        await reply('✅ Broadcast done!\n📨 Sent: *' + sent + '*   ❌ Failed: *' + failed + '*')
                    } catch(e) { await reply('❌ Broadcast failed: ' + e.message) }
                    return
                }

                // ══ BOT UPDATE ════════════════════════════════════════════════════
                if (intent === 'bot_update') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    try {
                        await react('⬆️')
                        await reply('⏳ Pulling latest code from GitHub...')
                        const { runShell } = require('../Library/actions/agent')
                        const r = await runShell('git pull origin main 2>&1 | tail -10')
                        await reply('╭══〘 *⬆️ BOT UPDATE* 〙═⊷\n' + fmt(r.output || r.error || 'No output') + '\n╰══════════════════⊷\n\n_Restart to apply: *agent pm2 restart bera*_')
                    } catch(e) { await reply('❌ Update failed: ' + e.message) }
                    return
                }

                // ══ CPU STATS ═════════════════════════════════════════════════════
                if (intent === 'cpu_stats') {
                    try {
                        await react('💻')
                        const os = require('os')
                        const cpus = os.cpus()
                        const load = os.loadavg()
                        await reply(
                            '╭══〘 *💻 CPU INFO* 〙═⊷\n' +
                            '┃ 🖥️ Model: *' + (cpus[0]?.model || 'Unknown').trim() + '*\n' +
                            '┃ ⚙️ Cores: *' + cpus.length + '*\n' +
                            '┃ ⏱️ Load: *' + load.map(l => l.toFixed(2)).join(' | ') + '* (1m|5m|15m)\n' +
                            '┃ 🔄 Speed: *' + (cpus[0]?.speed || 'N/A') + ' MHz*\n' +
                            '╰══════════════════⊷'
                        )
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ RAM STATS ═════════════════════════════════════════════════════
                if (intent === 'ram_stats') {
                    try {
                        await react('🧠')
                        const os = require('os')
                        const total = (os.totalmem() / 1073741824).toFixed(2)
                        const free  = (os.freemem()  / 1073741824).toFixed(2)
                        const used  = (os.totalmem() / 1073741824 - os.freemem() / 1073741824).toFixed(2)
                        const pct   = ((os.totalmem() - os.freemem()) / os.totalmem() * 100).toFixed(1)
                        const bar   = '█'.repeat(Math.round(pct/10)) + '░'.repeat(10 - Math.round(pct/10))
                        await reply('╭══〘 *🧠 RAM USAGE* 〙═⊷\n┃ [' + bar + '] ' + pct + '%\n┃ Total: *' + total + ' GB*   Free: *' + free + ' GB*   Used: *' + used + ' GB*\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }

                // ══ DISK STATS ════════════════════════════════════════════════════
                if (intent === 'disk_stats') {
                    if (!isOwner) { await reply('❌ Owner only.'); return }
                    try {
                        await react('💽')
                        const { runShell } = require('../Library/actions/agent')
                        const r = await runShell('df -h / | tail -1')
                        const parts = (r.output || '').trim().split(/\s+/)
                        await reply('╭══〘 *💽 DISK USAGE* 〙═⊷\n┃ Total: *' + (parts[1]||'?') + '*   Used: *' + (parts[2]||'?') + '*   Free: *' + (parts[3]||'?') + '*   *' + (parts[4]||'?') + '*\n╰══════════════════⊷')
                    } catch(e) { await reply('❌ ' + e.message) }
                    return
                }


                // ── Show settings ────────────────────────────────────────────────
                  if (intent === 'show_settings') {
                      try {
                          await react('⚙️')
                          const db = global.db?.data || {}
                          const s = db.settings || {}
                          const ai = db.chatbera || {}
                          const isGroup = m.isGroup
                          const gData = isGroup ? (db.groups?.[chat] || {}) : {}

                          const bool = v => (v === true || v === 1 || v === 'true') ? '✅ On' : '❌ Off'

                          let lines = '╭══〘 *⚙️ BOT SETTINGS* 〙═⊷\n'

                          // AI / Chatbera
                          lines += '┃ *🤖 AI Auto-reply*\n'
                          lines += '┃  Global: ' + bool(getToggle(global.db?.data || {}, 'chatbera')) + '\n'
                          if (isGroup) {
                              lines += '┃  This group: ' + bool(gData.chatbera) + '\n'
                          } else {
                              lines += '┃  Private DMs: ' + bool(ai.allowPrivate !== false) + '\n'
                          }
                          lines += '┃\n'

                          // General toggles
                          lines += '┃ *🔧 General*\n'
                          if (s.prefix !== undefined)  lines += '┃  Prefix: *' + (s.prefix || 'none') + '*\n'
                          if (s.language !== undefined) lines += '┃  Language: *' + s.language + '*\n'
                          lines += '┃  Read receipts: ' + bool(s.readReceipts) + '\n'
                          lines += '┃  Auto-react: ' + bool(s.autoReact) + '\n'
                          lines += '┃\n'

                          // Group-specific
                          if (isGroup) {
                              lines += '┃ *👥 Group Protections*\n'
                              lines += '┃  Anti-link: ' + bool(gData.antilink) + '\n'
                              lines += '┃  Anti-delete: ' + bool(gData.antidelete) + '\n'
                              lines += '┃  Welcome: ' + bool(gData.welcome) + '\n'
                              lines += '┃  Goodbye: ' + bool(gData.bye) + '\n'
                              lines += '┃  Anti-spam: ' + bool(gData.antispam) + '\n'
                              lines += '┃  Bad-words: ' + bool(gData.badwords) + '\n'
                              lines += '┃\n'
                          }

                          lines += '┃ 💡 Use *.settings* for the full settings panel\n'
                          lines += '╰══════════════════⊷'

                          await reply(lines)
                      } catch(e) { await reply('❌ Could not read settings: ' + e.message) }
                      return
                  }

                  // ── Fallback: delegate remaining intents to bera.js handleAction ─
                // This handles: github_create_repo, github_list_repos, github_delete_repo,
                // github_create_project, github_push_file, github_create_issue, github_fork,
                // github_branches, github_create_branch, github_commits, github_repo_info,
                // github_list_files, music, image_gen, translate, download, transcribe,
                // search, schedule_msg, code_run, code_validate, code_build, code_explain,
                // code_review, bug_finder, and any future intent added to bera.js
                {
                    const beraIntents = [
                        'github_create_repo','github_list_repos','github_delete_repo',
                        'github_create_project','github_push_file','github_create_issue',
                        'github_fork','github_branches','github_create_branch',
                        'github_commits','github_repo_info','github_list_files',
                        'github','music','image_gen','translate','download',
                        'transcribe','search','schedule_msg',
                        'code_run','code_validate','code_build','code_explain',
                        'git_clone','git_push','chat','fun_joke','fun_fact',
                        'fun_quote','fun_coin','fun_8ball','fun_truth','fun_dare',
                        'fun_ship','fun_roast','fun_story','fun_rap','fun_riddle',
                        'fun_motivate','gen_password','fun_trivia','menu',
                        'translate','bot_update','bot_status',
                        'server_stats','pm2_list','pm2_logs','pm2_restart','pm2_stop','bot_stats',
                        'group_kick','group_add','group_promote','group_demote','group_mute',
                        'group_unmute','group_link','group_tagall','group_admins','group_info','group_warn'
                    ]
                    if (beraIntents.includes(intent) && intent !== 'chat') {
                        try {
                            const { handleAction } = require('../Commands/bera')
                            await handleAction(m, conn, reply, text, sender, null)
                        } catch (e) {
                            console.error('[BERA-FALLBACK]', e.message)
                        }
                        return
                    }
                }

                // ── DEFAULT: conversational turns take the FAST PATH; the
                // rest go through the FULL AGENT LOOP (every tool: cmd,
                // writefile, bash, gitclone, pm2, …) so "Bera build me a
                // stopwatch", "Bera kick @x" get executed, while "Agent,
                // niambie hadithi…" answers in seconds on the chat route
                // instead of ~1 minute in the agent loop (2026-12-09).
                try {
                    const { generateAdvancedReply, generateFastReply } = require('../Library/actions/beraai')
                    const { classifyFastPath } = require('../Library/actions/fast-path')
                    conn.sendPresenceUpdate('composing', chat).catch(() => {})
                    react('🤖')
                    const normalizedSender = String(sender || '').replace(/:\d+@/, '@').toLowerCase()
                    // Strip the leading "Bera" so the AI sees the real instruction
                    const cleaned = text.replace(/^\s*bera[, :\s]+/i, '').trim() || text
                    // Mirror the message language unless a preference was
                    // explicitly stored (defaulting to English made a
                    // Swahili story request answer in English).
                    const { resolveReplyLanguage } = require('../Library/actions/language-routing')
                    const languagePreference = resolveReplyLanguage(cleaned, global.db?.data?.chatbera?.languagePreferences?.[normalizedSender])
                    const fast = classifyFastPath(cleaned, intent)
                    let result
                    if (fast.fast) {
                        console.log(`[BERA-AGENT] ⚡ Fast path (intent=${intent}, kind=${fast.kind}, lang=${languagePreference}):`, text.slice(0, 60))
                        result = await generateFastReply(cleaned, chat, conn, m, { kind: fast.kind, languagePreference })
                    } else {
                        console.log('[BERA-AGENT] 🤖 Routing to full agent loop:', text.slice(0, 60))
                        result = await generateAdvancedReply(cleaned, chat, conn, m, { agentMode: true, MAX_LOOPS: 12, languagePreference })
                    }
                    if (result && result.success && result.reply) {
                        // Voice mode replaces the text reply when it works
                        // (long replies still arrive as text). skipVoice is
                        // set by preDispatch branches that already sent audio.
                        const voiced = !result.skipVoice && await sendOptInVoiceReply(conn, m, result.reply, languagePreference === 'mixed' ? 'auto' : languagePreference)
                        if (!voiced) await reply(result.reply)
                    } else if (result && result.reply) {
                        const voiced = !result.skipVoice && await sendOptInVoiceReply(conn, m, result.reply, languagePreference === 'mixed' ? 'auto' : languagePreference)
                        if (!voiced) await reply(result.reply)
                    } else {
                        await reply('🤖 (no response)')
                    }
                } catch (e) {
                    console.error('[BERA-AGENT ERROR]', e.message)
                    await reply('❌ Agent error: ' + e.message)
                }
                return
            }
            // ═══════════════════════════════════════════════════════════════

            // ── Ghost Mode passive learning ───────────────────────────────────
            // Always active — silently learns from every incoming DM (even when ghost is OFF)
            if (!m.fromMe && !m.isGroup && text) {
                try {
                    const _gp = handlers.find(h => typeof h?.learnMessage === 'function')
                    if (_gp) _gp.learnMessage(sender.split('@')[0], m.pushName || sender.split('@')[0], text).catch(() => {})
                } catch {}
            }

            // ── Ghost Mode auto-reply: respond as Bruce Bera ──────────────────
            // Fires ONLY when: ghost is ON, DM (not group), not from bot, no agent trigger
            const _ghostOn = global.db?.data?.ghost?.enabled === true
            if (_ghostOn && !m.fromMe && text && !_agentAllowed && !m.isGroup) {
                try {
                    const _gp = handlers.find(h => typeof h?.generateGhostReply === 'function')
                    if (_gp) {
                        conn.sendPresenceUpdate('composing', chat).catch(() => {})
                        await new Promise(r => setTimeout(r, 600 + Math.random() * 1400))
                        const _gr = await _gp.generateGhostReply(sender.split('@')[0], text, m.pushName || '')
                        if (_gr) {
                            await conn.sendMessage(chat, { text: _gr }, { quoted: m })
                            // Register the bot-sent text so ChatBera style
                            // learning never mistakes this reply for one of
                            // Bera's own messages when it echoes back fromMe.
                            try {
                                if (global.db?.data) {
                                    const { registerSentReply } = require('../Library/actions/style-learning')
                                    const ghostStore = global.db.data.chatbera || (global.db.data.chatbera = {})
                                    if (registerSentReply(ghostStore, chat, _gr)) debouncedDbWrite()
                                }
                            } catch {}
                        }
                        conn.sendPresenceUpdate('paused', chat).catch(() => {})
                    }
                } catch (e) { console.error('[GHOST]', e?.message || e) }
                return
            }

            return  // ← FAST EXIT: no handler loops for non-commands
        }

        // ── COMMAND PATH ──────────────────────────────────────────────────
        const handler = commandMap.get(command)
        if (!handler) return

        if (!authorized) return

        const user = getUser(sender)
        checkLimit(user, isOwner)

        user.commandCount = (user.commandCount || 0) + 1
        if (!global.db.data.stats) global.db.data.stats = { totalCommands: 0 }
        global.db.data.stats.totalCommands = (global.db.data.stats.totalCommands || 0) + 1
        debouncedDbWrite()  // batch DB writes — much faster than awaiting every time

        const access = await getAccessContext({ conn, chat, sender, isOwner, authorized })
        const policy = authorizeCommand(command, access)
        if (!policy.allowed) {
            return sendGroupReply(conn, m, `⛔ ${policy.reason}`, { cardTitle: command.toUpperCase(), cardSubtitle: 'BOT PERMISSION', cardType: 'permission' })
        }
        const isGroup = access.isGroup
        const isAdmin = access.isAdmin
        const beraAiCommands = new Set(['bera', 'agent', 'chatbot', 'beraclone', 'apidocs', 'scaffold', 'create', 'init', 'replit', 'rpl'])
        const isBeraAiCommand = handler?.isBeraAI === true || beraAiCommands.has(command)
        const commandConn = cardConnection(conn, m, isBeraAiCommand ? 'AGENT' : command.toUpperCase(), isBeraAiCommand ? 'WHATSAPP AGENT' : 'BOT COMMAND')
        const ctx = {
            conn: commandConn,
            m,
            text: body,
            args,
            command,
            sender,
            chat,
            prefix,
            isOwner,
            isGroup,
            isAdmin,
            isBotAdmin: access.isBotAdmin,
            isSenderAdmin: access.isSenderAdmin,
            isSudo: access.isSudo,
            metadata: access.metadata,
            role: access.role,
            permission: policy.policy,
            isAuthorized: authorized,
            getRegistryHelp: () => {
                try {
                    const { generateHelp } = require('../Library/lib/command-registry')
                    return generateHelp(commandMap, { prefix })
                } catch { return null }
            },
            reply: (txt, extra = {}) => sendGroupReply(conn, m, String(txt), {
                ...extra,
                cardTitle: extra.cardTitle || (isBeraAiCommand ? 'AGENT' : command.toUpperCase()),
                cardSubtitle: extra.cardSubtitle || (isBeraAiCommand ? 'WHATSAPP AGENT' : 'BOT COMMAND'),
            }),
            react: (e) => commandConn.sendMessage(chat, { react: { text: e, key: m.key } }).catch(() => {}),
        }

        if (getToggle(global.db?.data || {}, 'autoTyping')) {
            conn.sendPresenceUpdate('composing', chat).catch(() => {})
        }

        if (typeof handler === 'function') {
            await handler(m, ctx)
        } else if (typeof handler?.run === 'function') {
            const extCtx = {
                ...ctx,
                jid: chat,
                from: sender,
                groupId: ctx.isGroup ? chat : null,
                mentionedJid: m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
                contextInfo:  m.msg?.contextInfo || m.message?.extendedTextMessage?.contextInfo || {},
                safeSend: ctx.reply,
            }
            await handler.run(commandConn, m, args, extCtx)
        } else if (typeof handler?.all === 'function') {
            await handler.all(m, ctx)
        } else {
            console.warn('[HANDLER] No callable found for command:', command)
        }

        if (getToggle(global.db?.data || {}, 'autoTyping')) {
            conn.sendPresenceUpdate('paused', chat).catch(() => {})
        }

    } catch (e) {
        console.error('[HANDLER ERROR]', e.message)
        console.error(e.stack?.split('\n').slice(0, 5).join('\n'))
    }
}

// ── runCommand: lets the AI agent invoke ANY built-in command by name ─────────
// Constructs the same ctx object the normal command path uses, then calls the handler.
const _RUNCMD_BLOCKLIST = new Set([
    'bera', 'agent', 'beratrigger', 'beratrig', 'beralisten', 'chatbot',
    'apidocs', 'scaffold', 'create', 'init', 'replit', 'rpl'
])
const runCommand = async (commandName, argsString, m, conn, options = {}) => {
    try {
        const cmdLower = String(commandName || '').toLowerCase().trim().replace(/^[./!]+/, '')
        if (_RUNCMD_BLOCKLIST.has(cmdLower)) {
            return { success: false, error: `Command '${cmdLower}' is blocked from AI invocation to prevent recursion or abuse.` }
        }
        // The imported movie search is registered as `tvshow` because `movie` is already a native info command.
        const commandRoute = cmdLower === 'movie' && commandMap.has('tvshow') ? 'tvshow' : cmdLower
        const handler = commandMap.get(commandRoute)
        if (!handler) return { success: false, error: `Unknown command: ${commandName}` }

        const text = String(argsString || '').trim()
        const args = text ? text.split(/\s+/) : []
        const chat = m.key?.remoteJid || m.chat
        const sender = m.key?.participant || m.key?.remoteJid || m.sender
        const { authorized: _authd, isOwner: _isOwn } = (() => {
            try { return isAuthorized(sender) } catch { return { authorized: false, isOwner: false } }
        })()
        const isOwner = !!_isOwn
        const access = await getAccessContext({ conn, chat, sender, isOwner, authorized: _authd })
        const policy = authorizeCommand(commandRoute, access, { agent: true })
        if (!policy.allowed) return { success: false, error: policy.reason }
        const isGroup = access.isGroup
        const isAdmin = access.isAdmin
        const prefix = getPrefix()
        const commandConn = cardConnection(conn, m, commandRoute.toUpperCase(), 'AGENT COMMAND')
        const captured = []
        const reply = async (txt, extra = {}) => {
            captured.push(formatBeraCard(String(txt), {
                enabled: extra.card !== false && extra.raw !== true,
                title: extra.cardTitle || commandRoute.toUpperCase(),
                subtitle: extra.cardSubtitle || 'AGENT COMMAND',
                type: extra.cardType,
                status: extra.cardStatus,
                footer: extra.cardFooter,
            }))
            if (options.captureOnly) return
            try {
                await sendGroupReply(conn, m, String(txt), {
                    ...extra,
                    cardTitle: extra.cardTitle || commandRoute.toUpperCase(),
                    cardSubtitle: extra.cardSubtitle || 'AGENT COMMAND',
                })
            } catch {}
        }
        const ctx = {
            conn: commandConn, m, text, args, command: commandRoute, sender, chat, prefix,
            isOwner, isGroup, isAdmin,
            isBotAdmin: access.isBotAdmin,
            isSenderAdmin: access.isSenderAdmin,
            isSudo: access.isSudo,
            role: access.role,
            permission: policy.policy,
            isAuthorized: !!_authd, reply
        }
        if (typeof handler === 'function') await handler(m, ctx)
        else if (typeof handler?.run === 'function') {
            const extCtx = {
                ...ctx,
                jid: chat,
                from: sender,
                groupId: !!(chat && chat.includes('@g.us')) ? chat : null,
                mentionedJid: m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
                contextInfo:  m.msg?.contextInfo || m.message?.extendedTextMessage?.contextInfo || {},
                safeSend: ctx.reply,
            }
            await handler.run(commandConn, m, args, extCtx)
        }
        else if (typeof handler.all === 'function') await handler.all(m, ctx)
        else if (typeof handler.handler === 'function') await handler.handler(m, ctx)
        else return { success: false, error: 'Handler has no callable function.' }
        return { success: true, message: captured.join('\n').slice(0, 1000) || 'Command executed.' }
    } catch (e) {
        return { success: false, error: e.message }
    }
}

const findCommands = (query = '', limit = 20) => {
    const needle = String(query || '').trim().toLowerCase().slice(0, 160)
    const maxResults = Math.max(1, Math.min(30, Number(limit) || 20))
    const records = []
    const imported = new Map()
    for (const [key, handler] of commandMap.entries()) {
        const meta = handler?.importedMeta
        if (meta) {
            if (!imported.has(meta)) imported.set(meta, { meta, routes: new Set() })
            imported.get(meta).routes.add(key)
            continue
        }
        const description = [handler?.desc, handler?.description, handler?.help]
            .find(value => typeof value === 'string' && value.trim()) || ''
        records.push({ name: key, aliases: [], route: `.${key}`,
            description: String(description).replace(/\s+/g, ' ').slice(0, 240),
            usage: typeof handler?.usage === 'string' ? handler.usage.slice(0, 160) : '',
            category: typeof handler?.category === 'string' ? handler.category.slice(0, 80) : '', source: 'Bera' })
    }
    try {
        const bridge = require('../Library/lib/xadon-bridge')
        for (const meta of bridge.allCommands || []) {
            if (!imported.has(meta)) imported.set(meta, { meta, routes: new Set() })
        }
    } catch {}

    for (const { meta, routes } of imported.values()) {
        const registeredRoutes = [...routes].sort()
        const aliases = Array.isArray(meta.alias) ? meta.alias.map(String) : []
        const name = String(meta.name || registeredRoutes[0] || '')
        const commandRoute = registeredRoutes.length ? `.${registeredRoutes[0]}` : `.beraextra ${name}`
        const usage = typeof meta.usage === 'string'
            ? meta.usage.replace(/^\S+/, commandRoute).slice(0, 160)
            : commandRoute
        records.push({ name,
            aliases: aliases.filter(alias => !/xadon/i.test(alias)).slice(0, 20),
            route: registeredRoutes.length ? registeredRoutes.map(name => `.${name}`).join(', ') : `.beraextra ${String(meta.name || '')}`,
            description: String(meta.desc || meta.description || '').replace(/\s+/g, ' ').slice(0, 240),
            usage,
            category: typeof meta.category === 'string' ? meta.category.slice(0, 80) : '', source: 'Bera extra' })
    }
    const tokens = needle.split(/\s+/).filter(Boolean)
    const score = record => {
        if (!tokens.length) return 1
        const names = [record.name, ...(record.aliases || []), record.route].join(' ').toLowerCase()
        const details = [record.description, record.usage, record.category].join(' ').toLowerCase()
        let total = 0
        for (const token of tokens) {
            const variants = [token]
            if (token.length > 4 && token.endsWith('s')) variants.push(token.slice(0, -1))
            if (token === 'movies' || token === 'films') variants.push('movie', 'film')
            if (token === 'songs') variants.push('song', 'music')
            if (variants.some(value => names.includes(value))) total += 10
            else if (variants.some(value => details.includes(value))) total += 3
        }
        return total
    }
    const matches = records.map(record => ({ record, score: score(record) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score || a.record.name.localeCompare(b.record.name))
    return { success: true, query: needle, totalMatches: matches.length,
        commands: matches.slice(0, maxResults).map(({ record }) => record) }
}

module.exports = { handleMessage, handleGroupEvents, handleReaction, handleAntiDelete, handleAntiEdit, runCommand, findCommands, getRegistryCollisions, getRegistryShadowed }
