const { nickAi, MAX_HISTORY } = require('../Library/lib/bera')
const { getToggle, setToggle } = require('../Library/lib/bot-settings')
const config = require('../Config')
const { detectIntent } = require('../Library/router')
const { cloneRepo, setupRepoRemote, gitPush, gitStatus, gitLog, runShell } = require('../Library/actions/shell')
const {
    getUser: ghUser, getOwner, listRepos, createRepo, deleteRepo, getRepo,
    listFiles: ghListFiles, getFile: ghGetFile, upsertFile, pushMultipleFiles,
    createIssue, listIssues, forkRepo, createBranch, getCommits, listBranches,
    searchRepos, PROJECT_TEMPLATES, detectProjectType
} = require('../Library/actions/github')
const { generateImage } = require('../Library/actions/imagegen')
const { searchAndDownload } = require('../Library/actions/music')
const { webSearch } = require('../Library/actions/search')
const { analyzeImageFromBuffer } = require('../Library/actions/vision')
const { readFile, writeFile, listFiles, deleteFile } = require('../Library/actions/files')
const { evalJS } = require('../Library/actions/jseval')
const { validateAndFixCode } = require('../Library/actions/beraai')
const { planTask, summarizeResults, runAgentParallel } = require('../Library/actions/agent')
const { listWorkspace, writeWorkspaceFile, readWorkspaceFile, mkdirWorkspace, workspaceInfo, getUserWorkspace } = require('../Library/lib/workspace')
const { semanticRoute } = require('../Library/lib/semanticRouter')
const pluginLoader = require('../Library/lib/pluginLoader')
const { translate } = require('../Library/actions/translate')
const { download, detectPlatform } = require('../Library/actions/downloader')
const { listServers, getServerStatus, powerAction, sendCommand, formatUptime, statusEmoji } = require('../Library/actions/pterodactyl')
const { deployRepo, listProjects, getDeployment, getLogs, deleteProject } = require('../Library/actions/skyhost')
const { scrapePage, extractLinks, extractEmails, extractPhones } = require('../Library/actions/scraper')
const {
    gtLyrics, gtDefine, gtDictionary, gtGoogle, gtWiki, gtWeather,
    gtYtMp3, gtYtMp4, gtTikTok, gtInstagram, gtTwitter, gtSpotifyDl,
    gtSpotifySearch, gtRemoveBg, gtCreateQr, gtScreenshot, gtOcr, gtUpscale,
    gtLiveScore, gtPredictions, gtStandings, gtImage, gtBible, gtWallpaper,
    gtClassifyIntent
} = require('../Library/actions/giftedapi')
const { addRequesterMention } = require('../Library/lib/group-mentions')
const { sendAudioMessage } = require('../Library/actions/whatsapp-media')

const getUserHistory = (sender) => {
    if (!global.db.data.users[sender]) global.db.data.users[sender] = {}
    if (!Array.isArray(global.db.data.users[sender].nickHistory))
        global.db.data.users[sender].nickHistory = []
    return global.db.data.users[sender].nickHistory
}

const saveHistory = async (sender, history) => {
    global.db.data.users[sender].nickHistory = history.slice(-MAX_HISTORY)
    await global.db.write()
}

const hasImage = (msg) => msg && /image/.test(msg.mimetype || '')

const getImageBuffer = async (conn, msg) => {
    try {
        if (msg && msg.key && msg.message) {
            return await conn.downloadMediaMessage({ key: msg.key, message: msg.message })
        }
        return await conn.downloadMediaMessage(msg)
    } catch { return null }
}

const react = (conn, m, emoji) =>
    conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {})

const askNick = async (m, conn, reply, sender, userText, imageBuffer = null) => {
    await react(conn, m, imageBuffer ? '📷' : '🤖')

    const history = getUserHistory(sender)

    let answer
    try {
        answer = await nickAi(userText, history, null, imageBuffer)
    } catch (e) {
        await react(conn, m, '❌')
        return reply(`❌ *Bera AI is unavailable right now.*\n\n_${e.message}_`)
    }

    history.push({ role: 'user', content: imageBuffer ? `[image] ${userText}` : userText })
    history.push({ role: 'assistant', content: answer })

    const sent = await conn.sendMessage(m.chat, addRequesterMention(m, answer, { linkPreview: false }), { quoted: m })
    const msgId = sent?.key?.id

    const userData = global.db.data.users[sender]
    if (!Array.isArray(userData.nickMsgIds)) userData.nickMsgIds = []
    if (msgId) userData.nickMsgIds = [...userData.nickMsgIds, msgId].slice(-30)

    await saveHistory(sender, history)
    await react(conn, m, '✅')
    return sent
}

const handleAction = async (m, conn, reply, text, sender, imageBuffer) => {
    const ownerNum = (config.owner || config.ownerNumber || '254116763755').replace(/[^0-9]/g, '')
    const senderNum = (sender || '').replace(/[^0-9]/g, '')
    const isOwner = senderNum === ownerNum || (Array.isArray(global.db?.data?.settings?.sudo) && global.db.data.settings.sudo.includes(senderNum))
    let isAdmin = false
    try {
        if (m.isGroup) {
            const meta = await conn.groupMetadata(m.chat).catch(() => null)
            isAdmin = meta?.participants?.find(p => p.id.split('@')[0] === senderNum)?.admin != null
        }
    } catch {}

    if (!imageBuffer && text) {
        const { parseMovieLookupTitle, parseWebSearchQuery } = require('../Library/actions/command-intent')
        const movieTitle = parseMovieLookupTitle(text)
        if (movieTitle) {
            await react(conn, m, '🎬')
            const result = await require('../Handler').runCommand('tvshow', movieTitle, m, conn, { captureOnly: true })
            await react(conn, m, result?.success ? '✅' : '❌')
            return reply(result?.message || result?.error || `No movie results found for ${movieTitle}.`)
        }

        const searchQuery = parseWebSearchQuery(text)
        if (searchQuery) {
            const { webSearch, formatSearchResults } = require('../Library/actions/web-search')
            await react(conn, m, '🔎')
            const result = await webSearch(searchQuery)
            await react(conn, m, result.success ? '✅' : '❌')
            return reply(formatSearchResults(searchQuery, result))
        }
    }

    // ── Plugin matching — check before intent routing ─────────────────────────
    if (!imageBuffer && text) {
        const matchedPlugin = pluginLoader.matchPlugin(text)
        if (matchedPlugin) {
            await react(conn, m, '🔌')
            try {
                const result = await pluginLoader.executePlugin(matchedPlugin, {
                    text, m, conn, reply, sender, isOwner, isAdmin,
                    react: (e) => react(conn, m, e)
                })
                await react(conn, m, result.success ? '✅' : '❌')
                if (result.output) return reply(result.output)
                return
            } catch (e) {
                await react(conn, m, '❌')
                return reply(`❌ Plugin error: ${e.message}`)
            }
        }
    }

    const intent = detectIntent(text)

    // Host/account-level intents are owner-only, whichever route reached
    // handleAction (natural language, .bera, or the Handler fallback).
    const OWNER_ONLY_INTENTS = [
        'shell', 'js_eval', 'code_run', 'git_clone', 'git_push',
        'github_delete_repo', 'github_create_repo', 'github_create_project',
        'github_push_file', 'pm2_restart', 'pm2_stop', 'file_read', 'file_write'
    ]
    if (OWNER_ONLY_INTENTS.includes(intent) && !isOwner) {
        return reply('⛔ That action is restricted to the bot owner.')
    }

    if (!imageBuffer) {
        const projectBuild = require('../Library/actions/project-build')
        if (projectBuild.looksLikeProjectRevision(text, sender)) {
            await react(conn, m, '✏️')
            try {
                const result = await projectBuild.runProjectRevision(text, { userId: sender, conn, chat: m.chat, message: m })
                await react(conn, m, result.success ? '✅' : '⚠️')
                return result
            } catch (e) {
                await react(conn, m, '❌')
                return reply(`❌ Project revision failed: ${e.message}`)
            }
        }
        if (projectBuild.looksLikeProjectBuild(text)) {
            await react(conn, m, '🏗️')
            try {
                const result = await projectBuild.runProjectBuild(text, { userId: sender, conn, chat: m.chat, message: m })
                await react(conn, m, result.success ? '✅' : '⚠️')
                return result
            } catch (e) {
                await react(conn, m, '❌')
                return reply(`❌ Project build failed: ${e.message}`)
            }
        }
    }

    if (imageBuffer) {
        const wantsCreate = /\b(create|generate|make|draw|similar|like this|same style)\b/i.test(text)
        if (wantsCreate) {
            await react(conn, m, '🎨')
            const desc = await analyzeImageFromBuffer(imageBuffer, 'Describe this image in precise detail suitable for recreating it with an image generator.')
            if (!desc.success) {
                await react(conn, m, '❌')
                return reply(`❌ Couldn't read the image: ${desc.error}`)
            }
            const prompt = text.replace(/\b(create|generate|make|draw|similar|like this|same style|image|picture)\b/gi, '').trim()
            const fullPrompt = prompt ? `${prompt}, ${desc.result}` : desc.result
            const gen = await generateImage(fullPrompt.slice(0, 500))
            await react(conn, m, gen.success ? '✅' : '❌')
            if (!gen.success) return reply(`❌ Image generation failed: ${gen.error}`)
            const caption = `🎨 Generated from your image`
            if (gen.buffer) return conn.sendMessage(m.chat, { image: gen.buffer, caption }, { quoted: m })
            if (gen.url) return conn.sendMessage(m.chat, { image: { url: gen.url }, caption }, { quoted: m })
        }
        await react(conn, m, '🔍')
        const q = text || 'Describe and analyse this image in detail. Be specific and direct.'
        const res = await analyzeImageFromBuffer(imageBuffer, q)
        await react(conn, m, res.success ? '✅' : '❌')
        return reply(res.success ? res.result : `❌ Vision failed: ${res.error}`)
    }

    if (!imageBuffer && m.quoted && hasImage(m.quoted)) {
        const quotedBuf = await getImageBuffer(conn, m.quoted)
        if (quotedBuf) return handleAction(m, conn, reply, text, sender, quotedBuf)
    }

    if (intent === 'image_gen') {
        await react(conn, m, '🎨')
        const prompt = text.replace(/\b(create|generate|make|draw|produce|paint|render|an?|a|the|please)\b/gi, '').trim() || text
        const res = await generateImage(prompt)
        if (!res.success) {
            await react(conn, m, '❌')
            return reply(`❌ Image generation failed: ${res.error}`)
        }
        await react(conn, m, '✅')
        if (res.buffer && Buffer.isBuffer(res.buffer)) {
            return conn.sendMessage(m.chat, { image: res.buffer, caption: `🎨 *${prompt}*` }, { quoted: m })
        }
        if (res.url && typeof res.url === 'string' && res.url.startsWith('http')) {
            return conn.sendMessage(m.chat, { image: { url: res.url }, caption: `🎨 *${prompt}*` }, { quoted: m })
        }
        await react(conn, m, '❌')
        return reply(`❌ Image generation returned no usable result.`)
    }

    if (intent === 'music') {
        await react(conn, m, '🎵')
        const query = text.replace(/\b(play|send|find|search|get|download|song|music|audio|track|beat|mp3|by|from)\b/gi, '').trim() || text
        const res = await searchAndDownload(query)
        if (!res.success) {
            await react(conn, m, '❌')
            return reply(res.stage === 'download' ? `🎵 Found *${query}*, but the audio download failed — the music service glitched. Try again in a moment.` : `❌ Couldn't find that song. Try a different name or check the spelling.`)
        }
        await react(conn, m, '✅')
        const infoLine = `🎵 *${res.title}*${res.channel ? `\n${res.channel}` : ''}${res.duration ? ` · ${res.duration}` : ''}`
        const hasAudioUrl = typeof res.audioUrl === 'string' && res.audioUrl.startsWith('http')
        const hasAudioBuf = Buffer.isBuffer(res.audioBuffer)
        if (!hasAudioUrl && !hasAudioBuf) {
            await react(conn, m, '❌')
            return reply(`❌ Got an invalid audio link. Try a different song name.`)
        }
        await sendAudioMessage(conn, m.chat, hasAudioUrl ? res.audioUrl : res.audioBuffer, {
            mimetype: 'audio/mpeg',
            fileName: `${res.title || query}.mp3`,
            quoted: m
        })
        const thumbUrl = typeof res.thumbnail === 'string' && res.thumbnail.startsWith('http') ? res.thumbnail : ''
        if (thumbUrl) {
            return conn.sendMessage(m.chat, { image: { url: thumbUrl }, caption: infoLine })
        }
        return conn.sendMessage(m.chat, { text: infoLine })
    }

    if (intent === 'git_clone') {
        await react(conn, m, '📦')
        const urlMatch = text.match(/https?:\/\/[^\s]+|git@[^\s]+/)
        if (!urlMatch) return reply(`❌ No repo URL found. Example: clone https://github.com/user/repo`)

        const cloneUrl = urlMatch[0].replace(/\/$/, '')
        const cloneRes = await cloneRepo(cloneUrl)
        if (!cloneRes.success) {
            await react(conn, m, '❌')
            return reply(`❌ Clone failed: ${cloneRes.output}`)
        }
        const folderName = cloneRes.name

        const ghUsername = process.env.GITHUB_USERNAME || (await ghUser().then(u => u.login).catch(() => null))
        if (!ghUsername) {
            await react(conn, m, '⚠️')
            return reply(`✅ Cloned \`${folderName}\` — GitHub push setup skipped (no username configured).`)
        }

        const ghRes = await createRepo(folderName, false, `Cloned via Bera Bot`)
        if (ghRes.error) {
            await react(conn, m, '⚠️')
            return reply(`✅ Cloned \`${folderName}\` — GitHub repo creation failed: ${ghRes.error}`)
        }

        const token = require('../Library/actions/github').getToken()
        const remoteRes = await setupRepoRemote(folderName, ghUsername, folderName, token)

        global.db.data.settings = global.db.data.settings || {}
        global.db.data.settings.lastCloned = folderName
        if (!global.db.data.settings.clonedRepos) global.db.data.settings.clonedRepos = {}
        global.db.data.settings.clonedRepos[folderName] = { github: `${ghUsername}/${folderName}`, url: ghRes.html_url }
        await global.db.write()

        await react(conn, m, '✅')
        return reply(
            `📦 *Cloned & ready*\n` +
            `Folder: \`${folderName}\`\n` +
            `GitHub: ${ghRes.html_url}\n` +
            `Remote: ${remoteRes.success ? '✅' : '⚠️ ' + remoteRes.output}`
        )
    }

    if (intent === 'git_push') {
        await react(conn, m, '🚀')

        const msgMatch = text.match(/["']([^"']+)["']/)
        const commitMsg = msgMatch ? msgMatch[1] : 'Update via Bera Bot'

        const stopWords = ['git', 'push', 'to', 'github', 'my', 'the', 'repo', 'code', 'changes', 'this']
        const clonedRepos = global.db.data.settings?.clonedRepos || {}
        const workspace = listWorkspace()

        let folder = ''

        const knownFolders = Object.keys(clonedRepos)
        for (const kf of knownFolders) {
            if (text.toLowerCase().includes(kf.toLowerCase())) { folder = kf; break }
        }

        if (!folder) {
            for (const ws of workspace) {
                if (text.toLowerCase().includes(ws.toLowerCase())) { folder = ws; break }
            }
        }

        if (!folder && workspace.length === 1) folder = workspace[0]

        if (!folder && global.db.data.settings?.lastCloned) folder = global.db.data.settings.lastCloned

        if (!folder) {
            const list = workspace.length
                ? workspace.map(f => `┃❍ _push ${f}_`).join('\n')
                : '┃❍ (no repos in workspace — clone something first)'
            return reply(
                `❌ Which repo to push?\n\n` +
                `╭══〘 *📁 WORKSPACE* 〙═⊷\n${list}\n╰══════════════════⊷`
            )
        }

        const res = await gitPush(folder, commitMsg)
        await react(conn, m, res.success ? '✅' : '❌')

        if (res.success) {
            const ghInfo = clonedRepos[folder]
            const ghLine = ghInfo ? `\nhttps://github.com/${ghInfo.github}` : ''
            return reply(`🚀 *Pushed* \`${folder}\`\nCommit: _${commitMsg}_${ghLine}`)
        }
        return reply(`❌ Push failed:\n${res.output.slice(0, 400)}`)
    }

    // ── GitHub helper (shared across all github_* intents) ────────────────────
    const extractRepoName = (txt) => {
        const t2 = txt.trim()
        // IMPORTANT: "name it X" / "call it X" must come BEFORE "named?" / "called?"
        // otherwise the regex engine matches "name" alone and captures "it" as the repo name
        return (
            // "name it X" / "named it X" / "call it X"
            t2.match(/\b(?:name(?:d)?\s+it|call(?:ed)?\s+it|make\s+it|titled?)\s+["']?([\w.-]{2,})\b/i)?.[1] ||
            // "named X" / "called X" / "named 'X'"
            t2.match(/\b(?:named?|called?)\s+["']?([\w.-]{2,})["']?/i)?.[1] ||
            // "repo X" or "repository X" at the end
            t2.match(/\b(?:repo|repository|project)\s+(?:called?|named?)?\s*["']?([\w.-]{2,})["']?/i)?.[1] ||
            // quoted names
            t2.match(/["']([\w.-]{2,})["']/)?.[1] ||
            // "create repo X" — word after repo/project with no qualifier
            t2.match(/\b(?:repo|repository|project)\s+([\w.-]{2,})\s*$/i)?.[1] ||
            // last word as fallback (only if 3+ chars to avoid "it", "a", etc.)
            t2.match(/\b([a-z][\w.-]{2,40})\s*$/i)?.[1] ||
            null
        )
    }

    // ── GitHub: list repos ────────────────────────────────────────────────────
    if (intent === 'github_list_repos') {
        await react(conn, m, '🐙')
        const res = await listRepos()
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        if (!res.length) return reply(`You have no repositories yet. Say "create a repo named X" to make one.`)
        const lines = res.map((r, i) => `${i + 1}. ${r.private ? '🔒' : '🌐'} *${r.name}*${r.language ? ` _(${r.language})_` : ''}${r.description ? `\n   ${r.description}` : ''}\n   ${r.url}`).join('\n\n')
        await react(conn, m, '✅')
        return reply(`🐙 *Your GitHub Repositories (${res.length})*\n\n${lines}`)
    }

    // ── GitHub: create repo ───────────────────────────────────────────────────
    if (intent === 'github_create_repo') {
        await react(conn, m, '🐙')
        const name = extractRepoName(text)
        if (!name) return reply(`❌ Tell me the repo name. E.g: "create a repo called my-project" or "make a private repo named bera-tools"`)
        const isPrivate = /private/i.test(text)
        const descMatch = text.match(/desc(?:ription)?\s+["']?([^"'\n]+)["']?/i)
        const description = descMatch?.[1]?.trim() || ''
        await reply(`🔧 Creating ${isPrivate ? 'private' : 'public'} repo *${name}*...`)
        const res = await createRepo(name, isPrivate, description)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        await react(conn, m, '✅')
        return reply(`✅ *Repo Created!*\n\n🐙 *${res.full_name}*\n${isPrivate ? '🔒 Private' : '🌐 Public'}\n🔗 ${res.html_url}\n\nTell me to add files, scaffold a project, or create a branch!`)
    }

    // ── GitHub: scaffold + push a full project ────────────────────────────────
    if (intent === 'github_create_project') {
        await react(conn, m, '⚙️')
        const name = extractRepoName(text)
        if (!name) return reply(`❌ Tell me the project name. E.g: "build an Express project called my-api on GitHub"`)
        const type = detectProjectType(text)
        const template = PROJECT_TEMPLATES[type]
        const isPrivate = /private/i.test(text)
        await reply(`⚙️ *Scaffolding ${template.label} project: ${name}*\n\nStep 1: Creating GitHub repo...`)
        const repo = await createRepo(name, isPrivate, `${template.label} project — created by Bera AI`)
        if (repo.error) return reply(`❌ Could not create repo: ${repo.error}`)
        const owner = repo.owner?.login || await getOwner()
        if (!owner) return reply(`❌ Could not determine GitHub username.`)
        await reply(`✅ Repo created. Step 2: Pushing ${template.files(name).length} files...`)
        const files = template.files(name)
        const results = await pushMultipleFiles(owner, name, files)
        const ok    = results.filter(r => r.ok)
        const errs  = results.filter(r => !r.ok)
        await react(conn, m, errs.length === 0 ? '✅' : '⚠️')
        const fileList = ok.map(r => `  ✅ \`${r.path}\``).join('\n') + (errs.length ? '\n' + errs.map(r => `  ❌ \`${r.path}\`: ${r.error}`).join('\n') : '')
        return reply(
            `🚀 *${name} is live on GitHub!*\n\n` +
            `📦 Type: ${template.label}\n` +
            `🔗 ${repo.html_url}\n` +
            `${isPrivate ? '🔒 Private' : '🌐 Public'}\n\n` +
            `📁 *Files pushed:*\n${fileList}\n\n` +
            `Clone with:\n\`git clone ${repo.clone_url}\``
        )
    }

    // ── GitHub: push / add a file ─────────────────────────────────────────────
    if (intent === 'github_push_file') {
        await react(conn, m, '📤')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const repoMatch = text.match(/\b(?:to|into|repo|repository)\s+["']?([\w.-]+)["']?/i)
        const pathMatch = text.match(/(?:as|named?|file\s+name|path)\s+["']?([\w./-]+)["']?/i)
        const msgMatch  = text.match(/(?:commit\s+message|message)\s+["']?([^"'\n]+)["']?/i)
        if (!repoMatch) return reply(`❌ Tell me which repo. E.g: "add this file to my-project" and quote the file content`)
        if (!quoted) return reply(`❌ Quote the file content you want to push, then say "push this to [repo-name]"`)
        const repoName  = repoMatch[1]
        const filePath  = pathMatch?.[1] || 'file.txt'
        const commitMsg = msgMatch?.[1] || `Add ${filePath} via Bera AI`
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username. Is your token set?`)
        await reply(`📤 Pushing \`${filePath}\` to *${owner}/${repoName}*...`)
        const res = await upsertFile(owner, repoName, filePath, quoted, commitMsg)
        if (res.error) return reply(`❌ Push failed: ${res.error}`)
        await react(conn, m, '✅')
        return reply(`✅ *Pushed!*\n\n📄 \`${filePath}\`\n🐙 *${owner}/${repoName}*\n🔗 ${res.content?.html_url || 'https://github.com/' + owner + '/' + repoName}`)
    }

    // ── GitHub: delete repo ───────────────────────────────────────────────────
    if (intent === 'github_delete_repo') {
        await react(conn, m, '🗑️')
        const name = extractRepoName(text)
        if (!name) return reply(`❌ Which repo? E.g: "delete the repo named old-project"`)
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        await reply(`⚠️ Deleting *${owner}/${name}*... this cannot be undone.`)
        const res = await deleteRepo(owner, name)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        await react(conn, m, '✅')
        return reply(`✅ Repo *${name}* has been permanently deleted.`)
    }

    // ── GitHub: repo info ─────────────────────────────────────────────────────
    if (intent === 'github_repo_info') {
        await react(conn, m, '🔍')
        const name = extractRepoName(text)
        if (!name) return reply(`❌ Which repo? E.g: "info on my bera-ai repo"`)
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        const res = await getRepo(owner, name)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        await react(conn, m, '✅')
        return reply(
            `🐙 *${res.full_name}*\n\n` +
            `📝 ${res.description || 'No description'}\n` +
            `${res.private ? '🔒 Private' : '🌐 Public'}\n` +
            `⭐ Stars: ${res.stargazers_count} | 🍴 Forks: ${res.forks_count}\n` +
            `💬 Issues: ${res.open_issues_count} open\n` +
            `🌿 Default branch: ${res.default_branch}\n` +
            `📦 Language: ${res.language || 'Unknown'}\n` +
            `📅 Created: ${new Date(res.created_at).toDateString()}\n` +
            `🔄 Updated: ${new Date(res.updated_at).toDateString()}\n` +
            `🔗 ${res.html_url}`
        )
    }

    // ── GitHub: list files in repo ────────────────────────────────────────────
    if (intent === 'github_list_files') {
        await react(conn, m, '📁')
        const name  = extractRepoName(text)
        const pathM = text.match(/(?:in|inside|folder|path)\s+["']?([\w/./-]+)["']?/i)
        const filePath = pathM?.[1] && !/^(repo|the|my|a)$/i.test(pathM[1]) ? pathM[1] : ''
        if (!name) return reply(`❌ Which repo? E.g: "list files in my-project"`)
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        const res = await ghListFiles(owner, name, filePath)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        if (!Array.isArray(res)) return reply(`❌ Unexpected response from GitHub.`)
        const dirs  = res.filter(f => f.type === 'dir').map(f => `📁 ${f.name}/`)
        const files = res.filter(f => f.type === 'file').map(f => `📄 ${f.name}`)
        const all   = [...dirs, ...files]
        await react(conn, m, '✅')
        return reply(`📁 *${owner}/${name}${filePath ? '/' + filePath : ''}* (${all.length} items)\n\n${all.join('\n')}`)
    }

    // ── GitHub: create issue ──────────────────────────────────────────────────
    if (intent === 'github_create_issue') {
        await react(conn, m, '🐛')
        const repoMatch = text.match(/\b(?:on|in|for|repo)\s+["']?([\w.-]+)["']?/i)
        const titleMatch = text.match(/(?:title|about|saying|issue)\s+["']?([^"'\n]{5,100})["']?/i) ||
                           text.match(/(?:create|open|add|raise)\s+(?:an?\s+)?(?:issue|bug|ticket)\s+(.+)/i)
        if (!repoMatch) return reply(`❌ Which repo? E.g: "create an issue on my-project titled Fix login bug"`)
        if (!titleMatch) return reply(`❌ What's the issue about? E.g: "create issue on my-api titled User login fails"`)
        const repoName = repoMatch[1]
        const title    = titleMatch[1]?.trim()
        const bodyM    = text.match(/body\s+["']?([^"'\n]{10,})["']?/i)
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        const res = await createIssue(owner, repoName, title, bodyM?.[1] || '')
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        await react(conn, m, '✅')
        return reply(`✅ *Issue created!*\n\n🐛 #${res.number}: ${res.title}\n🐙 *${owner}/${repoName}*\n🔗 ${res.html_url}`)
    }

    // ── GitHub: fork repo ─────────────────────────────────────────────────────
    if (intent === 'github_fork') {
        await react(conn, m, '🍴')
        const urlMatch = text.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i)
        const nameM    = urlMatch ? null : extractRepoName(text)
        const ownerM   = text.match(/(?:from|by|of|user)\s+["']?([\w.-]+)["']?/i)
        if (!urlMatch && !nameM) return reply(`❌ Which repo to fork? E.g: "fork github.com/expressjs/express" or "fork express from expressjs"`)
        const srcOwner = urlMatch?.[1] || ownerM?.[1] || (await getOwner())
        const srcRepo  = urlMatch?.[2] || nameM
        await reply(`🍴 Forking *${srcOwner}/${srcRepo}*...`)
        const res = await forkRepo(srcOwner, srcRepo)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        await react(conn, m, '✅')
        return reply(`✅ *Forked!*\n\n🍴 *${res.full_name}*\n🔗 ${res.html_url}`)
    }

    // ── GitHub: list branches ─────────────────────────────────────────────────
    if (intent === 'github_branches') {
        await react(conn, m, '🌿')
        const name  = extractRepoName(text)
        if (!name) return reply(`❌ Which repo? E.g: "list branches of my-project"`)
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        const res = await listBranches(owner, name)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        const lines = res.map(b => `🌿 ${b.name}${b.protected ? ' 🔒' : ''}`).join('\n')
        await react(conn, m, '✅')
        return reply(`🌿 *Branches in ${owner}/${name}* (${res.length}):\n\n${lines}`)
    }

    // ── GitHub: create branch ─────────────────────────────────────────────────
    if (intent === 'github_create_branch') {
        await react(conn, m, '🌿')
        const repoM   = text.match(/\b(?:in|on|for|repo)\s+["']?([\w.-]+)["']?/i)
        const nameM   = text.match(/\b(?:branch\s+(?:named?|called?))\s+["']?([\w./-]+)["']?/i) ||
                        text.match(/\b(?:create|make|new)\s+(?:a\s+)?branch\s+["']?([\w./-]+)["']?/i)
        const fromM   = text.match(/\b(?:from|off)\s+["']?([\w./-]+)["']?/i)
        if (!repoM) return reply(`❌ Which repo? E.g: "create branch feature-login in my-project"`)
        if (!nameM) return reply(`❌ What should the branch be called? E.g: "create branch feature-auth in my-api"`)
        const repoName  = repoM[1]
        const branchName = nameM[1]
        const fromBranch = fromM?.[1] || 'main'
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        await reply(`🌿 Creating branch *${branchName}* from *${fromBranch}* in *${owner}/${repoName}*...`)
        const res = await createBranch(owner, repoName, branchName, fromBranch)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        await react(conn, m, '✅')
        return reply(`✅ *Branch created!*\n\n🌿 *${branchName}*\n📌 From: ${fromBranch}\n🐙 ${owner}/${repoName}`)
    }

    // ── GitHub: recent commits ────────────────────────────────────────────────
    if (intent === 'github_commits') {
        await react(conn, m, '📋')
        const name  = extractRepoName(text)
        if (!name) return reply(`❌ Which repo? E.g: "show commits on my-project"`)
        const owner = await getOwner()
        if (!owner) return reply(`❌ Could not get GitHub username.`)
        const res = await getCommits(owner, name, 5)
        if (res.error) return reply(`❌ GitHub: ${res.error}`)
        if (!Array.isArray(res)) return reply(`❌ Could not fetch commits.`)
        const lines = res.map((c, i) =>
            `${i + 1}. \`${c.sha.slice(0, 7)}\` — ${c.commit.message.split('\n')[0]}\n   👤 ${c.commit.author.name} · ${new Date(c.commit.author.date).toDateString()}`
        ).join('\n\n')
        await react(conn, m, '✅')
        return reply(`📋 *Recent commits in ${owner}/${name}:*\n\n${lines}`)
    }

    // ── GitHub: existing handler (catch-all) ──────────────────────────────────
    if (intent === 'github') {
        await react(conn, m, '🐙')
        const t = text.toLowerCase()
        if (/\b(list|show|my)\b.{0,10}\b(repo|repos)\b/.test(t)) {
            const res = await listRepos()
            if (res.error) return reply(`❌ GitHub: ${res.error}`)
            const lines = res.map(r => `${r.private ? '🔒' : '🌐'} *${r.name}* — ${r.url}`).join('\n')
            await react(conn, m, '✅')
            return reply(`*Your repos (${res.length}):*\n${lines}`)
        }
        if (/\b(create|make|new)\b.{0,10}\b(repo|repository)\b/.test(t)) {
            const name = extractRepoName(text)
            if (!name) return reply(`❌ Tell me the repo name. E.g: "create a repo name it my-project" or "create a repo named cloudtechs"`)
            const isPrivate = /private/.test(t)
            const res = await createRepo(name, isPrivate)
            if (res.error) return reply(`❌ GitHub: ${res.error}`)
            await react(conn, m, '✅')
            return reply(`✅ *Repo Created!*\n\n🐙 *${name}*\n${isPrivate ? '🔒 Private' : '🌐 Public'}\n🔗 ${res.html_url}`)
        }
        if (/\b(delete|remove)\b.{0,10}\b(repo|repository)\b/.test(t)) {
            const nameMatch = text.match(/(?:delete|remove|drop)\s+(?:a\s+)?(?:repo|repository|this)\s+["']?([a-zA-Z0-9_.-]+)["']?/i) ||
                text.match(/(?:name(?:d)?\s+it|named?|called?)\s+["']?([a-zA-Z0-9_.-]+)["']?/i)
            if (!nameMatch) return reply(`❌ Specify repo name.`)
            const ghUsername = process.env.GITHUB_USERNAME || (await ghUser().then(u => u.login).catch(() => null))
            if (!ghUsername) return reply(`❌ GitHub username not set.`)
            const res = await deleteRepo(ghUsername, nameMatch[1])
            if (res.error) return reply(`❌ ${res.error}`)
            await react(conn, m, '✅')
            return reply(`✅ Deleted \`${nameMatch[1]}\``)
        }
        const { isGitHubStatusQuery } = require('../Library/actions/command-intent')
        if (isGitHubStatusQuery(text)) {
            const github = require('../Library/actions/github')
            if (!github.getToken()) return reply('❌ GitHub is not connected: no token is configured. The owner can use .setghkey in a private chat.')
            const user = await github.getUser()
            if (!user?.login) return reply(`❌ GitHub authentication could not be verified${user?.error ? `: ${user.error}` : ''}. The owner can re-run .setghkey privately.`)
            await react(conn, m, '✅')
            return reply(`✅ GitHub authentication verified for *@${user.login}*. Repository access depends on the configured token permissions; this does not imply full account access.`)
        }
        if (/\b(access|reach|connect|have|got|can you|do you)\b/.test(t) ||
            /\b(github|repos?|repositories)\b/.test(t)) {
            const res = await listRepos().catch(error => ({ error: error.message }))
            if (res?.error) return reply(`❌ GitHub: ${res.error}`)
            if (!Array.isArray(res)) return reply('❌ GitHub did not return a repository list.')
            const lines = res.map(repo => `${repo.private ? '🔒' : '🌐'} *${repo.name}* — ${repo.url}`).join('\n')
            await react(conn, m, '✅')
            return reply(`✅ GitHub returned ${res.length} accessible repositories:\n${lines || '(No repositories found.)'}`)
        }
        await react(conn, m, '❌')
        return reply(`❌ Try: "list repos", "create repo <name>", "delete repo <name>"`)
    }

    if (intent === 'shell') {
        await react(conn, m, '💻')
        const cmd = text.replace(/^(run|execute|exec|terminal|bash|shell|command|cmd)\s+/i, '').trim()
        const res = await runShell(cmd)
        await react(conn, m, res.success ? '✅' : '❌')
        const out = res.output.length > 2000 ? res.output.slice(0, 2000) + '\n...(truncated)' : res.output
        return reply(`\`\`\`\n${out || '(no output)'}\n\`\`\``)
    }

    if (intent === 'search') {
        await react(conn, m, '🔍')
        const res = await webSearch(text)
        await react(conn, m, res.success ? '✅' : '❌')
        return reply(res.success ? res.result : `❌ Search failed: ${res.error}`)
    }

    // ── Server / VPS stats ────────────────────────────────────────────────────
    if (intent === 'server_stats') {
        await react(conn, m, '🖥️')
        const { richServerStats } = require('../Library/actions/beraai')
        const s = await richServerStats()
        const pm2lines = s.pm2.length
            ? s.pm2.map(p =>
                `${p.status === 'online' ? '🟢' : '🔴'} *${p.name}* — CPU: ${p.cpu} | MEM: ${p.memory} | ↺ ${p.restarts}`
            ).join('\n')
            : '_(PM2 not running on this host)_'
        await react(conn, m, '✅')
        return reply(
            `╭══〘 *🖥️ SERVER STATS* 〙═⊷\n` +
            `┃\n` +
            `┃ 💾 *Memory*\n` +
            `┃❍ Used: ${s.memory.used} / ${s.memory.total} (${s.memory.pct})\n` +
            `┃❍ Free: ${s.memory.free}\n` +
            `┃\n` +
            `┃ 💿 *Disk*\n` +
            `┃❍ Used: ${s.disk.used} / ${s.disk.total} (${s.disk.pct})\n` +
            `┃❍ Free: ${s.disk.free}\n` +
            `┃\n` +
            `┃ ⚡ *Load Average:* ${s.load}\n` +
            `┃ ⏱️ *Uptime:* ${s.uptime}\n` +
            `┃ 🔧 *CPUs:* ${s.cpus} core(s)\n` +
            `┃\n` +
            `┃ ⚙️ *PM2 Processes*\n` +
            `┃ ${pm2lines.replace(/\n/g, '\n┃ ')}\n` +
            `╰══════════════════⊷`
        )
    }

    // ── PM2 list ──────────────────────────────────────────────────────────────
    if (intent === 'pm2_list') {
        await react(conn, m, '⚙️')
        const { pm2List } = require('../Library/actions/beraai')
        const r = await pm2List()
        await react(conn, m, '✅')
        if (r.output && r.output.includes('PM2_NOT_FOUND')) {
            return reply(`⚙️ PM2 is not installed or not running on this host.\n\n_This BeraHost environment may not have PM2._`)
        }
        return reply(`╭══〘 *⚙️ PM2 PROCESSES* 〙═⊷\n\`\`\`\n${r.output.slice(0, 3000)}\n\`\`\`\n╰══════════════════⊷`)
    }

    // ── PM2 logs ──────────────────────────────────────────────────────────────
    if (intent === 'pm2_logs') {
        await react(conn, m, '📋')
        const { pm2Logs } = require('../Library/actions/beraai')
        const processName = text.match(/\b(?:logs?\s+(?:of|for)|of|for)\s+([\w.-]+)/i)?.[1] ||
                            text.match(/\b([\w.-]+)\s+(?:logs?|process)\b/i)?.[1]
        const linesMatch  = text.match(/(?:last\s+)?(\d+)\s+(?:lines?|logs?)/i)
        const lines       = linesMatch ? parseInt(linesMatch[1]) : 15
        if (!processName) {
            return reply(`📋 Which process? E.g: _"get me the last 15 logs of bera-ai"_`)
        }
        await reply(`📋 _Fetching last ${lines} lines of *${processName}* logs..._`)
        const r = await pm2Logs(processName, lines)
        await react(conn, m, '✅')
        return reply(
            `╭══〘 *📋 PM2 LOGS: ${processName}* 〙═⊷\n\`\`\`\n${(r.output || 'No logs found').slice(0, 3000)}\n\`\`\`\n╰══════════════════⊷`
        )
    }

    // ── PM2 restart ───────────────────────────────────────────────────────────
    if (intent === 'pm2_restart') {
        await react(conn, m, '🔄')
        const { pm2Restart } = require('../Library/actions/beraai')
        const processName = text.match(/\b(?:restart\s+(?:the\s+)?)([\w.-]+)/i)?.[1]
        if (!processName) return reply(`🔄 Which process? E.g: _"pm2 restart bera-ai"_`)
        await reply(`🔄 _Restarting *${processName}*..._`)
        const r = await pm2Restart(processName)
        await react(conn, m, r.success ? '✅' : '❌')
        return reply(`╭══〘 *🔄 PM2 RESTART* 〙═⊷\n\`\`\`\n${(r.output || 'Done').slice(0, 2000)}\n\`\`\`\n╰══════════════════⊷`)
    }

    // ── PM2 stop ──────────────────────────────────────────────────────────────
    if (intent === 'pm2_stop') {
        await react(conn, m, '🛑')
        const { pm2Stop } = require('../Library/actions/beraai')
        const processName = text.match(/\b(?:stop\s+(?:the\s+)?)([\w.-]+)/i)?.[1]
        if (!processName) return reply(`🛑 Which process? E.g: _"pm2 stop old-bot"_`)
        await reply(`🛑 _Stopping *${processName}*..._`)
        const r = await pm2Stop(processName)
        await react(conn, m, r.success ? '✅' : '❌')
        return reply(`╭══〘 *🛑 PM2 STOP* 〙═⊷\n\`\`\`\n${(r.output || 'Done').slice(0, 2000)}\n\`\`\`\n╰══════════════════⊷`)
    }

    // ── Bot stats ─────────────────────────────────────────────────────────────
    if (intent === 'bot_stats') {
        await react(conn, m, '🤖')
        const upSecs  = Math.floor(process.uptime())
        const days    = Math.floor(upSecs / 86400)
        const hrs     = Math.floor((upSecs % 86400) / 3600)
        const mins    = Math.floor((upSecs % 3600) / 60)
        const memMb   = (process.memoryUsage().rss / 1048576).toFixed(1)
        const heapMb  = (process.memoryUsage().heapUsed / 1048576).toFixed(1)
        await react(conn, m, '✅')
        return reply(
            `╭══〘 *🤖 BERA AI — BOT STATS* 〙═⊷\n` +
            `┃\n` +
            `┃ 🏷️ *Name:* ${config.botName}\n` +
            `┃ 👤 *Owner:* ${config.owner}\n` +
            `┃ ⚡ *Prefix:* ${global.db?.data?.settings?.prefix || config.prefix || '.'}\n` +
            `┃\n` +
            `┃ ⏱️ *Uptime:* ${days}d ${hrs}h ${mins}m\n` +
            `┃ 💾 *Memory (RSS):* ${memMb} MB\n` +
            `┃ 🔥 *Heap Used:* ${heapMb} MB\n` +
            `┃ 🟢 *Node.js:* ${process.version}\n` +
            `┃ 🐙 *GitHub:* bera-tech-ai/bera-ai\n` +
            `┃\n` +
            `┃ 🧠 *AI Engine:* Pollinations AI\n` +
            `┃    (openai → mistral → deepseek → llama)\n` +
            `┃ 🌍 *Platform:* WhatsApp Multi-Device\n` +
            `╰══════════════════⊷`
        )
    }

    // ── GROUP MANAGEMENT — natural language ───────────────────────────────────
    // All group actions require Bera to be an admin. Owner can always trigger.
    const isGroup  = m.chat?.endsWith('@g.us')
    const getBotJid = () => (conn.user?.id || '').replace(/:[0-9]+@/, '@')
    const getGroupMeta = async () => { try { return await conn.groupMetadata(m.chat) } catch { return null } }
    const botIsAdmin = async () => {
        const meta = await getGroupMeta()
        if (!meta) return false
        const me = getBotJid()
        const p = meta.participants.find(x => x.id === me)
        return p?.admin === 'admin' || p?.admin === 'superadmin'
    }
    const senderIsAdmin = async () => {
        if (sender === `${config.owner.replace(/\D/g, '')}@s.whatsapp.net`) return true
        const meta = await getGroupMeta()
        if (!meta) return false
        const p = meta.participants.find(x => x.id === sender)
        return p?.admin === 'admin' || p?.admin === 'superadmin'
    }
    const getMentionedOrQuotedJid = () => {
        if (m.quoted?.sender) return m.quoted.sender
        const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
        if (mentions.length) return mentions[0]
        const numMatch = text.match(/\b(\d{7,15})\b/)
        if (numMatch) return numMatch[1] + '@s.whatsapp.net'
        return null
    }

    if (intent === 'group_kick') {
        if (!isGroup) return reply(`❌ This command only works in groups.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only group admins can kick members.`)
        if (!await botIsAdmin()) return reply(`❌ Make me an admin first so I can kick members.`)
        const target = getMentionedOrQuotedJid()
        if (!target) return reply(`❌ Who should I kick? Mention or quote the person.`)
        await react(conn, m, '⏳')
        try {
            await conn.groupParticipantsUpdate(m.chat, [target], 'remove')
            await react(conn, m, '✅')
            return reply(`✅ Kicked @${target.split('@')[0]} from the group.`, { mentions: [target] })
        } catch (e) { await react(conn, m, '❌'); return reply(`❌ Failed: ${e.message}`) }
    }

    if (intent === 'group_add') {
        if (!isGroup) return reply(`❌ This command only works in groups.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only group admins can add members.`)
        if (!await botIsAdmin()) return reply(`❌ Make me an admin first so I can add members.`)
        const numMatch = text.match(/\b(\d{7,15})\b/)
        if (!numMatch) return reply(`❌ Provide a phone number. E.g: _"Bera add 254712345678"_`)
        const jid = numMatch[1] + '@s.whatsapp.net'
        await react(conn, m, '⏳')
        try {
            await conn.groupParticipantsUpdate(m.chat, [jid], 'add')
            await react(conn, m, '✅')
            return reply(`✅ Added ${numMatch[1]} to the group.`)
        } catch (e) { await react(conn, m, '❌'); return reply(`❌ Failed: ${e.message}`) }
    }

    if (intent === 'group_promote') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can promote members.`)
        if (!await botIsAdmin()) return reply(`❌ Make me an admin first.`)
        const target = getMentionedOrQuotedJid()
        if (!target) return reply(`❌ Who should I promote? Mention or quote them.`)
        await react(conn, m, '⏳')
        try {
            await conn.groupParticipantsUpdate(m.chat, [target], 'promote')
            await react(conn, m, '✅')
            return reply(`✅ @${target.split('@')[0]} is now an admin 👑`, { mentions: [target] })
        } catch (e) { await react(conn, m, '❌'); return reply(`❌ Failed: ${e.message}`) }
    }

    if (intent === 'group_demote') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can demote members.`)
        if (!await botIsAdmin()) return reply(`❌ Make me an admin first.`)
        const target = getMentionedOrQuotedJid()
        if (!target) return reply(`❌ Who should I demote? Mention or quote them.`)
        await react(conn, m, '⏳')
        try {
            await conn.groupParticipantsUpdate(m.chat, [target], 'demote')
            await react(conn, m, '✅')
            return reply(`✅ @${target.split('@')[0]} has been removed from admin.`)
        } catch (e) { await react(conn, m, '❌'); return reply(`❌ Failed: ${e.message}`) }
    }

    if (intent === 'group_mute') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can mute the group.`)
        if (!await botIsAdmin()) return reply(`❌ Make me an admin first.`)
        try {
            await conn.groupSettingUpdate(m.chat, 'announcement')
            return reply(`🔇 Group muted — only admins can send messages now.`)
        } catch (e) { return reply(`❌ ${e.message}`) }
    }

    if (intent === 'group_unmute') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can unmute the group.`)
        if (!await botIsAdmin()) return reply(`❌ Make me an admin first.`)
        try {
            await conn.groupSettingUpdate(m.chat, 'not_announcement')
            return reply(`🔊 Group opened — everyone can send messages.`)
        } catch (e) { return reply(`❌ ${e.message}`) }
    }

    if (intent === 'group_link') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can get the group link.`)
        try {
            const code = await conn.groupInviteCode(m.chat)
            return reply(`🔗 *Group Invite Link:*\nhttps://chat.whatsapp.com/${code}`)
        } catch (e) { return reply(`❌ ${e.message}`) }
    }

    if (intent === 'group_tagall') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can tag all members.`)
        const meta = await getGroupMeta()
        if (!meta) return reply(`❌ Could not fetch group info.`)
        const members = meta.participants.map(p => p.id)
        const mentions = members
        const text2 = `📢 *Attention everyone!*\n${members.map(j => `@${j.split('@')[0]}`).join(' ')}`
        return conn.sendMessage(m.chat, { text: text2, mentions })
    }

    if (intent === 'group_admins') {
        if (!isGroup) return reply(`❌ Groups only.`)
        const meta = await getGroupMeta()
        if (!meta) return reply(`❌ Could not fetch group info.`)
        const admins = meta.participants.filter(p => p.admin)
        if (!admins.length) return reply(`ℹ️ No admins found in this group.`)
        const list = admins.map(p => `• @${p.id.split('@')[0]} (${p.admin})`).join('\n')
        return reply(`👑 *Group Admins (${admins.length}):*\n\n${list}`, { mentions: admins.map(p => p.id) })
    }

    if (intent === 'group_info') {
        if (!isGroup) return reply(`❌ Groups only.`)
        const meta = await getGroupMeta()
        if (!meta) return reply(`❌ Could not fetch group info.`)
        const admins  = meta.participants.filter(p => p.admin).length
        const members = meta.participants.length
        const created = meta.creation ? new Date(meta.creation * 1000).toDateString() : '?'
        return reply(
            `╭══〘 *👥 GROUP INFO* 〙═⊷\n` +
            `┃ 📛 *Name:* ${meta.subject}\n` +
            `┃ 👥 *Members:* ${members}\n` +
            `┃ 👑 *Admins:* ${admins}\n` +
            `┃ 📅 *Created:* ${created}\n` +
            `┃ 📝 *Desc:* ${(meta.desc || 'None').slice(0, 100)}\n` +
            `╰══════════════════⊷`
        )
    }

    if (intent === 'group_warn') {
        if (!isGroup) return reply(`❌ Groups only.`)
        if (!await senderIsAdmin()) return reply(`⛔ Only admins can warn members.`)
        const target = getMentionedOrQuotedJid()
        if (!target) return reply(`❌ Who should I warn? Mention or quote them.`)
        const reason = text.replace(/bera\s*(warn\s*)?/i, '').replace(/@\S+/g, '').trim() || 'No reason given'
        return reply(
            `⚠️ *WARNING*\n\n@${target.split('@')[0]} has been warned.\n📝 Reason: ${reason}\n\n_3 warnings = kick._`,
            { mentions: [target] }
        )
    }

    // ── Voice note transcription (explicit, quoted) ───────────────────────────
    // Triggered by: quoting a voice note and saying "bera transcribe this"
    //           or: .transcribe command while quoting a voice note
    if (intent === 'transcribe') {
        await react(conn, m, '🎙️')

        // Check for a quoted voice note
        const qType = m.quoted?.mtype || ''
        const isVoiceQuote = qType === 'audioMessage' || qType === 'pttMessage' ||
                             (m.quoted?.mimetype && /audio/.test(m.quoted.mimetype))

        if (!m.quoted || !isVoiceQuote) {
            return reply(
                `🎙️ *Voice Transcription*\n\n` +
                `To transcribe a voice note:\n` +
                `1. Find the voice note in the chat\n` +
                `2. Quote (reply to) it\n` +
                `3. Say: *bera transcribe this*\n` +
                `   or use: *.transcribe*\n\n` +
                `_Tip: you can also just send me a voice note directly — in PMs I listen automatically, and in groups I listen to the owner's voice notes._`
            )
        }

        await reply(`🎙️ _Downloading and transcribing voice note..._`)

        let audioBuf
        try {
            const quotedMsg = {
                key: m.quoted.key,
                message: m.quoted.message
            }
            audioBuf = await conn.downloadMediaMessage(quotedMsg)
        } catch {
            audioBuf = null
        }

        if (!audioBuf || audioBuf.length < 100) {
            await react(conn, m, '❌')
            return reply(`❌ Couldn't download the voice note. Try again.`)
        }

        const { transcribeAudio } = require('../Library/actions/beraai')
        const result = await transcribeAudio(audioBuf)

        if (!result.success || !result.text) {
            await react(conn, m, '❌')
            return reply(
                `❌ *Transcription failed*\n\n` +
                `The voice transcription service is currently unavailable.\n` +
                `Try again in a moment.`
            )
        }

        await react(conn, m, '✅')
        const transcribed = result.text.trim()

        // Also ask AI if the user wants analysis
        const wantsAnalysis = /\b(analyze|analyse|summarize|respond|reply|answer|what|explain|tell me)\b/i.test(text)
        if (wantsAnalysis) {
            const { nickAi } = require('../Library/lib/bera')
            const history = getUserHistory(sender)
            let aiReply
            try {
                aiReply = await nickAi(`The user sent a voice note that said: "${transcribed}". Respond to what they said.`, history)
            } catch { aiReply = null }

            if (aiReply) {
                history.push({ role: 'user', content: `[voice] ${transcribed}` })
                history.push({ role: 'assistant', content: aiReply })
                await saveHistory(sender, history)
                return reply(`🎙️ *Transcribed:*\n_"${transcribed}"_\n\n${aiReply}`)
            }
        }

        return reply(`🎙️ *Transcribed:*\n\n_"${transcribed}"_`)
    }

    if (intent === 'translate') {
        await react(conn, m, '🌐')
        const langMatch = text.match(/\bto\s+(\w+)$/i) || text.match(/\bin\s+(\w+)$/i) || text.match(/\binto\s+(\w+)$/i)
        const lang = langMatch?.[1] || 'English'
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const content = quoted || text.replace(/\b(translate|translation|to|into|in)\s+\w+\b/gi, '').trim()
        if (!content) return reply(`❌ Nothing to translate. Send text or quote a message and say "translate to French"`)
        const res = await translate(content, lang)
        await react(conn, m, res.success ? '✅' : '❌')
        if (!res.success) return reply(`❌ Translation failed: ${res.error}`)
        return reply(`🌐 *Translated to ${res.to}:*\n\n${res.result}`)
    }

    if (intent === 'download') {
        await react(conn, m, '⬇️')
        const urlMatch = text.match(/https?:\/\/\S+/)
        const url = urlMatch?.[0]
        if (!url) return reply(`❌ Include the video link in your message.\nExample: download this tiktok https://tiktok.com/...`)
        const res = await download(url)
        await react(conn, m, res.success ? '✅' : '❌')
        if (!res.success) return reply(`❌ ${res.error}`)
        const caption = `${res.platform} · ${res.title || ''}${res.author ? ` · @${res.author}` : ''}`.trim()
        return conn.sendMessage(m.chat, {
            video: { url: res.videoUrl },
            caption,
            mimetype: 'video/mp4'
        }, { quoted: m })
    }

    if (intent === 'file_read') {
        await react(conn, m, '📄')
        const pathMatch = text.match(/(?:read|cat|view|show|open|display)?\s*["']?([^\s"']+\.\w+)["']?/i)
        if (!pathMatch) return reply(`❌ Specify a file path. E.g: "read index.js"`)
        const res = readFile(pathMatch[1])
        await react(conn, m, res.success ? '✅' : '❌')
        if (!res.success) return reply(`❌ ${res.error}`)
        const lines = res.content.split('\n').length
        const preview = res.content.length > 3000 ? res.content.slice(0, 3000) + '\n...(truncated)' : res.content
        return reply(`📄 *${pathMatch[1]}* (${lines} lines)\n\`\`\`\n${preview}\n\`\`\``)
    }

    if (intent === 'file_write') {
        await react(conn, m, '✍️')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const pathMatch = text.match(/(?:create|write|make|save|edit|update|modify)\s+(?:file\s+)?["']?([^\s"']+\.\w+)["']?/i)
        if (!pathMatch) return reply(`❌ Specify filename. E.g: "create file hello.js"\n\nThen quote the content to write.`)
        const content = quoted || text.replace(/(?:create|write|make|save|edit|update|modify)\s+(?:file\s+)?["']?[^\s"']+\.\w+["']?\s*/i, '').trim()
        if (!content) return reply(`❌ No content provided. Quote a message with the content to write.`)
        const res = writeFile(pathMatch[1], content)
        await react(conn, m, res.success ? '✅' : '❌')
        if (!res.success) return reply(`❌ ${res.error}`)
        return reply(`✅ File written: \`${pathMatch[1]}\` (${res.size} bytes)`)
    }

    if (intent === 'file_list') {
        await react(conn, m, '📁')
        const dirMatch = text.match(/(?:in|inside|of|from|at)?\s+["']?([^\s"']+)["']?\s*$/)
        const dir = dirMatch && dirMatch[1] !== 'files' && dirMatch[1] !== 'workspace' ? dirMatch[1] : ''
        const res = listFiles(dir)
        await react(conn, m, res.success ? '✅' : '❌')
        if (!res.success) return reply(`❌ ${res.error}`)
        if (!res.items.length) return reply(`📁 Empty directory: \`${dir || 'workspace'}\``)
        const lines = res.items.map(i =>
            `${i.type === 'dir' ? '📁' : '📄'} ${i.name}${i.type === 'file' ? ` (${i.size}b)` : ''}`
        ).join('\n')
        return reply(`📁 *${dir || 'workspace'}/* (${res.items.length} items)\n\n${lines}`)
    }

    if (intent === 'js_eval') {
        await react(conn, m, '⚙️')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const code = quoted ||
            text.replace(/^(eval|evaluate|run|execute)\s+(this\s+)?(javascript|js|code|script|node|snippet)?\s*/i, '').trim()
        if (!code) return reply(`❌ No code provided. Quote a message containing JavaScript code.`)
        const res = await evalJS(code)
        await react(conn, m, res.success ? '✅' : '❌')
        const out = res.output.length > 2000 ? res.output.slice(0, 2000) + '\n...(truncated)' : res.output
        return reply(`${res.success ? '✅' : '❌'} *JS Result:*\n\`\`\`\n${out}\n\`\`\``)
    }

    // ── Run / execute quoted code ─────────────────────────────────────────────
    if (intent === 'code_run') {
        await react(conn, m, '▶️')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const inline = text.replace(/^(run|execute|exec)\s+(this|the|my|this\s+code|the\s+code|this\s+script|it)\b\s*/i, '').trim()
        const code = quoted || inline
        if (!code || code.length < 3) return reply(`❌ Quote the code you want me to run, then say "run this".`)

        // Detect language
        const langMatch = code.match(/^#!.*?(python|bash|sh)\b/i) || text.match(/\b(python|bash|shell)\b/i)
        const lang = langMatch?.[1]?.toLowerCase()

        if (lang === 'python' || lang === 'py') {
            const { writeFileSync, unlinkSync } = require('fs')
            const { exec } = require('child_process')
            const os = require('os'), path = require('path')
            const tmpFile = path.join(os.tmpdir(), `bera_run_${Date.now()}.py`)
            writeFileSync(tmpFile, code, 'utf8')
            await reply(`🐍 Running Python code...`)
            await new Promise(resolve => {
                exec(`python3 "${tmpFile}"`, { timeout: 15000, maxBuffer: 512 * 1024 }, async (err, stdout, stderr) => {
                    unlinkSync(tmpFile)
                    const out = (stdout || '').trim()
                    const errOut = (stderr || '').trim()
                    const success = !err && !errOut
                    await react(conn, m, success ? '✅' : '❌')
                    const result = out || errOut || '(no output)'
                    const truncated = result.length > 2000 ? result.slice(0, 2000) + '\n...(truncated)' : result
                    await reply(`${success ? '✅' : '❌'} *Python Output:*\n\`\`\`\n${truncated}\n\`\`\``)
                    resolve()
                })
            })
            return
        }

        // Default: JavaScript
        const res = await evalJS(code)
        await react(conn, m, res.success ? '✅' : '❌')
        const out = (res.output || '').length > 2000 ? res.output.slice(0, 2000) + '\n...(truncated)' : res.output
        return reply(`${res.success ? '✅' : '❌'} *Output:*\n\`\`\`\n${out || '(no output)'}\n\`\`\``)
    }

    // ── Validate / check code for errors ─────────────────────────────────────
    if (intent === 'code_validate') {
        await react(conn, m, '🔍')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const code = quoted || text.replace(/\b(check|validate|syntax\s+check|any\s+errors?\s+in|is\s+(this\s+)?code\s+(correct|valid|right|ok))\b/gi, '').trim()
        if (!code || code.length < 5) return reply(`❌ Quote the code you want me to check, then say "check this code".`)

        await reply(`🔍 Checking your code for errors...`)
        const fakeResponse = `\`\`\`javascript\n${code}\n\`\`\``
        const result = await validateAndFixCode(fakeResponse)

        if (result.errors.length === 0) {
            await react(conn, m, '✅')
            return reply(`✅ *Code looks clean!*\n\nNo syntax errors found. Your code is valid ${result.errors.length === 0 ? '🎉' : ''}`)
        }

        await react(conn, m, result.fixed ? '🔧' : '❌')
        const errList = result.errors.map(e => `• [${e.lang}] ${e.error}`).join('\n')
        if (result.fixed) {
            const fixedCode = result.response.match(/```[\w]*\n?([\s\S]+?)```/)?.[1]?.trim() || ''
            return reply(`🔧 *Found and auto-fixed errors:*\n\n${errList}\n\n*Fixed code:*\n\`\`\`\n${fixedCode}\n\`\`\``)
        }
        return reply(`❌ *Errors found:*\n\n${errList}\n\nSend me the error and I'll help fix it!`)
    }

    // ── Build a complete full project ─────────────────────────────────────────
    if (intent === 'code_build') {
        await react(conn, m, '🏗️')
        const task = text.replace(/\b(build|create|write|make|generate|a|an|the)\b/gi, '').trim() || text
        await reply(`🏗️ *Building your project...*\n\n_"${task}"_\n\nAnalyzing requirements and generating complete code...`)

        const buildPrompt = `You are a senior full-stack developer. Build a COMPLETE, PRODUCTION-READY ${task}.

Requirements:
- ALL files needed (entry point, config, routes, models, etc.)
- Every function fully implemented — NO placeholders
- Error handling in every async operation
- Clear comments
- Setup instructions at the end

Format: show each file as a separate code block with filename as a comment at the top.
Start immediately with the code — no lengthy intro.`

        try {
            const { generateAdvancedReply } = require('../Library/actions/beraai')
            const r = await generateAdvancedReply(buildPrompt, m.chat + '_build', conn, m)
            if (r.success && r.reply) {
                const validated = await validateAndFixCode(r.reply, task)
                await react(conn, m, validated.errors.length ? '⚠️' : '✅')
                const prefix = validated.fixed
                    ? `🔧 _Auto-fixed ${validated.errors.length} syntax error(s) before sending_\n\n`
                    : (validated.errors.length ? `⚠️ _Note: ${validated.errors.map(e=>e.error.slice(0,60)).join('; ')}_\n\n` : '')
                return reply(`🏗️ *Project Built!*\n\n${prefix}${validated.response}`)
            }
        } catch {}
        await react(conn, m, '❌')
        return reply(`❌ Could not build the project. Try being more specific: "build a complete Express REST API with user auth"`)
    }

    // ── Explain / analyze code ────────────────────────────────────────────────
    if (intent === 'code_explain') {
        await react(conn, m, '🧠')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const code = quoted || text.replace(/\b(explain|analyze|analyse|what\s+does\s+this\s+(code|script|function)\s+do|walk\s+(me\s+)?through)\b/gi, '').trim()
        if (!code || code.length < 5) return reply(`❌ Quote the code you want explained, then say "explain this code".`)

        await reply(`🧠 Analyzing your code...`)
        const prompt = `You are a senior software engineer. Analyze and explain this code comprehensively:\n\n\`\`\`\n${code}\n\`\`\`\n\nProvide:\n1. *What it does* — 1-2 sentence summary\n2. *How it works* — step-by-step walkthrough\n3. *Key concepts* — patterns/algorithms/libraries used\n4. *Potential issues* — bugs, edge cases, performance concerns\n5. *Improvements* — how you'd make it better\n\nBe thorough but concise. Use WhatsApp formatting (*bold*, _italic_).`

        try {
            const { generateAdvancedReply } = require('../Library/actions/beraai')
            const r = await generateAdvancedReply(prompt, m.chat + '_explain', conn, m)
            if (r.success && r.reply) {
                await react(conn, m, '✅')
                return reply(`🧠 *Code Analysis:*\n\n${r.reply}`)
            }
        } catch {}
        await react(conn, m, '❌')
        return reply(`❌ Could not analyze the code. Try quoting a message with code first.`)
    }

    if (intent === 'list_tools') {
        await react(conn, m, '🛠️')
        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'list_tools' }, m.chat, conn, m)
        return reply(result)
    }

    if (intent === 'agent') {
        await react(conn, m, '🤖')
        const task = text.replace(/\b(agent|automate|plan and execute|do the following|step by step)\b/gi, '').trim() || text
        if (!task || task.length < 5) return reply(`❌ Describe what you want me to do. E.g: "agent: create a folder called projects with files index.js and README.md"`)

        const { parseMovieLookupTitle, isGitHubStatusQuery } = require('../Library/actions/command-intent')
        const { executeStep } = require('../Library/actions/agent')
        if (isGitHubStatusQuery(task)) {
            const checked = await executeStep({ action: 'github_manage', args: { action: 'whoami' }, desc: 'Verify GitHub authentication' }, conn, m.chat, m, { userId: sender })
            await react(conn, m, checked.success ? '✅' : '❌')
            return reply(checked.output || 'GitHub status could not be verified.')
        }
        const movieTitle = parseMovieLookupTitle(task)
        if (movieTitle) {
            const result = await executeStep({ action: 'run_bot_command', args: { command: 'tvshow', args: movieTitle }, desc: `Look up movie: ${movieTitle}` }, conn, m.chat, m, { userId: sender })
            await react(conn, m, result.success ? '✅' : '❌')
            return reply(result.output || 'The movie command returned no result.')
        }

        // Workspace path for this user so created files persist
        const wsDir = getUserWorkspace(sender)

        // Execute silently — no plan narration, no step-by-step, just the result
        react(conn, m, '🔄')
        conn.sendPresenceUpdate('composing', m.chat).catch(() => {})

        const plan = await planTask(task)
        if (!plan.success) {
            await react(conn, m, '❌')
            return reply(`❌ Could not plan: ${plan.error}`)
        }

        const steps = (plan.plan?.steps || plan.steps || [])

        const results = await runAgentParallel(steps, conn, m.chat, m,
            { userId: sender },
            (stepResult) => {
                if (stepResult._media === 'image' && stepResult._url) {
                    conn.sendMessage(m.chat, { image: { url: stepResult._url }, caption: stepResult.desc }, { quoted: m }).catch(() => {})
                } else if (stepResult._media === 'audio' && stepResult._url) {
                    conn.sendMessage(m.chat, { audio: { url: stepResult._url }, mimetype: 'audio/mpeg', ptt: false }, { quoted: m }).catch(() => {})
                }
            }
        )

        const ok = results.filter(r => r.success).length
        const summary = await summarizeResults(task, results)
        await react(conn, m, ok === results.length ? '✅' : ok > 0 ? '⚠️' : '❌')
        return reply(summary || `✅ Done! (${ok}/${results.length} steps succeeded)`)
    }

    if (intent === 'workspace_cmd') {
        await react(conn, m, '📁')
        const t = text.toLowerCase()

        // list workspace
        if (/\b(list|ls|show|contents?|files?|what.{0,10}in)\b/.test(t) || /^(my workspace|workspace)$/.test(t)) {
            const r = listWorkspace(sender)
            await react(conn, m, '✅')
            return reply(r.output)
        }

        // workspace info
        if (/\b(info|size|about)\b/.test(t)) {
            const r = workspaceInfo(sender)
            await react(conn, m, '✅')
            return reply(r.output)
        }

        // create folder in workspace — regex handles: 'named X', 'called X', bare 'folder X'
        const mkMatch = text.match(/\b(?:create|make|mkdir)\b.{0,30}(?:folder|dir(?:ectory)?)\s+(?:(?:named?|called?)\s+)?["']?(\S+?)["']?(?=\s|$)/i)
        if (mkMatch) {
            const r = mkdirWorkspace(sender, mkMatch[1])
            await react(conn, m, r.success ? '✅' : '❌')
            return reply(r.output)
        }

        // write file in workspace
        const writeMatch = text.match(/\b(?:create|write|save|make)\b.{0,20}file\b.{0,30}["\s](\S+)/i)
        if (writeMatch) {
            const r = writeWorkspaceFile(sender, writeMatch[1], '')
            await react(conn, m, r.success ? '✅' : '❌')
            return reply(r.output)
        }

        // read file from workspace
        const readMatch = text.match(/\b(?:read|show|cat|open)\b.{0,20}["\s](\S+\.\w+)/i)
        if (readMatch) {
            const r = readWorkspaceFile(sender, readMatch[1])
            await react(conn, m, r.success ? '✅' : '❌')
            return reply(r.success ? `📄 *${readMatch[1]}*\n\`\`\`\n${r.output}\n\`\`\`` : r.output)
        }

        // default: list
        const r = listWorkspace(sender)
        await react(conn, m, '✅')
        return reply(r.output)
    }

    // ── Create folder in workspace ─────────────────────────────────────────────
    if (intent === 'mkdir_workspace') {
        await react(conn, m, '📁')
        const nameMatch = text.match(/\b(?:create|make|mkdir)\b.{0,40}\b(?:folder|directory|dir)\b\s+(?:(?:named?|called?)\s+)?["']?([^\s"']+)["']?/i)
            || text.match(/\b(?:folder|directory|dir)\b\s+(?:named?|called?)?\s*["']?([^\s"']+)["']?/i)
        if (!nameMatch || !nameMatch[1]) return reply(`❌ Please specify a folder name.\nExample: _create a folder named projects_`)
        const folderName = nameMatch[1].replace(/[^a-zA-Z0-9_\-. /]/g, '').trim()
        if (!folderName) return reply(`❌ Invalid folder name.`)
        const r = mkdirWorkspace(sender, folderName)
        await react(conn, m, r.success ? '✅' : '❌')
        return reply(r.output)
    }

    // ── Create/write a file in workspace ──────────────────────────────────────
    if (intent === 'file_write') {
        await react(conn, m, '✍️')
        const quoted = m.quoted?.text || m.quoted?.body || ''
        const nameMatch = text.match(/\b(?:create|write|make|save|touch|edit|update|modify)\b.{0,30}(?:file\s+)?(?:named?|called?)?\s*["']?([^\s"']+\.[a-zA-Z0-9]+)["']?/i)
        if (!nameMatch) return reply(`❌ Specify a filename with extension.\nExample: _create a file hello.js_\n\nQuote a message to set its content.`)
        const filename = nameMatch[1]
        const content = quoted || text.replace(nameMatch[0], '').trim()
        const r = writeWorkspaceFile(sender, filename, content)
        await react(conn, m, r.success ? '✅' : '❌')
        return reply(r.output)
    }

    // ── Web scrape ─────────────────────────────────────────────────────────────
    if (intent === 'web_scrape') {
        await react(conn, m, '🌐')
        const urlMatch = text.match(/https?:\/\/[^\s]+/)
            || (m.quoted?.text || m.quoted?.body || '').match(/https?:\/\/[^\s]+/)
        if (!urlMatch) return reply(`❌ Please include or quote the URL to scrape.\nExample: _scrape https://example.com_`)
        const url = urlMatch[0].replace(/[)>\]"']+$/, '')
        const t = text.toLowerCase()
        let result
        if (/email/i.test(t)) {
            result = await extractEmails(url)
            if (!result.success) { await react(conn, m, '❌'); return reply(`❌ ${result.error}`) }
            if (!result.emails?.length) return reply(`No emails found on ${url}`)
            await react(conn, m, '✅')
            return reply(`📧 *Emails from* ${url}\n\n${result.emails.join('\n')}`)
        }
        if (/phone|number/i.test(t)) {
            result = await extractPhones(url)
            if (!result.success) { await react(conn, m, '❌'); return reply(`❌ ${result.error}`) }
            if (!result.phones?.length) return reply(`No phone numbers found on ${url}`)
            await react(conn, m, '✅')
            return reply(`📞 *Phones from* ${url}\n\n${result.phones.join('\n')}`)
        }
        if (/links?|urls?/i.test(t)) {
            result = await extractLinks(url)
            if (!result.success) { await react(conn, m, '❌'); return reply(`❌ ${result.error}`) }
            const links = (result.links || []).slice(0, 20).map(l => `🔗 ${l.text ? `[${l.text.slice(0,40)}] ` : ''}${l.url}`).join('\n')
            await react(conn, m, '✅')
            return reply(`🔗 *Links from* ${url}\n\n${links}`)
        }
        result = await scrapePage(url)
        if (!result.success) { await react(conn, m, '❌'); return reply(`❌ Scrape failed: ${result.error}`) }
        await react(conn, m, '✅')
        const title = result.title ? `*${result.title}*\n` : ''
        const desc = result.meta?.description ? `_${result.meta.description.slice(0, 200)}_\n\n` : ''
        const content = (result.text || result.content || '').slice(0, 2500)
        return reply(`🌐 ${title}${url}\n${desc}${'─'.repeat(28)}\n\n${content}`)
    }

    // ── Sky Hosting deployment ─────────────────────────────────────────────────
    if (intent === 'sky_deploy') {
        await react(conn, m, '🚀')
        const t = text.toLowerCase()

        if (!process.env.SKY_HOSTING_API_KEY) {
            return reply(`❌ Sky Hosting API key not configured.\nAsk the bot owner to set SKY_HOSTING_API_KEY.`)
        }

        // List projects
        if (/\b(list|show|my)\b.{0,20}\b(projects?|deployments?|sites?)\b/.test(t) || /^sky.?host\s*$/.test(t)) {
            const res = await listProjects()
            if (!res.success) { await react(conn, m, '❌'); return reply(`❌ ${res.error}`) }
            const projects = res.projects || []
            if (!projects.length) return reply(`🚀 *Sky Hosting*\n\nNo projects yet.\n\nDeploy one with:\n_deploy https://github.com/user/repo to sky_`)
            await react(conn, m, '✅')
            const lines = projects.map((p, i) => `${i + 1}. *${p.name}* — ${p.id}\n   ${p.liveUrl || 'not live yet'}`)
            return reply(`🚀 *Sky Hosting Projects*\n\n${lines.join('\n\n')}`)
        }

        // Deployment status by ID
        const statusMatch = text.match(/\b(?:status|check|info|logs?)\b.{0,20}([a-f0-9-]{8,})/i)
        if (statusMatch) {
            const depId = statusMatch[1]
            const res = await getDeployment(depId)
            if (!res.success) { await react(conn, m, '❌'); return reply(`❌ ${res.error}`) }
            const dep = res.deployment
            const status = dep.status || 'unknown'
            const emoji = { queued: '⏳', cloning: '📥', building: '🔨', live: '✅', failed: '❌' }[status] || '🔄'
            await react(conn, m, '✅')
            return reply(`${emoji} *Sky Deployment*\n\nID: ${depId}\nStatus: *${status.toUpperCase()}*${dep.liveUrl ? `\n🌐 URL: ${dep.liveUrl}` : ''}${dep.runtime ? `\nRuntime: ${dep.runtime}` : ''}`)
        }

        // Deploy a repo
        const repoMatch = text.match(/https?:\/\/github\.com\/[^\s]+/)
        if (!repoMatch) {
            return reply(`🚀 *Sky Hosting*\n\n_Commands:_\n• Deploy: _deploy https://github.com/user/repo to sky_\n• List: _list sky projects_\n• Status: _sky status <deployment-id>_\n\nRequires: SKY_HOSTING_API_KEY set by owner.`)
        }
        const repoUrl = repoMatch[0].replace(/[)>\]"']+$/, '')
        const nameMatch = text.match(/\b(?:named?|called?|as|project)\s+["']?([a-zA-Z0-9_-]+)["']?/i)
        const projName = nameMatch?.[1] || ('bera-' + Date.now().toString(36))
        const branchMatch = text.match(/\b(?:branch|from)\s+["']?([a-zA-Z0-9_/.-]+)["']?/i)
        const branch = branchMatch?.[1] || 'main'

        conn.sendMessage(m.chat, { text: `🚀 *Sky Hosting:* Starting deployment of \`${repoUrl}\`...` }).catch(() => {})

        const res = await deployRepo({ name: projName, repoUrl, branch, conn, chat: m.chat })
        if (!res.success) {
            await react(conn, m, '❌')
            let errMsg = `❌ *Sky Hosting Deployment Failed*\n\n${res.error || 'Unknown error'}`
            if (res.logs) errMsg += `\n\n*Logs:*\n\`\`\`\n${res.logs.slice(0, 800)}\n\`\`\``
            return reply(errMsg)
        }
        await react(conn, m, '✅')
        return reply(`✅ *Sky Hosting — Deployed!*\n\n🌐 *Live URL:* ${res.liveUrl}\n📦 Project ID: ${res.projectId}\n🚀 Deployment ID: ${res.deploymentId}${res.runtime ? `\n⚙️ Runtime: ${res.runtime}` : ''}`)
    }

    if (intent === 'pterodactyl') {
        await react(conn, m, '🦅')
        const t = text.toLowerCase()

        if (/\blist\b.*(server|vps|panel)/.test(t) || /\b(my servers|all servers)\b/.test(t)) {
            const res = await listServers()
            await react(conn, m, res.success ? '✅' : '❌')
            if (!res.success) return reply(`❌ Panel: ${res.error}`)
            if (!res.servers.length) return reply(`No servers on the panel.`)
            const lines = res.servers.map((s, i) => `${i + 1}. ${statusEmoji(s.status)} *${s.name}* — ${s.status || 'unknown'}`)
            return reply(`🦅 *Your Servers:*\n\n${lines.join('\n')}\n\nSay "status of [server name]" for details.`)
        }

        const serverMatch = text.match(/(?:start|stop|restart|kill|status|resources?|cpu|ram|memory|console)\s+(?:of\s+|server\s+)?(.+)/i)
        const serverName = serverMatch?.[1]?.trim()

        if (/\b(status|resources?|cpu|ram|memory|uptime)\b/.test(t) && serverName) {
            const res = await listServers()
            if (!res.success) return reply(`❌ ${res.error}`)
            const server = res.servers.find(s => s.name.toLowerCase().includes(serverName.toLowerCase())) || res.servers[0]
            if (!server) return reply(`Couldn't find that server. Say "list my servers" to see them.`)
            const stat = await getServerStatus(server.id)
            await react(conn, m, stat.success ? '✅' : '❌')
            if (!stat.success) return reply(`❌ ${stat.error}`)
            return reply(
                `${statusEmoji(stat.status)} *${server.name}* — ${stat.status?.toUpperCase()}\n\n` +
                `CPU: ${stat.cpu}% | RAM: ${stat.ram}/${stat.ramLimit} MB\n` +
                `Disk: ${stat.disk} MB | Uptime: ${formatUptime(stat.uptime)}`
            )
        }

        for (const action of ['start', 'stop', 'restart', 'kill']) {
            if (new RegExp(`\\b${action}\\b`).test(t) && serverName) {
                const res = await listServers()
                if (!res.success) return reply(`❌ ${res.error}`)
                const server = res.servers.find(s => s.name.toLowerCase().includes(serverName.toLowerCase())) || res.servers[0]
                if (!server) return reply(`Couldn't find that server.`)
                const signal = action === 'kill' ? 'kill' : action
                const pw = await powerAction(server.id, signal)
                await react(conn, m, pw.success ? '✅' : '❌')
                const labels = { start: 'starting', stop: 'stopping', restart: 'restarting', kill: 'killed' }
                return reply(pw.success ? `${statusEmoji(signal)} *${server.name}* is ${labels[action]}...` : `❌ ${pw.error}`)
            }
        }

        return reply(`🦅 I can manage your Pterodactyl panel. Try:\n• "list my servers"\n• "status of [server name]"\n• "restart [server name]"\n• "start/stop [server name]"\n\nOr use ${config.prefix}ptall for the full command list.`)
    }


    if (intent === 'menu') {
        return reply(
            '╭══〘 *🤖 BERA AI — CAPABILITIES* 〙═⊷\n' +
            '┃\n' +
            '┃ I\'m Bera AI — your intelligent WhatsApp assistant.\n' +
            '┃ Here\'s a quick overview of what I can do:\n' +
            '┃\n' +
            '┃ 🎵 *Music* — play/find any song, lyrics, Spotify\n' +
            '┃ 🎨 *AI Images* — generate images from descriptions\n' +
            '┃ 👁️ *Vision* — analyze & describe images you send\n' +
            '┃ 🌐 *Search* — Google, Wikipedia, weather, define words\n' +
            '┃ 🌍 *Translate* — translate to/from any language\n' +
            '┃ 📥 *Download* — YouTube, TikTok, Instagram, Twitter, Spotify\n' +
            '┃ ⚽ *Sports* — live scores, predictions, league tables\n' +
            '┃ 🛠️ *Tools* — remove BG, QR codes, screenshots, OCR\n' +
            '┃ 📦 *Git/GitHub* — clone, push, create/delete repos\n' +
            '┃ 💻 *Shell* — run terminal commands directly\n' +
            '┃ 📁 *Files* — read, create, edit workspace files\n' +
            '┃ 🖥️ *Panel* — control your Pterodactyl servers\n' +
            '┃ 🤖 *AI Chat* — code, writing, math, anything\n' +
            '┃\n' +
            '┃ 📋 *Full command list:* Type *.menu*\n' +
            '╰══════════════════⊷'
        )
    }

    // ── BOT MODE (private / public) ────────────────────────────────────────────
    if (['admin_mode', 'bot_private', 'bot_public'].includes(intent) ||
        (intent === 'chat' && /\b(set|switch|change|put|make)\b.{0,20}\b(bot|bera)\b.{0,20}\b(mode|to)\b.{0,15}\b(private|public)\b/i.test(text))) {
        if (!isOwner) return reply(`❌ Only the bot owner can change bot mode.`)
        const wantsPrivate = /private/i.test(text)
        const wantsPublic  = /public/i.test(text)
        if (!wantsPrivate && !wantsPublic) {
            const cur = getToggle(global.db?.data || {}, 'publicMode') ? 'public' : 'private'
            return reply(`⚙️ *Bot Mode*\n\nCurrent: *${cur}*\n\nSay:\n• _"Bera set mode to private"_ — only you can use the bot\n• _"Bera set mode to public"_ — everyone can use the bot`)
        }
        if (!global.db.data.settings) global.db.data.settings = {}
        const newMode = wantsPrivate ? 'private' : 'public'
        setToggle(global.db.data, 'publicMode', newMode === 'public')
        await global.db.write()
        const icon = newMode === 'private' ? '🔒' : '🌐'
        return reply(`${icon} *Bot mode set to ${newMode}!*\n\n${newMode === 'private' ? '🔒 Only you (owner) can now use the bot.' : '🌐 Everyone can now use the bot.'}`)
    }

    // ── AUTO STATUS VIEW ──────────────────────────────────────────────────────
    if (['auto_status_view_on', 'auto_status_view_off', 'auto_status_view', 'auto_status_info', 'statuspanel'].includes(intent) ||
        (intent === 'chat' && /\b(enable|turn on|activate|disable|turn off|deactivate|toggle)\b.{0,20}\b(auto\s*status\s*view|status\s*view|auto\s*view)\b/i.test(text))) {
        if (!isOwner) return reply(`❌ Owner only.`)
        if (!global.db.data.settings) global.db.data.settings = {}
        const s = global.db.data.settings
        if (intent === 'auto_status_info' || intent === 'statuspanel') {
            return reply(
                '╭══〘 *📊 STATUS SETTINGS* 〙═⊷\n' +
                '┃\n' +
                '┃ 👁️ Auto View: *' + (getToggle(global.db.data, 'autoStatusView') ? 'ON ✅' : 'OFF ❌') + '*\n' +
                '┃ ❤️  Auto Like: *' + (getToggle(global.db.data, 'autoStatusLike') ? 'ON ✅' : 'OFF ❌') + '*\n' +
                '┃\n' +
                '┃ Say:\n' +
                '┃ • _"Bera enable auto status view"_\n' +
                '┃ • _"Bera disable auto status view"_\n' +
                '┃ • _"Bera enable auto status like"_\n' +
                '╰══════════════════⊷'
            )
        }
        const wantsOn  = /on|enable|activate/i.test(text) || intent === 'auto_status_view_on'
        const wantsOff = /off|disable|deactivate/i.test(text) || intent === 'auto_status_view_off'
        setToggle(global.db.data, 'autoStatusView', wantsOff ? false : (wantsOn ? true : !getToggle(global.db.data, 'autoStatusView')))
        await global.db.write()
        return reply(`👁️ *Auto Status View: ${s.autoStatusView ? 'ON ✅' : 'OFF ❌'}*\n\nBera will ${s.autoStatusView ? 'now automatically view' : 'no longer view'} all status updates.`)
    }

    // ── AUTO STATUS LIKE ──────────────────────────────────────────────────────
    if (['auto_status_like_on', 'auto_status_like_off', 'auto_status_like'].includes(intent) ||
        (intent === 'chat' && /\b(enable|turn on|activate|disable|turn off|deactivate)\b.{0,20}\b(auto\s*status\s*like|status\s*like|auto\s*like)\b/i.test(text))) {
        if (!isOwner) return reply(`❌ Owner only.`)
        if (!global.db.data.settings) global.db.data.settings = {}
        const s = global.db.data.settings
        const wantsOn  = /on|enable|activate/i.test(text) || intent === 'auto_status_like_on'
        const wantsOff = /off|disable|deactivate/i.test(text) || intent === 'auto_status_like_off'
        setToggle(global.db.data, 'autoStatusLike', wantsOff ? false : (wantsOn ? true : !getToggle(global.db.data, 'autoStatusLike')))
        await global.db.write()
        return reply(`❤️ *Auto Status Like: ${s.autoStatusLike ? 'ON ✅' : 'OFF ❌'}*\n\nBera will ${s.autoStatusLike ? 'now automatically react to' : 'no longer react to'} status updates.`)
    }

    // ── ANTI-LINK ──────────────────────────────────────────────────────────────
    if (['antilink_on', 'antilink_off', 'antilink'].includes(intent)) {
        if (!isOwner && !isAdmin) return reply(`❌ Admins only.`)
        if (!global.db.data[m.chat]) global.db.data[m.chat] = {}
        const wantsOn  = intent === 'antilink_on'  || /on|enable|activate/i.test(text)
        const wantsOff = intent === 'antilink_off' || /off|disable|deactivate/i.test(text)
        const cur = global.db.data[m.chat]?.antilink || false
        const newState = wantsOff ? false : (wantsOn ? true : !cur)
        global.db.data[m.chat].antilink = newState
        await global.db.write()
        return reply(`🔗 *Anti-Link: ${newState ? 'ON ✅' : 'OFF ❌'}*\n\n${newState ? 'Group links will now be blocked and deleted.' : 'Group links are now allowed.'}`)
    }

    // ── ANTI-SPAM ──────────────────────────────────────────────────────────────
    if (['antispam_on', 'antispam_off', 'antispam'].includes(intent)) {
        if (!isOwner && !isAdmin) return reply(`❌ Admins only.`)
        if (!global.db.data[m.chat]) global.db.data[m.chat] = {}
        const wantsOn  = intent === 'antispam_on'  || /on|enable|activate/i.test(text)
        const wantsOff = intent === 'antispam_off' || /off|disable|deactivate/i.test(text)
        const cur = global.db.data[m.chat]?.antispam || false
        const newState = wantsOff ? false : (wantsOn ? true : !cur)
        global.db.data[m.chat].antispam = newState
        await global.db.write()
        return reply(`🚫 *Anti-Spam: ${newState ? 'ON ✅' : 'OFF ❌'}*\n\n${newState ? 'Spam messages will now be blocked.' : 'Spam protection is now off.'}`)
    }

    // ── ANTI-DELETE ────────────────────────────────────────────────────────────
    if (['antidelete_on', 'antidelete_off', 'antidelete'].includes(intent)) {
        if (!isOwner && !isAdmin) return reply(`❌ Admins only.`)
        if (!global.db.data[m.chat]) global.db.data[m.chat] = {}
        const wantsOn  = intent === 'antidelete_on'  || /on|enable|activate/i.test(text)
        const wantsOff = intent === 'antidelete_off' || /off|disable|deactivate/i.test(text)
        const cur = global.db.data[m.chat]?.antidelete || false
        const newState = wantsOff ? false : (wantsOn ? true : !cur)
        global.db.data[m.chat].antidelete = newState
        await global.db.write()
        return reply(`🛡️ *Anti-Delete: ${newState ? 'ON ✅' : 'OFF ❌'}*\n\n${newState ? 'Deleted messages will now be recovered and re-sent.' : 'Anti-delete protection is now off.'}`)
    }

    // ── AI / CHATBOT TOGGLE ────────────────────────────────────────────────────
    if (['ai_on', 'ai_off', 'ai_status'].includes(intent)) {
        if (!isOwner) return reply(`❌ Owner only.`)
        if (!global.db.data.settings) global.db.data.settings = {}
        if (intent === 'ai_status') {
            const on = global.db.data.settings.chatbot || false
            return reply(`🤖 *AI Chatbot Status: ${on ? 'ON ✅' : 'OFF ❌'}*\n\nSay _"Bera turn on AI"_ or _"Bera turn off AI"_ to toggle.`)
        }
        const newState = intent === 'ai_on'
        global.db.data.settings.chatbot = newState
        await global.db.write()
        return reply(`🤖 *AI Chatbot: ${newState ? 'ON ✅' : 'OFF ❌'}*\n\n${newState ? 'Bera will now respond to all messages with AI.' : 'Bera will only respond to commands now.'}`)
    }

    // ── FULL COMMAND LIST (when user asks for actual .menu) ───────────────────
    if (intent === 'menu' && /\b(full|all|complete|entire|actual|real|list|commands?)\b/i.test(text)) {
        return reply(
            '╭══〘 *📋 FULL COMMAND LIST* 〙═⊷\n' +
            '┃ Type these with prefix *.*\n' +
            '┃\n' +
            '┃ *🤖 AI*\n' +
            '┃ .chat .ai .bera .gpt .ask\n' +
            '┃ .imagine .aiimg .dalle .flux\n' +
            '┃ .vision .see .analyze\n' +
            '┃ .transcript .ytscript\n' +
            '┃\n' +
            '┃ *🎵 Music & Download*\n' +
            '┃ .play .song .music\n' +
            '┃ .lyrics .lyric .words\n' +
            '┃ .ytmp3 .ytmp4 .yta .ytv\n' +
            '┃ .tiktok .igdl .twitter\n' +
            '┃ .spotify .spotifydl .spdl\n' +
            '┃ .shazam .identify\n' +
            '┃\n' +
            '┃ *🌐 Search & Info*\n' +
            '┃ .google .wiki .weather\n' +
            '┃ .define .dict .bible\n' +
            '┃ .wallpaper .wp\n' +
            '┃\n' +
            '┃ *⚽ Sports*\n' +
            '┃ .livescore .live .score\n' +
            '┃ .predictions .tips\n' +
            '┃ .epl .laliga .ucl\n' +
            '┃ .bundesliga .seriea .ligue1\n' +
            '┃\n' +
            '┃ *🛠️ Tools*\n' +
            '┃ .removebg .rmbg .nobg\n' +
            '┃ .qr .createqr .readqr\n' +
            '┃ .ssweb .screenshot .ocr\n' +
            '┃ .upscale .enhance .hd\n' +
            '┃ .translate .tl\n' +
            '┃\n' +
            '┃ *👥 Group*\n' +
            '┃ .kick .add .promote .demote\n' +
            '┃ .mute .unmute .tagall\n' +
            '┃ .antilink .antispam .antidel\n' +
            '┃ .welcome .bye .grouplink\n' +
            '┃\n' +
            '┃ *⚙️ Settings*\n' +
            '┃ .mode public/private\n' +
            '┃ .sv on/off  (status view)\n' +
            '┃ .sl on/off  (status like)\n' +
            '┃ .chatbot on/off\n' +
            '┃\n' +
            '┃ *💻 Dev*\n' +
            '┃ .git .github .shell .eval\n' +
            '┃ .file .pm2 .deploy\n' +
            '╰══════════════════⊷'
        )
    }

    // ── NLP: YouTube download ───────────────────────────────────────────────────
    if (intent === 'yt_audio' || intent === 'yt_video') {
        const urlMatch = text.match(/https?:\/\/[^\s]+youtu[^\s]+/)
        if (!urlMatch) return reply(`Send me the YouTube URL too!\nExample: _download this as mp3 https://youtu.be/..._`)
        const ytUrl = urlMatch[0]
        await react(conn, m, '⏳')
        if (intent === 'yt_audio') {
            const d = await gtYtMp3(ytUrl)
            if (!d || (!d.download_url && !d.url && !d.audio)) {
                await react(conn, m, '❌')
                return reply(`❌ Could not download audio from that YouTube link.`)
            }
            const audioUrl = d.download_url || d.url || d.audio
            await react(conn, m, '✅')
            await conn.sendMessage(m.chat, { audio: { url: audioUrl }, mimetype: 'audio/mp4', ptt: false, fileName: `${d.title || 'audio'}.mp3` }, { quoted: m })
            return reply(`🎵 *${d.title || 'Audio'}*${d.channel ? `\n👤 ${d.channel}` : ''}`)
        } else {
            const d = await gtYtMp4(ytUrl)
            if (!d || (!d.download_url && !d.url && !d.video)) {
                await react(conn, m, '❌')
                return reply(`❌ Could not download video from that YouTube link.`)
            }
            const videoUrl = d.download_url || d.url || d.video
            await react(conn, m, '✅')
            return conn.sendMessage(m.chat, { video: { url: videoUrl }, caption: `🎬 *${d.title || 'Video'}*${d.channel ? `\n👤 ${d.channel}` : ''}` }, { quoted: m })
        }
    }

    // ── NLP: Social media download ─────────────────────────────────────────────
    if (intent === 'download') {
        const urlMatch = text.match(/https?:\/\/[^\s]+/)
        if (!urlMatch) {
            const legacyResult = await download(text)
            if (legacyResult?.success) return reply(JSON.stringify(legacyResult).slice(0, 200))
            return reply(`Please include the video URL!\nExample: _download this tiktok https://tiktok.com/..._`)
        }
        const dlUrl = urlMatch[0]
        await react(conn, m, '⏳')
        let d = null
        if (/tiktok/.test(dlUrl)) d = await gtTikTok(dlUrl)
        else if (/instagram|instagr\.am/.test(dlUrl)) d = await gtInstagram(dlUrl)
        else if (/twitter|x\.com/.test(dlUrl)) d = await gtTwitter(dlUrl)
        else { const legacy = await download(dlUrl); if (legacy?.success) d = legacy }
        if (!d) {
            await react(conn, m, '❌')
            return reply(`❌ Could not download from that link.`)
        }
        await react(conn, m, '✅')
        const videoUrl = d.video?.[0] || d.nowm || d.url || d.download_url || d.media?.[0]?.url
        if (videoUrl) {
            return conn.sendMessage(m.chat, { video: { url: videoUrl }, caption: `📥 *${d.title || d.desc || d.text?.slice(0, 80) || 'Video'}*` }, { quoted: m })
        }
        return reply(`Downloaded: ${JSON.stringify(d).slice(0, 300)}`)
    }

    // ── NLP: Lyrics ───────────────────────────────────────────────────────────
    if (intent === 'lyrics') {
        const query = text.replace(/\b(show|get|find|search|lyrics?|words?|of|for|to|song)\b/gi, '').trim() || text
        await react(conn, m, '🎵')
        const d = await gtLyrics(query)
        if (!d) return reply(`❌ Couldn't find lyrics for: *${query}*\n_Try: lyrics Bohemian Rhapsody by Queen_`)
        await react(conn, m, '✅')
        const lyr = d.lyrics || d.lyric || d.result || ''
        return reply(`🎵 *${d.title || query}*${d.artist ? ` — ${d.artist}` : ''}\n${'─'.repeat(28)}\n\n${lyr.slice(0, 3500)}`)
    }

    // ── NLP: Define / Dictionary ──────────────────────────────────────────────
    if (intent === 'define') {
        const word = text.replace(/\b(define|definition|meaning|what does|what'?s? the meaning|of|the|word|dictionary)\b/gi, '').trim() || text
        await react(conn, m, '📖')
        const d = await gtDictionary(word)
        if (!d) return reply(`❌ No definition found for: *${word}*`)
        await react(conn, m, '✅')
        const phonetic = d.phonetic ? `  /${d.phonetic}/` : ''
        const meanings = d.meanings || []
        let out = `📚 *${d.word || word}*${phonetic}\n\n`
        if (Array.isArray(meanings)) {
            meanings.slice(0, 2).forEach(mg => {
                if (mg.partOfSpeech) out += `_${mg.partOfSpeech}_\n`
                ;(mg.definitions || []).slice(0, 2).forEach((df, i) => {
                    out += `${i + 1}. ${df.definition || df}\n`
                    if (df.example) out += `   _"${df.example}"_\n`
                })
                out += '\n'
            })
        }
        return reply(out.trim())
    }

    // ── NLP: Weather ──────────────────────────────────────────────────────────
    if (intent === 'weather') {
        const loc = text.replace(/\b(weather|temperature|forecast|what'?s?|how'?s?|the|today|in|at|for|clima)\b/gi, '').trim() || 'Nairobi'
        await react(conn, m, '🌤')
        const w = await gtWeather(loc)
        if (!w) return reply(`❌ Could not get weather for: *${loc}*`)
        await react(conn, m, '✅')
        const temp = w.temperature || w.temp || w.current?.temp_c || w.main?.temp || '?'
        const desc = w.condition || w.description || w.weather?.[0]?.description || w.current?.condition?.text || ''
        const humidity = w.humidity || w.current?.humidity || ''
        return reply(`⛅ *Weather — ${w.location || w.city || loc}*\n${'─'.repeat(28)}\n🌡 *${temp}°C*${desc ? ` — ${desc}` : ''}${humidity ? `\n💧 Humidity: ${humidity}%` : ''}`)
    }

    // ── NLP: Wikipedia ────────────────────────────────────────────────────────
    if (intent === 'wiki') {
        const topic = text.replace(/\b(wiki|wikipedia|who is|what is|tell me about|about)\b/gi, '').trim() || text
        await react(conn, m, '🌐')
        const d = await gtWiki(topic)
        if (!d) return reply(`❌ No Wikipedia article found for: *${topic}*`)
        await react(conn, m, '✅')
        const extract = (d.extract || d.description || '').slice(0, 1000)
        return reply(`🌐 *${d.title || topic}*\n${'─'.repeat(28)}\n\n${extract}\n\n🔗 ${d.url || `https://en.wikipedia.org/wiki/${encodeURIComponent(topic)}`}`)
    }

    // ── NLP: Football live scores ──────────────────────────────────────────────
    if (intent === 'football_scores') {
        await react(conn, m, '⚽')
        const matches = await gtLiveScore()
        if (!matches) return reply(`❌ No live match data right now.`)
        await react(conn, m, '✅')
        const list = Array.isArray(matches) ? matches.slice(0, 8) : Object.values(matches).flat().slice(0, 8)
        if (!list.length) return reply(`⚽ No live matches at the moment.`)
        const lines = list.map(g => `⚽ *${g.homeTeam}* ${g.score || `${g.homeScore||0}-${g.awayScore||0}`} *${g.awayTeam}*${g.status ? ` _(${g.status})_` : ''}\n   ${g.league || ''}`)
        return reply(`⚽ *Live Scores*\n${'─'.repeat(28)}\n\n${lines.join('\n\n')}`)
    }

    // ── NLP: Football predictions ──────────────────────────────────────────────
    if (intent === 'football_predictions') {
        await react(conn, m, '🔮')
        const games = await gtPredictions()
        if (!games || !Array.isArray(games)) return reply(`❌ No predictions available right now.`)
        await react(conn, m, '✅')
        const lines = games.slice(0, 6).map(g => {
            const ft = g.predictions?.fulltime || {}
            const best = ft.home > ft.away ? `${g.match?.split(' vs ')[0]} win (${Math.round(ft.home)}%)` :
                         ft.away > ft.home ? `${g.match?.split(' vs ')[1]} win (${Math.round(ft.away)}%)` :
                         `Draw (${Math.round(ft.draw || 33)}%)`
            return `🔮 *${g.match}*\n   _${g.league}_ · 💡 ${best}`
        })
        return reply(`🔮 *Today's Predictions*\n${'─'.repeat(28)}\n\n${lines.join('\n\n')}`)
    }

    // ── NLP: League standings ─────────────────────────────────────────────────
    if (intent === 'football_standings') {
        const leagueKey = /epl|premier league/.test(text) ? 'epl' :
                          /laliga|la liga/.test(text) ? 'laliga' :
                          /ucl|champions league/.test(text) ? 'ucl' :
                          /bundesliga/.test(text) ? 'bundesliga' :
                          /serie a|seriea/.test(text) ? 'seriea' :
                          /ligue 1|ligue1/.test(text) ? 'ligue1' : 'epl'
        await react(conn, m, '⚽')
        const teams = await gtStandings(leagueKey)
        if (!teams || !teams.length) return reply(`❌ Standings not available.`)
        await react(conn, m, '✅')
        const leagueNames = { epl: 'EPL', laliga: 'La Liga', ucl: 'UCL', bundesliga: 'Bundesliga', seriea: 'Serie A', ligue1: 'Ligue 1' }
        const rows = teams.slice(0, 10).map((t, i) => {
            const pos = String(t.position || t.rank || i + 1).padStart(2)
            const name = (t.team || t.name || t.club || '?').padEnd(14).slice(0, 14)
            const pts = String(t.points || t.pts || 0).padStart(3)
            const w = String(t.won || t.w || 0).padStart(2)
            const d = String(t.draw || t.d || 0).padStart(2)
            const l = String(t.lost || t.l || 0).padStart(2)
            return `${pos} ${name} ${pts} ${w} ${d} ${l}`
        })
        return reply('```\n' + `*${leagueNames[leagueKey] || 'League'} Top 10*\n#  Team           Pts W  D  L\n` + rows.join('\n') + '\n```')
    }

    // ── NLP: Remove background ─────────────────────────────────────────────────
    if (intent === 'remove_bg') {
        const urlMatch = text.match(/https?:\/\/[^\s]+/)
        let imgUrl = urlMatch?.[0]
        if (!imgUrl && imageBuffer) imgUrl = 'data:image/jpeg;base64,' + imageBuffer.toString('base64')
        if (!imgUrl) return reply(`Please send an image or include its URL!\nExample: _remove background https://example.com/photo.jpg_`)
        await react(conn, m, '⏳')
        const outUrl = await gtRemoveBg(imgUrl)
        if (!outUrl) {
            await react(conn, m, '❌')
            return reply(`❌ Background removal failed.`)
        }
        await react(conn, m, '✅')
        if (outUrl.startsWith('http')) return conn.sendMessage(m.chat, { image: { url: outUrl }, caption: '✅ Background removed!' }, { quoted: m })
        return conn.sendMessage(m.chat, { image: Buffer.from(outUrl.split(',')[1] || outUrl, 'base64'), caption: '✅ Background removed!' }, { quoted: m })
    }

    // ── NLP: Create QR ────────────────────────────────────────────────────────
    if (intent === 'create_qr') {
        const content = text.replace(/\b(create|make|generate|build|qr|qrcode|qr code|for|of|with|from)\b/gi, '').trim() || text
        await react(conn, m, '⏳')
        const qrUrl = await gtCreateQr(content)
        if (!qrUrl) {
            await react(conn, m, '❌')
            return reply(`❌ QR code generation failed.`)
        }
        await react(conn, m, '✅')
        if (qrUrl.startsWith('http')) return conn.sendMessage(m.chat, { image: { url: qrUrl }, caption: `📱 QR Code for: _${content.slice(0, 60)}_` }, { quoted: m })
        return conn.sendMessage(m.chat, { image: Buffer.from(qrUrl.split(',')[1] || qrUrl, 'base64'), caption: `📱 QR Code` }, { quoted: m })
    }

    // ── NLP: Screenshot website ────────────────────────────────────────────────
    if (intent === 'ss_web') {
        const urlMatch = text.match(/https?:\/\/[^\s]+/)
        if (!urlMatch) return reply(`Include the URL!\nExample: _screenshot https://google.com_`)
        await react(conn, m, '⏳')
        const buf = await gtScreenshot(urlMatch[0])
        if (!buf) {
            await react(conn, m, '❌')
            return reply(`❌ Screenshot failed.`)
        }
        await react(conn, m, '✅')
        return conn.sendMessage(m.chat, { image: buf, caption: `📸 ${urlMatch[0]}` }, { quoted: m })
    }

    // ── NLP: Spotify search ────────────────────────────────────────────────────
    if (intent === 'spotify_search') {
        const query = text.replace(/\b(spotify|find|search|song|track|music|on spotify)\b/gi, '').trim() || text
        await react(conn, m, '🎵')
        const results = await gtSpotifySearch(query)
        if (!results?.length) return reply(`❌ No Spotify results for: *${query}*`)
        await react(conn, m, '✅')
        const lines = results.slice(0, 5).map((t, i) => `*${i + 1}. ${t.title || t.name}* — ${t.artist || t.artists}\n🔗 ${t.url || ''}`)
        return reply(`🎵 *Spotify: "${query}"*\n${'─'.repeat(28)}\n\n${lines.join('\n\n')}`)
    }

    // ── AI INTENT CLASSIFIER FALLBACK ─────────────────────────────────────────
    // When regex router says 'chat', use AI to classify ANY phrasing
    if (intent === 'chat') {
        await react(conn, m, '🤔')
        let classified
        try { classified = await gtClassifyIntent(text) } catch { classified = { action: 'chat', params: {} } }

        const p = classified?.params || {}
        switch (classified?.action) {
            case 'play_music': {
                await react(conn, m, '🎵')
                const q = p.query || text
                const res = await searchAndDownload(q)
                if (!res.success) { await react(conn, m, '❌'); return reply(res.stage === 'download' ? `🎵 Found it, but the audio download failed — the music service glitched. Try again in a moment.` : `❌ Couldn't find: ${q}`) }
                const audioUrl = typeof res.audioUrl === 'string' ? res.audioUrl : ''
                const audioBuf = Buffer.isBuffer(res.audioBuffer) ? res.audioBuffer : null
                if (!audioBuf && !/^https?:\/\//i.test(audioUrl)) {
                    await react(conn, m, '❌')
                    return reply('❌ The music service returned no playable audio. Please try again later.')
                }
                await react(conn, m, '✅')
                await sendAudioMessage(conn, m.chat, audioBuf || audioUrl, { mimetype: 'audio/mpeg', fileName: `${res.title}.mp3`, quoted: m })
                return conn.sendMessage(m.chat, { text: `🎵 *${res.title}*${res.channel ? '\n👤 ' + res.channel : ''}` })
            }
            case 'lyrics': {
                await react(conn, m, '🎵')
                const d = await gtLyrics(p.query || text)
                if (!d) { await react(conn, m, '❌'); return reply(`❌ No lyrics found for: *${p.query || text}*`) }
                await react(conn, m, '✅')
                return reply(`🎵 *${d.title || p.query}*${d.artist ? ' — ' + d.artist : ''}\n${'─'.repeat(28)}\n\n${(d.lyrics || d.lyric || '').slice(0, 3500)}`)
            }
            case 'weather': {
                await react(conn, m, '🌤')
                const w = await gtWeather(p.location || text)
                if (!w) { await react(conn, m, '❌'); return reply(`❌ Weather unavailable for: *${p.location}*`) }
                await react(conn, m, '✅')
                return reply(`⛅ *Weather — ${w.location || p.location}*\n🌡 *${w.temperature || w.temp || '?'}°C*${w.condition ? ' — ' + w.condition : ''}${w.humidity ? '\n💧 Humidity: ' + w.humidity + '%' : ''}`)
            }
            case 'define': {
                await react(conn, m, '📖')
                const d = await gtDictionary(p.word || text)
                if (!d) { await react(conn, m, '❌'); return reply(`❌ No definition for: *${p.word}*`) }
                await react(conn, m, '✅')
                let out = `📚 *${d.word || p.word}*${d.phonetic ? `  /${d.phonetic}/` : ''}\n\n`
                ;(d.meanings || []).slice(0, 2).forEach(mg => {
                    if (mg.partOfSpeech) out += `_${mg.partOfSpeech}_\n`
                    ;(mg.definitions || []).slice(0, 2).forEach((df, i) => { out += `${i + 1}. ${df.definition || df}\n` })
                    out += '\n'
                })
                return reply(out.trim())
            }
            case 'wikipedia': {
                await react(conn, m, '🌐')
                const d = await gtWiki(p.topic || text)
                if (!d) { await react(conn, m, '❌'); return reply(`❌ Nothing found on: *${p.topic}*`) }
                await react(conn, m, '✅')
                return reply(`🌐 *${d.title || p.topic}*\n${'─'.repeat(28)}\n\n${(d.extract || d.description || '').slice(0, 1000)}\n\n🔗 ${d.url || 'https://en.wikipedia.org/wiki/' + encodeURIComponent(p.topic || text)}`)
            }
            case 'google_search': {
                await react(conn, m, '🔍')
                const results = await gtGoogle(p.query || text)
                if (!results?.length) { await react(conn, m, '❌'); return reply(`❌ No results for: *${p.query}*`) }
                await react(conn, m, '✅')
                return reply(`🔍 *${p.query || text}*\n${'─'.repeat(28)}\n\n${results.slice(0, 4).map((r, i) => `*${i + 1}. ${r.title}*\n${r.snippet || ''}\n🔗 ${r.url || ''}`).join('\n\n')}`)
            }
            case 'translate': {
                await react(conn, m, '🌍')
                const r = await translate(p.text || text, p.to || 'en')
                await react(conn, m, r.success ? '✅' : '❌')
                return reply(r.success ? `🌍 *${p.to}:*\n${r.result}` : `❌ Translation failed: ${r.error}`)
            }
            case 'generate_image': {
                await react(conn, m, '🎨')
                const g = await generateImage(p.prompt || text)
                await react(conn, m, g.success ? '✅' : '❌')
                if (!g.success) return reply(`❌ Image generation failed`)
                if (g.buffer) return conn.sendMessage(m.chat, { image: g.buffer, caption: `🎨 ${p.prompt}` }, { quoted: m })
                if (g.url) return conn.sendMessage(m.chat, { image: { url: g.url }, caption: `🎨 ${p.prompt}` }, { quoted: m })
                break
            }
            case 'yt_audio': {
                await react(conn, m, '⏳')
                const d = await gtYtMp3(p.url)
                if (!d?.download_url && !d?.url && !d?.audio) { await react(conn, m, '❌'); return reply(`❌ Could not download audio.`) }
                await react(conn, m, '✅')
                await conn.sendMessage(m.chat, { audio: { url: d.download_url || d.url || d.audio }, mimetype: 'audio/mp4', ptt: false }, { quoted: m })
                return reply(`🎵 *${d.title || 'Audio'}*`)
            }
            case 'yt_video': {
                await react(conn, m, '⏳')
                const d = await gtYtMp4(p.url)
                if (!d?.download_url && !d?.url && !d?.video) { await react(conn, m, '❌'); return reply(`❌ Could not download video.`) }
                await react(conn, m, '✅')
                return conn.sendMessage(m.chat, { video: { url: d.download_url || d.url || d.video }, caption: `🎬 *${d.title || 'Video'}*` }, { quoted: m })
            }
            case 'download_social': {
                await react(conn, m, '⏳')
                const url = p.url || text.match(/https?:\/\/[^\s]+/)?.[0]
                if (!url) return reply(`Please include the video URL!`)
                let d = null
                if (/tiktok/.test(url)) d = await gtTikTok(url)
                else if (/instagram|instagr\.am/.test(url)) d = await gtInstagram(url)
                else if (/twitter|x\.com/.test(url)) d = await gtTwitter(url)
                if (!d) { await react(conn, m, '❌'); return reply(`❌ Could not download.`) }
                await react(conn, m, '✅')
                const vid = d.video?.[0] || d.nowm || d.url || d.download_url
                if (vid) return conn.sendMessage(m.chat, { video: { url: vid }, caption: `📥 ${d.title || d.desc || ''}`.slice(0, 100) }, { quoted: m })
                return reply(`Downloaded data: ${JSON.stringify(d).slice(0, 200)}`)
            }
            case 'football_scores': {
                await react(conn, m, '⚽')
                const matches = await gtLiveScore()
                if (!matches) { await react(conn, m, '❌'); return reply(`❌ No live match data.`) }
                await react(conn, m, '✅')
                const list = Array.isArray(matches) ? matches.slice(0, 8) : Object.values(matches).flat().slice(0, 8)
                if (!list.length) return reply(`⚽ No live matches right now.`)
                return reply(`⚽ *Live Scores*\n${'─'.repeat(28)}\n\n${list.map(g => `⚽ *${g.homeTeam}* ${g.score || `${g.homeScore || 0}-${g.awayScore || 0}`} *${g.awayTeam}*${g.status ? ` _(${g.status})_` : ''}`).join('\n\n')}`)
            }
            case 'football_predictions': {
                await react(conn, m, '🔮')
                const games = await gtPredictions()
                if (!games?.length) { await react(conn, m, '❌'); return reply(`❌ No predictions now.`) }
                await react(conn, m, '✅')
                return reply(`🔮 *Today's Predictions*\n${'─'.repeat(28)}\n\n${games.slice(0, 6).map(g => `🔮 *${g.match}*\n   _${g.league}_`).join('\n\n')}`)
            }
            case 'football_standings': {
                await react(conn, m, '⚽')
                const teams = await gtStandings(p.league || 'epl')
                if (!teams?.length) { await react(conn, m, '❌'); return reply(`❌ Standings unavailable.`) }
                await react(conn, m, '✅')
                const rows = teams.slice(0, 10).map((t, i) => `${String(t.position || i + 1).padStart(2)} ${(t.team || t.name || '?').padEnd(14).slice(0, 14)} ${String(t.points || 0).padStart(3)}`)
                return reply('```\n' + `*${(p.league || 'EPL').toUpperCase()} Top 10*\n#  Team           Pts\n` + rows.join('\n') + '\n```')
            }
            case 'create_qr': {
                await react(conn, m, '⏳')
                const qrUrl = await gtCreateQr(p.content || text)
                if (!qrUrl) { await react(conn, m, '❌'); return reply(`❌ QR generation failed.`) }
                await react(conn, m, '✅')
                return conn.sendMessage(m.chat, { image: qrUrl.startsWith('http') ? { url: qrUrl } : Buffer.from(qrUrl.split(',')[1] || qrUrl, 'base64'), caption: `📱 QR: _${(p.content || text).slice(0, 60)}_` }, { quoted: m })
            }
            case 'screenshot': {
                await react(conn, m, '⏳')
                const url = p.url || text.match(/https?:\/\/[^\s]+/)?.[0]
                if (!url) return reply(`Include the URL!`)
                const buf = await gtScreenshot(url)
                if (!buf) { await react(conn, m, '❌'); return reply(`❌ Screenshot failed.`) }
                await react(conn, m, '✅')
                return conn.sendMessage(m.chat, { image: buf, caption: `📸 ${url}` }, { quoted: m })
            }
            case 'set_mode': {
                if (!isOwner) return reply(`❌ Owner only.`)
                if (!global.db.data.settings) global.db.data.settings = {}
                const mode = p.mode || ((/private/i.test(text)) ? 'private' : 'public')
                setToggle(global.db.data, 'publicMode', mode === 'public')
                await global.db.write()
                return reply(`${mode === 'private' ? '🔒' : '🌐'} *Bot mode set to ${mode}!*\n${mode === 'private' ? 'Only you can use the bot now.' : 'Everyone can use the bot now.'}`)
            }
            case 'auto_status_view': {
                if (!isOwner) return reply(`❌ Owner only.`)
                if (!global.db.data.settings) global.db.data.settings = {}
                const on = p.state === 'on'
                setToggle(global.db.data, 'autoStatusView', on)
                await global.db.write()
                return reply(`👁️ *Auto Status View: ${on ? 'ON ✅' : 'OFF ❌'}*`)
            }
            case 'auto_status_like': {
                if (!isOwner) return reply(`❌ Owner only.`)
                if (!global.db.data.settings) global.db.data.settings = {}
                const on = p.state === 'on'
                setToggle(global.db.data, 'autoStatusLike', on)
                await global.db.write()
                return reply(`❤️ *Auto Status Like: ${on ? 'ON ✅' : 'OFF ❌'}*`)
            }
            case 'antilink': {
                if (!global.db.data[m.chat]) global.db.data[m.chat] = {}
                const on = p.state === 'on'
                global.db.data[m.chat].antilink = on
                await global.db.write()
                return reply(`🔗 *Anti-Link: ${on ? 'ON ✅' : 'OFF ❌'}*`)
            }
            case 'antispam': {
                if (!global.db.data[m.chat]) global.db.data[m.chat] = {}
                const on = p.state === 'on'
                global.db.data[m.chat].antispam = on
                await global.db.write()
                return reply(`🚫 *Anti-Spam: ${on ? 'ON ✅' : 'OFF ❌'}*`)
            }
            case 'antidelete': {
                if (!global.db.data[m.chat]) global.db.data[m.chat] = {}
                const on = p.state === 'on'
                global.db.data[m.chat].antidelete = on
                await global.db.write()
                return reply(`🛡️ *Anti-Delete: ${on ? 'ON ✅' : 'OFF ❌'}*`)
            }
            case 'ai_toggle': {
                if (!isOwner) return reply(`❌ Owner only.`)
                if (!global.db.data.settings) global.db.data.settings = {}
                const on = p.state === 'on'
                global.db.data.settings.chatbot = on
                await global.db.write()
                return reply(`🤖 *AI Chatbot: ${on ? 'ON ✅' : 'OFF ❌'}*`)
            }
            case 'remove_bg': {
                const urlMatch = text.match(/https?:\/\/[^\s]+/)
                const imgUrl = urlMatch?.[0] || (imageBuffer ? 'data:image/jpeg;base64,' + imageBuffer.toString('base64') : null)
                if (!imgUrl) return reply(`Send an image or include its URL!`)
                await react(conn, m, '⏳')
                const out = await gtRemoveBg(imgUrl)
                if (!out) { await react(conn, m, '❌'); return reply(`❌ Background removal failed.`) }
                await react(conn, m, '✅')
                return conn.sendMessage(m.chat, { image: out.startsWith('http') ? { url: out } : Buffer.from(out.split(',')[1] || out, 'base64'), caption: '✅ Background removed!' }, { quoted: m })
            }
            case 'show_menu':
                return handleAction(m, conn, reply, 'menu', sender, null)
            case 'show_full_menu':
                return handleAction(m, conn, reply, 'show full command list', sender, null)
            case 'bible': {
                await react(conn, m, '📖')
                const d = await gtBible(p.verse || text)
                if (!d) { await react(conn, m, '❌'); return reply(`❌ Verse not found: ${p.verse}`) }
                await react(conn, m, '✅')
                return reply(`📖 *${p.verse}*\n\n${typeof d === 'string' ? d : d.text || d.verse || JSON.stringify(d)}`)
            }
            case 'wallpaper': {
                await react(conn, m, '🖼️')
                const results = await gtWallpaper(p.query || text)
                if (!results?.length) { await react(conn, m, '❌'); return reply(`❌ No wallpapers found.`) }
                await react(conn, m, '✅')
                const w = results[Math.floor(Math.random() * Math.min(results.length, 5))]
                const wUrl = w.url || w.image || w.src
                if (wUrl) return conn.sendMessage(m.chat, { image: { url: wUrl }, caption: `🖼️ ${p.query || text}` }, { quoted: m })
                break
            }
            case 'ocr': {
                const urlMatch = text.match(/https?:\/\/[^\s]+/)
                const imgUrl2 = urlMatch?.[0]
                if (!imgUrl2 && !imageBuffer) return reply(`Send an image with text in it!`)
                await react(conn, m, '⏳')
                const ocrResult = await gtOcr(imgUrl2 || '')
                if (!ocrResult) { await react(conn, m, '❌'); return reply(`❌ OCR failed.`) }
                await react(conn, m, '✅')
                return reply(`📝 *Text from image:*\n\n${ocrResult}`)
            }
            default:
                break
        }
    }

        return askNick(m, conn, reply, sender, text, imageBuffer)
}

const handle = async (m, { conn, text, reply, prefix, command, sender, isOwner }) => {
    const nickSender = m.sender || sender

    if (command === 'bera') {
        if (!text && !hasImage(m) && !hasImage(m.quoted)) return reply(
            `*Bera AI* — just talk to me.\n` +
            `${prefix}berareset · ${prefix}berarmemory · ${prefix}beraclone\n` +
            `Auto-mode: ${prefix}chatbot on/off`
        )

        let imageBuffer = null
        if (hasImage(m)) imageBuffer = await getImageBuffer(conn, m)
        else if (hasImage(m.quoted)) imageBuffer = await getImageBuffer(conn, m.quoted)

        let quotedContext = ''
        if (m.quoted && !imageBuffer) {
            const qText = m.quoted.text || m.quoted.body || m.quoted.caption || ''
            if (qText) quotedContext = `[Quoted]:\n"${qText}"\n\n`
        }

        const userText = quotedContext + (text || (imageBuffer ? 'Describe this image.' : ''))
        return handleAction(m, conn, reply, userText, nickSender, imageBuffer)
    }

    // ── AGENT MODE — full autonomous coding agent ─────────────────────────────
    // Usage: .agent create a calculator app in nodejs and html
    //        .agent delete the directory my-app
    //        .agent scaffold a fullstack stopwatch in react
    if (command === 'agent') {
        if (/^project(?:\s|$)/i.test(String(text || '').trim())) {
            const support = require('../Library/actions/project-support')
            return support.handleCommand(String(text).trim().replace(/^project\b/i, '').trim(), {
                m, conn, sender, chat: m.chat, isOwner, reply, prefix
            })
        }
        if (!text) return reply(
            `🤖 *Bera Agent* — full autonomous mode\n\n` +
            `I can scaffold projects, write files, run shell commands, manage GitHub, and more.\n\n` +
            `*Examples:*\n` +
            `• ${prefix}agent create a calculator project in nodejs and html\n` +
            `• ${prefix}agent scaffold a fullstack stopwatch in react\n` +
            `• ${prefix}agent delete the directory my-app\n` +
            `• ${prefix}agent build a todo app with express backend\n` +
            `• ${prefix}agent create github repo called weather-app and push my code\n` +
            `• ${prefix}agent what's 2-6\n\n` +
            `Files go to *./workspace/*. I work step by step until done.`
        )
        const projectBuild = require('../Library/actions/project-build')
        if (projectBuild.looksLikeProjectRevision(text, sender)) {
            try {
                await react(conn, m, '✏️')
                const result = await projectBuild.runProjectRevision(text, { userId: sender, conn, chat: m.chat, message: m })
                await react(conn, m, result.success ? '✅' : '⚠️')
                return result
            } catch (e) {
                await react(conn, m, '❌')
                return reply(`❌ Project revision failed: ${e.message}`)
            }
        }
        if (projectBuild.looksLikeProjectBuild(text)) {
            try {
                await react(conn, m, '🏗️')
                const result = await projectBuild.runProjectBuild(text, { userId: sender, conn, chat: m.chat, message: m })
                await react(conn, m, result.success ? '✅' : '⚠️')
                return result
            } catch (e) {
                await react(conn, m, '❌')
                return reply(`❌ Project build failed: ${e.message}`)
            }
        }
        try {
            await conn.sendMessage(m.chat, { react: { text: '🤔', key: m.key } })
            const { generateAdvancedReply } = require('../Library/actions/beraai')
            const result = await generateAdvancedReply(text, `agent_${m.chat}_${nickSender}`, conn, m, { agentMode: true })
            await conn.sendMessage(m.chat, { react: { text: result.success ? '✅' : '❌', key: m.key } })
            return reply(result.reply || '❌ Agent had no output.')
        } catch (e) {
            await conn.sendMessage(m.chat, { react: { text: '❌', key: m.key } })
            return reply(`❌ Agent error: ${e.message}`)
        }
    }

    // ── .beratrigger on/off — toggle the no-prefix "Bera ..." auto-trigger ────
    if (command === 'beratrigger' || command === 'beratrig' || command === 'beralisten') {
        if (!isOwner) return reply(`⛔ Owner only.`)
        const arg = (text || '').trim().toLowerCase()
        global.db.data.settings = global.db.data.settings || {}
        const current = global.db.data.settings.beraTrigger !== false
        if (!arg || !['on', 'off', 'status'].includes(arg)) {
            const bar = current ? '▓▓▓▓▓▓▓▓▓▓' : '░░░░░░░░░░'
            return reply(
                `╭═〘 *🎯 BERA AUTO-TRIGGER* 〙\n` +
                `┃ ${current ? '🟢' : '🔴'} [${bar}]\n` +
                `┃ Status: *${current ? 'ON ✅' : 'OFF ❌'}*\n` +
                `┃\n` +
                `┃ When ON, any message containing\n` +
                `┃ the word "bera" (no prefix needed)\n` +
                `┃ triggers the bot agent.\n` +
                `┃\n` +
                `┃ Toggle: *${prefix}beratrigger on/off*\n` +
                `╰═══════════════════`
            )
        }
        if (arg === 'status') {
            const bar2 = current ? '▓▓▓▓▓▓▓▓▓▓' : '░░░░░░░░░░'
            return reply(`🎯 Bera auto-trigger ${current ? '🟢' : '🔴'} [${bar2}] *${current ? 'ON' : 'OFF'}*`)
        }
        global.db.data.settings.beraTrigger = (arg === 'on')
        await global.db.write()
        return reply(`🎯 *Bera auto-trigger: ${arg === 'on' ? 'ON ✅' : 'OFF ❌'}*\n${arg === 'on' ? 'Now responds to any message with "bera" in it.' : 'Now ONLY responds to ' + prefix + 'bera and ' + prefix + 'agent commands.'}`)
    }

    if (command === 'chatbot') {
        if (!isOwner) return reply(`⛔ Owner only.`)
        const action = text?.trim().toLowerCase()
        if (!action || !['on', 'off'].includes(action)) return reply(`Usage: ${prefix}chatbot on/off`)
        global.db.data.settings = global.db.data.settings || {}
        const key = `chatbot_${m.chat}`
        global.db.data.settings[key] = action === 'on'
        await global.db.write()
        return reply(action === 'on' ? `✅ Auto-mode ON — Bera AI listens to everything.` : `✅ Auto-mode OFF.`)
    }

    if (command === 'berareset') {
        const history = getUserHistory(nickSender)
        const count = Math.floor(history.length / 2)
        global.db.data.users[nickSender].nickHistory = []
        await global.db.write()
        return reply(`✅ Memory cleared — ${count} exchange(s) wiped.`)
    }

    if (command === 'berarmemory') {
        const history = getUserHistory(nickSender)
        if (history.length === 0) return reply(`No memory yet. Start with ${prefix}bera <message>`)
        const lines = history.map(h => {
            const label = h.role === 'user' ? '👤' : '🤖'
            const preview = h.content.length > 100 ? h.content.slice(0, 100) + '…' : h.content
            return `${label} ${preview}`
        })
        return reply(`*${Math.floor(history.length / 2)} exchange(s):*\n\n${lines.join('\n\n')}`)
    }

    if (command === 'beraclone') {
        const history = getUserHistory(nickSender)
        if (history.length === 0) return reply(`Nothing to export yet.`)
        const lines = history.map(h => `[${h.role === 'user' ? '👤 YOU' : '🤖 BERA AI'}]\n${h.content}`).join('\n\n' + '─'.repeat(30) + '\n\n')
        const doc = `🤖 BERA AI AI — CONVERSATION\n${'═'.repeat(35)}\nTurns: ${Math.floor(history.length / 2)}\nDate: ${new Date().toUTCString()}\n${'═'.repeat(35)}\n\n${lines}`
        return conn.sendMessage(m.chat, {
            document: Buffer.from(doc, 'utf-8'),
            mimetype: 'text/plain',
            fileName: `Bera_AI_${Date.now()}.txt`,
            caption: `✅ *${Math.floor(history.length / 2)} exchange(s)* exported.`
        }, { quoted: m })
    }

    if (command === 'workspace') {
        const items = listWorkspace()
        const clonedRepos = global.db.data.settings?.clonedRepos || {}
        const lastCloned = global.db.data.settings?.lastCloned || ''
        if (!items.length) return reply(`Workspace is empty. Clone something first.`)
        const lines = items.map(i => {
            const gh = clonedRepos[i]
            const tag = i === lastCloned ? ' _(last)_' : ''
            return gh ? `📁 *${i}*${tag}\n🐙 github.com/${gh.github}` : `📁 *${i}*${tag}`
        }).join('\n\n')
        return reply(`*Workspace:*\n\n${lines}`)
    }

    if (command === 'tagreply') {
        if (!isOwner) return reply(`⛔ Owner only.`)
        const action = text?.trim().toLowerCase()
        if (!action || !['on', 'off'].includes(action)) return reply(`Usage: ${prefix}tagreply on/off`)
        global.db.data.settings = global.db.data.settings || {}
        const key = `tagreply_${m.chat}`
        global.db.data.settings[key] = action === 'on'
        await global.db.write()
        return reply(action === 'on'
            ? `✅ Tag-reply ON — Bera AI responds when someone @mentions you.`
            : `✅ Tag-reply OFF.`
        )
    }

    // NOTE: 'setghtoken' is deliberately NOT handled here — Plugins/github.js
    // owns it (validates the token against GitHub, DM-only). This file used
    // to shadow it with an unvalidated, group-usable version.

    if (command === 'transcribe' || command === 'listen') {
        return handleAction(m, conn, reply, 'transcribe this voice note', sender, null)
    }
}

handle.before = async (m, { conn, reply, prefix }) => {
    try {
        if (m.key?.fromMe) return

        const chatKey = `chatbot_${m.chat}`
        const chatbotOn = global.db.data.settings?.[chatKey] === true
        const sender = m.sender
        const pfx = global.db?.data?.settings?.prefix || prefix

        if (chatbotOn) {
            if (!m.text?.trim() && !hasImage(m)) return
            const text = m.text?.trim() || ''
            if (text.startsWith(pfx)) return
            let imageBuffer = null
            if (hasImage(m)) imageBuffer = await getImageBuffer(conn, m)
            await handleAction(m, conn, reply, text, sender, imageBuffer)
            return
        }

        const ownerJid = `${config.owner.replace(/[^0-9]/g, '')}@s.whatsapp.net`
        const tagReplyKey = `tagreply_${m.chat}`
        const tagReplyOn = global.db.data.settings?.[tagReplyKey] !== false
        const isGroup = m.chat?.endsWith('@g.us')
        const mentionedJids = m.message?.extendedTextMessage?.contextInfo?.mentionedJid ||
            m.message?.imageMessage?.contextInfo?.mentionedJid ||
            m.message?.videoMessage?.contextInfo?.mentionedJid ||
            m.msg?.contextInfo?.mentionedJid || []

        if (isGroup && tagReplyOn && Array.isArray(mentionedJids) && mentionedJids.includes(ownerJid)) {
            const msgText = m.text?.trim() || ''
            if (msgText.startsWith(pfx)) return
            const senderName = m.pushName || sender.split('@')[0]
            const context = `${senderName} just tagged the owner in a group and said: "${msgText || '(no message)'}" — The owner is not available right now. Respond as Bera AI, their AI assistant. Greet them briefly, introduce yourself, and help them or offer to pass the message along.`
            await askNick(m, conn, reply, sender, context)
            return
        }

        if (!m.text?.trim() && !hasImage(m)) return
        if (!m.quoted) return
        const nickMsgIds = global.db.data.users[sender]?.nickMsgIds || []
        if (!nickMsgIds.includes(m.quoted.id)) return
        if (typeof m.text === 'string' && m.text.startsWith(pfx)) return
        let imageBuffer = null
        if (hasImage(m)) imageBuffer = await getImageBuffer(conn, m)
        const userText = m.text?.trim() || ''
        await handleAction(m, conn, reply, userText, sender, imageBuffer)
    } catch (e) {
        console.error('[BERA BEFORE ERROR]', e.message)
    }
}

// ── .remember / .recall / .forget — AI memory management ─────────────────────
const _handleMemoryCmd = async (command, text, sender, reply, prefix) => {
    const { getMemory, setMemory, deleteMemory } = require('../Library/actions/beraai')
    if (command === 'remember') {
        if (!text) return reply(`❌ Usage: ${prefix}remember <fact>\nExample: ${prefix}remember My name is Bera and I love coding`)
        setMemory(sender, text.slice(0, 300))
        return reply(`✅ *Remembered!*\n\n_"${text.slice(0, 100)}${text.length > 100 ? '...' : ''}"_\n\nBera AI will use this context in future conversations.`)
    }
    if (command === 'recall' || command === 'memories') {
        const mem = getMemory(sender)
        if (!Object.keys(mem).length) return reply(`📭 No memories saved yet.\nUse ${prefix}remember <fact> to save context.`)
        const lines = Object.entries(mem).map(([k, v], i) => `${i + 1}. *${k}:* ${v}`).join('\n')
        return reply(`╭══〘 *🧠 BERA AI MEMORY* 〙═⊷\n${lines}\n╰══════════════════⊷\n_${Object.keys(mem).length} memory entries_`)
    }
    if (command === 'forget' || command === 'deletememory') {
        if (!text) {
            // Clear all memories
            deleteMemory(sender)
            return reply(`🗑️ All memories cleared. Bera AI starts fresh.`)
        }
        deleteMemory(sender, text.trim())
        return reply(`✅ Memory entry cleared.`)
    }
}

// Patch handle to include memory commands
const _origHandle = handle
const handleWrapper = async (m, ctx) => {
    const { command, text, sender, reply, prefix } = ctx
    if (['remember', 'recall', 'memories', 'forget', 'deletememory'].includes(command)) {
        try {
            const r = await _handleMemoryCmd(command, text, sender, reply, prefix)
            return r
        } catch (e) {
            return reply(`❌ Memory error: ${e.message}`)
        }
    }
    if (command === 'berahistory') {
        try {
            const hist = global.db?.data?.users?.[sender]?.nickHistory || []
            if (!hist.length) return reply(`📭 No conversation history.\nStart chatting with ${prefix}bera <message>`)
            const lines = hist.slice(-10).map((h, i) => `${h.role === 'user' ? '👤' : '🤖'} ${h.content.slice(0, 80)}${h.content.length > 80 ? '…' : ''}`)
            return reply(
                `╭══〘 *📜 BERA HISTORY* 〙═⊷\n` +
                `_Last ${Math.min(hist.length, 10)} messages:_\n\n` +
                lines.join('\n\n') + '\n' +
                `╰══════════════════⊷`
            )
        } catch { return reply(`❌ Could not load history.`) }
    }
    if (command === 'apidocs') {
        const apiName = text?.trim()
        if (!apiName) return reply(`❌ Usage: ${prefix}apidocs <api-name>\nExamples:\n• ${prefix}apidocs OpenAI\n• ${prefix}apidocs Stripe\n• ${prefix}apidocs GitHub REST`)
        const { generateAdvancedReply } = require('../Library/actions/beraai')
        ctx.conn.sendMessage(m.chat, { react: { text: '📖', key: m.key } }).catch(() => {})
        const prompt = `Generate comprehensive API documentation for: "${apiName}"\n\nInclude:\n1. Overview & what it does\n2. Authentication (how to get API key, token setup)\n3. Base URL and rate limits\n4. Top 5 most-used endpoints with:\n   - Method + path\n   - Request parameters (table format)\n   - Response format (JSON example)\n   - Code example in JavaScript/Node.js\n5. Error codes and handling\n6. Useful links (official docs, SDKs)\n\nBe specific, complete, and production-ready.`
        const result = await generateAdvancedReply(prompt, sender, ctx.conn, m)
        ctx.conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {})
        return reply(result.reply || '❌ Could not generate docs.')
    }
    if (command === 'cron') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        const { addCronJob, cancelCronJob, listCronJobs } = require('../Library/actions/scheduler')
        const parts = (text || '').trim().split(/\s+/)
        const sub = parts[0]?.toLowerCase()

        if (sub === 'list' || sub === 'ls') {
            const jobs = listCronJobs()
            if (!jobs.length) return reply(`📭 No active cron jobs.\nUse ${prefix}cron add <expr> <message> to create one.`)
            return reply(`╭══〘 *📅 CRON JOBS* 〙═⊷\n${jobs.map(j => `┃ #${j.id} [${j.expression}]\n┃   ${j.description}`).join('\n')}\n╰══════════════════⊷`)
        }
        if (sub === 'cancel' || sub === 'rm' || sub === 'remove') {
            const id = parseInt(parts[1])
            if (!id) return reply(`❌ Usage: ${prefix}cron cancel <id>`)
            const r = cancelCronJob(id)
            return reply(r.success ? `✅ Cron job #${id} cancelled.` : `❌ ${r.error}`)
        }
        if (sub === 'add') {
            // .cron add 0 9 * * * Good morning!
            const expr = parts.slice(1, 6).join(' ')
            const msg = parts.slice(6).join(' ') || 'Scheduled reminder'
            const r = addCronJob(expr, msg, m.chat, async () => {
                try { await ctx.conn.sendMessage(m.chat, { text: `⏰ *Cron:* ${msg}` }) } catch {}
            })
            return reply(r.success
                ? `✅ Cron job #${r.id} created!\n📅 Expression: \`${expr}\`\n📝 Message: ${msg}`
                : `❌ ${r.error}`)
        }
        return reply(
            `❌ Usage:\n` +
            `• ${prefix}cron add <expr> <message> — schedule a job\n` +
            `• ${prefix}cron list — list all jobs\n` +
            `• ${prefix}cron cancel <id> — cancel a job\n\n` +
            `Cron expression format: min hour day month weekday\n` +
            `Example: ${prefix}cron add 0 9 * * * Good morning!`
        )
    }

    // ── scaffold ──────────────────────────────────────────────────────────────
    if (command === 'scaffold' || command === 'create' || command === 'init') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        const parts = (text || '').trim().split(/\s+/)
        const type  = parts[0]?.toLowerCase()
        const name  = parts.slice(1).join('-') || type

        if (!type) {
            return reply(
                `╭══〘 *🏗️ SCAFFOLD* 〙═⊷\n` +
                `\n` +
                `Usage: ${prefix}scaffold <type> <name>\n\n` +
                `Types:\n` +
                `• *react* — React 18 + Vite + TailwindCSS\n` +
                `• *next* — Next.js 14 App Router\n` +
                `• *express* — Express 5 REST API\n` +
                `• *fastapi* — Python FastAPI\n` +
                `• *fullstack* — React + Express monorepo\n` +
                `• *discord* — Discord.js v14 bot\n` +
                `• *telegram* — Telegraf.js bot\n` +
                `• *electron* — Electron desktop app\n` +
                `• *cli* — Node.js CLI tool\n` +
                `• *flask* — Python Flask API\n\n` +
                `Example: ${prefix}scaffold express todo-api\n` +
                `╰══════════════════⊷`
            )
        }

        await reply(`⏳ *Scaffolding ${type} project:* \`${name}\`...`)
        ctx.conn.sendMessage(m.chat, { react: { text: '🏗️', key: m.key } }).catch(() => {})

        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'scaffold', type, name }, sender, ctx.conn, m)

        ctx.conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {})
        return reply(result)
    }

    // ── newrepo ───────────────────────────────────────────────────────────────
    if (command === 'newrepo' || command === 'createrepo') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        const parts  = (text || '').trim().split(/\s+/)
        const name   = parts[0]
        const isPriv = parts.includes('--private') || parts.includes('-p')
        const desc   = parts.filter(p => !p.startsWith('-')).slice(1).join(' ')

        if (!name) return reply(`❌ Usage: ${prefix}newrepo <repo-name> [description] [--private]`)

        await reply(`⏳ Creating GitHub repo: *${name}*...`)
        ctx.conn.sendMessage(m.chat, { react: { text: '📁', key: m.key } }).catch(() => {})

        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'create_repo', name, description: desc, private: isPriv }, sender, ctx.conn, m)

        ctx.conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {})
        return reply(result)
    }

    // ── gitpush ───────────────────────────────────────────────────────────────
    if (command === 'gitpush' || command === 'pushrepo') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        // .gitpush <folder> <username/repo> [message]
        const parts   = (text || '').trim().split(/\s+/)
        const folder  = parts[0]
        const repo    = parts[1]
        const message = parts.slice(2).join(' ') || 'feat: update via Bera Agent'

        if (!folder || !repo) return reply(
            `❌ Usage: ${prefix}gitpush <folder> <username/repo> [commit message]\n\n` +
            `Example: ${prefix}gitpush workspace/my-app john/my-app initial commit`
        )

        await reply(`⏳ Pushing \`${folder}\` → \`${repo}\`...`)
        ctx.conn.sendMessage(m.chat, { react: { text: '🚀', key: m.key } }).catch(() => {})

        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'git_push_folder', folder, repo, message }, sender, ctx.conn, m)

        ctx.conn.sendMessage(m.chat, { react: { text: result.includes('✅') ? '✅' : '❌', key: m.key } }).catch(() => {})
        return reply(result)
    }

    // ── pm2list ───────────────────────────────────────────────────────────────
    if (command === 'pm2list' || command === 'pm2ls' || command === 'processes') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        ctx.conn.sendMessage(m.chat, { react: { text: '📊', key: m.key } }).catch(() => {})
        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'pm2_manage', action: 'list' }, sender, ctx.conn, m)
        return reply(result)
    }

    // ── pm2start ──────────────────────────────────────────────────────────────
    if (command === 'pm2start' || command === 'startapp') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        const parts = (text || '').trim().split(/\s+/)
        const name  = parts[0]
        const file  = parts.slice(1).join(' ')

        if (!name || !file) return reply(
            `❌ Usage: ${prefix}pm2start <name> <file>\n\n` +
            `Example: ${prefix}pm2start my-api workspace/my-api/index.js`
        )

        await reply(`⏳ Starting \`${name}\` with PM2...`)
        ctx.conn.sendMessage(m.chat, { react: { text: '▶️', key: m.key } }).catch(() => {})

        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'pm2_manage', action: 'start', name, file }, sender, ctx.conn, m)

        ctx.conn.sendMessage(m.chat, { react: { text: result.includes('✅') ? '✅' : '❌', key: m.key } }).catch(() => {})
        return reply(result)
    }

    // ── pm2stop ───────────────────────────────────────────────────────────────
    if (command === 'pm2stop' || command === 'stopapp') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        const name = (text || '').trim()
        if (!name) return reply(`❌ Usage: ${prefix}pm2stop <name>`)
        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'pm2_manage', action: 'stop', name }, sender, ctx.conn, m)
        return reply(result)
    }

    // ── pm2logs ───────────────────────────────────────────────────────────────
    if (command === 'pm2logs' || command === 'applogs') {
        if (!ctx.isOwner) return reply(`⛔ Owner only.`)
        const parts = (text || '').trim().split(/\s+/)
        const name  = parts[0]
        const lines = parseInt(parts[1]) || 30
        if (!name) return reply(`❌ Usage: ${prefix}pm2logs <name> [lines]\nExample: ${prefix}pm2logs my-api 50`)
        ctx.conn.sendMessage(m.chat, { react: { text: '📋', key: m.key } }).catch(() => {})
        const { executeToolCall } = require('../Library/actions/beraai')
        const result = await executeToolCall({ tool: 'pm2_manage', action: 'logs', name, lines }, sender, ctx.conn, m)
        return reply(result)
    }

    // ══════════════════════════════════════════════════════════════════════
    //  .replit — full Replit-like environment on WhatsApp
    //  Sub-commands: new, list, run, stop, restart, logs, install, uninstall,
    //                env, tree, info, delete, git, deploy, search, templates
    // ══════════════════════════════════════════════════════════════════════
    if (command === 'replit' || command === 'rpl') {
        if (!isOwner) return reply('⛔ Owner only — the Replit environment runs code and shell commands on the host.')
        const R = require('../Library/actions/replit')
        const args  = (text || '').trim().split(/\s+/)
        const sub   = (args[0] || '').toLowerCase()
        const react = (emoji) => conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {})

        // ── help / no sub-command ────────────────────────────────────────
        if (!sub || sub === 'help') {
            return reply(
                `🖥️ *Bera Replit — Cloud Dev on WhatsApp*\n\n` +
                `*Projects:*\n` +
                `• ${prefix}replit new <template> <name> — scaffold project\n` +
                `• ${prefix}replit list — your projects\n` +
                `• ${prefix}replit info <name> — project details\n` +
                `• ${prefix}replit delete <name> — delete project\n\n` +
                `*Run & Logs:*\n` +
                `• ${prefix}replit run <name> — start with PM2\n` +
                `• ${prefix}replit stop <name> — stop process\n` +
                `• ${prefix}replit restart <name> — restart\n` +
                `• ${prefix}replit logs <name> [lines] — view logs\n` +
                `• ${prefix}replit ps — running processes\n\n` +
                `*Packages:*\n` +
                `• ${prefix}replit install <pkgs> [project] — npm/pip install\n` +
                `• ${prefix}replit uninstall <pkgs> [project] — remove\n` +
                `• ${prefix}replit search <query> — search npm packages\n\n` +
                `*Env / Secrets:*\n` +
                `• ${prefix}replit env <project> set KEY=value\n` +
                `• ${prefix}replit env <project> list\n` +
                `• ${prefix}replit env <project> del KEY\n\n` +
                `*Files:*\n` +
                `• ${prefix}replit tree [project] — file tree\n` +
                `• ${prefix}replit grep <project> <pattern> — search in files\n\n` +
                `*Git:*\n` +
                `• ${prefix}replit git <project> init|status|diff|pull\n` +
                `• ${prefix}replit git <project> branch [name]\n\n` +
                `*Deploy:*\n` +
                `• ${prefix}replit deploy <name> — deployment guide\n\n` +
                `• ${prefix}replit templates — list all ${Object.keys(R.TEMPLATES).length} templates\n` +
                `\n_Use ${prefix}shell for interactive terminal_`
            )
        }

        // ── templates ────────────────────────────────────────────────────
        if (sub === 'templates' || sub === 'tpl') {
            return reply(R.listTemplates())
        }

        // ── list projects ────────────────────────────────────────────────
        if (sub === 'list' || sub === 'ls' || sub === 'projects') {
            const projects = R.getProjectList(sender)
            if (!projects.length) return reply(`📂 No projects yet.\n\nCreate one: ${prefix}replit new express-api my-first-api`)
            const lines = projects.map((p, i) => `${i+1}. *${p.name}* (${p.lang})`)
            return reply(`📂 *Your Projects (${projects.length})*\n\n${lines.join('\n')}\n\n_${prefix}replit info <name> for details_`)
        }

        // ── new project ──────────────────────────────────────────────────
        if (sub === 'new' || sub === 'create' || sub === 'init') {
            const template    = args[1] || 'express-api'
            const projectName = args[2] || args[1] || `project-${Date.now().toString(36)}`

            if (!args[1]) return reply(
                `❌ Usage: ${prefix}replit new <template> <name>\n\n` +
                `Example: ${prefix}replit new express-api my-backend\n\n` +
                `Templates: ${Object.keys(R.TEMPLATES).join(', ')}`
            )

            await react('⏳')
            await reply(`🏗️ Scaffolding *${projectName}* from template *${template}*...\n_(installing dependencies, this may take 30–60s)_`)

            const result = await R.createProject(sender, projectName, template)
            if (!result.success) {
                await react('❌')
                return reply(`❌ *Failed:* ${result.error}`)
            }

            await react('✅')
            return reply(
                `✅ *Project Created!*\n\n` +
                `📁 *${result.name}*\n` +
                `🧩 Template: ${result.template}\n` +
                `🔧 Language: ${result.lang}\n` +
                (result.port ? `🌐 Port: ${result.port}\n` : '') +
                `📄 Main: ${result.main}\n\n` +
                `*Files:*\n${result.files.map(f => `  📄 ${f}`).join('\n')}\n\n` +
                (result.install ? `${result.install}\n\n` : '') +
                `*Next steps:*\n` +
                `• ${prefix}replit run ${result.name} — start it\n` +
                `• ${prefix}replit tree ${result.name} — view files\n` +
                `• ${prefix}replit env ${result.name} set KEY=value — add secrets`
            )
        }

        // ── run / start ───────────────────────────────────────────────────
        if (sub === 'run' || sub === 'start') {
            const name = args[1]
            if (!name) return reply(`❌ Usage: ${prefix}replit run <project-name>`)
            await react('▶️')
            const result = await R.startProject(sender, name)
            if (!result.success) {
                await react('❌')
                return reply(`❌ *Start failed:*\n\n${result.output || result.error}`)
            }
            await react('✅')
            return reply(
                `▶️ *${name} started!*\n\n` +
                `${result.output}\n\n` +
                (result.port ? `🌐 Port: ${result.port}\n` : '') +
                `\n• ${prefix}replit logs ${name} — view logs\n` +
                `• ${prefix}replit stop ${name} — stop it`
            )
        }

        // ── stop ──────────────────────────────────────────────────────────
        if (sub === 'stop') {
            const name = args[1]
            if (!name) return reply(`❌ Usage: ${prefix}replit stop <project-name>`)
            await react('⏹️')
            const result = await R.stopProject(sender, name)
            return reply(result.success ? `⏹️ *${name}* stopped.` : `⚠️ ${result.output}`)
        }

        // ── restart ───────────────────────────────────────────────────────
        if (sub === 'restart') {
            const name = args[1]
            if (!name) return reply(`❌ Usage: ${prefix}replit restart <project-name>`)
            await react('🔄')
            const result = await R.restartProject(sender, name)
            return reply(result.success ? `🔄 *${name}* restarted.` : `⚠️ ${result.output}`)
        }

        // ── logs ──────────────────────────────────────────────────────────
        if (sub === 'logs' || sub === 'log') {
            const name  = args[1]
            const lines = parseInt(args[2]) || 40
            if (!name) return reply(`❌ Usage: ${prefix}replit logs <project-name> [lines]`)
            await react('📋')
            const result = await R.getProjectLogs(sender, name, lines)
            return reply(`📋 *Logs: ${name}* (last ${lines} lines)\n\n\`\`\`\n${result.output}\n\`\`\``)
        }

        // ── ps / running processes ─────────────────────────────────────────
        if (sub === 'ps' || sub === 'processes') {
            await react('⚙️')
            const list = await R.listRunningProjects(sender)
            if (!list.length) return reply(`⚙️ No running processes.\n\nStart one: ${prefix}replit run <project-name>`)
            const lines = list.map(p =>
                `${p.status === 'online' ? '🟢' : '🔴'} *${p.name}*  ${p.status}  CPU: ${p.cpu}  RAM: ${p.memory}  Restarts: ${p.restarts}`
            )
            return reply(`⚙️ *Running Processes*\n\n${lines.join('\n')}`)
        }

        // ── install packages ──────────────────────────────────────────────
        if (sub === 'install' || sub === 'add') {
            const pkgs    = args.slice(1).filter(a => !a.startsWith('-'))
            const project = args.find(a => a.startsWith('--project='))?.replace('--project=','')
            if (!pkgs.length) return reply(`❌ Usage: ${prefix}replit install <package> [package2...]\nExample: ${prefix}replit install express axios cors`)
            await react('📦')
            await reply(`📦 Installing *${pkgs.join(', ')}*...`)
            const result = await R.installPackages(sender, pkgs, project)
            await react(result.success ? '✅' : '⚠️')
            return reply(`${result.success ? '✅' : '⚠️'} *${result.manager} install*\n\n\`\`\`\n${result.output}\n\`\`\``)
        }

        // ── uninstall packages ────────────────────────────────────────────
        if (sub === 'uninstall' || sub === 'remove' || sub === 'rm') {
            const pkgs = args.slice(1)
            if (!pkgs.length) return reply(`❌ Usage: ${prefix}replit uninstall <package>`)
            await react('🗑️')
            const result = await R.uninstallPackages(sender, pkgs)
            return reply(`${result.success ? '✅' : '⚠️'} *uninstall*\n\n${result.output}`)
        }

        // ── env vars ──────────────────────────────────────────────────────
        if (sub === 'env' || sub === 'secret' || sub === 'secrets') {
            const project = args[1]
            const action  = (args[2] || '').toLowerCase()

            if (!project || !action) return reply(
                `❌ Usage:\n` +
                `• ${prefix}replit env <project> set KEY=value\n` +
                `• ${prefix}replit env <project> list\n` +
                `• ${prefix}replit env <project> del KEY`
            )

            if (action === 'list' || action === 'ls') {
                const result = R.getEnvVars(sender, project)
                return reply(result.output)
            }

            if (action === 'del' || action === 'delete' || action === 'remove') {
                const key = args[3]
                if (!key) return reply(`❌ Usage: ${prefix}replit env <project> del <KEY>`)
                const result = R.deleteEnvVar(sender, project, key)
                return reply(result.output)
            }

            if (action === 'set' || action === 'add') {
                // Support: .replit env myapp set KEY=value OR .replit env myapp set KEY value
                let rawKv = args.slice(3).join(' ')
                if (!rawKv) return reply(`❌ Usage: ${prefix}replit env <project> set KEY=value`)
                const eqIdx = rawKv.indexOf('=')
                if (eqIdx < 1) return reply(`❌ Format: KEY=value`)
                const key   = rawKv.slice(0, eqIdx).trim()
                const value = rawKv.slice(eqIdx + 1).trim()
                const result = R.setEnvVar(sender, project, key, value)
                return reply(`${result.success ? '✅' : '❌'} ${result.output}`)
            }

            return reply(`❌ Unknown env action '${action}'. Use: set, list, del`)
        }

        // ── file tree ──────────────────────────────────────────────────────
        if (sub === 'tree' || sub === 'files') {
            const project = args[1]
            await react('📁')
            const result = await R.getFileTree(sender, project)
            return reply(result.output)
        }

        // ── grep / search in files ─────────────────────────────────────────
        if (sub === 'grep' || sub === 'find') {
            const project = args[1]
            const pattern = args.slice(2).join(' ')
            if (!project || !pattern) return reply(`❌ Usage: ${prefix}replit grep <project> <pattern>`)
            const result = await R.searchInFiles(sender, project, pattern)
            return reply(result.output)
        }

        // ── project info ───────────────────────────────────────────────────
        if (sub === 'info') {
            const name = args[1]
            if (!name) return reply(`❌ Usage: ${prefix}replit info <project-name>`)
            const result = R.getProjectInfo(sender, name)
            if (!result.success) return reply(`❌ ${result.error}`)
            return reply(
                `📦 *Project: ${result.name}*\n\n` +
                `🧩 Template: ${result.template || 'unknown'}\n` +
                `🔧 Language: ${result.lang}\n` +
                `📄 Main: ${result.main}\n` +
                (result.port ? `🌐 Port: ${result.port}\n` : '') +
                `💾 Size: ${result.size}\n` +
                `📅 Created: ${result.created}\n` +
                `🔀 Git: ${result.hasGit ? '✅ initialized' : '❌ not initialized'}\n` +
                `🔑 Env: ${result.hasEnv ? '✅ .env exists' : '❌ no .env'}\n\n` +
                `*Files:*\n${result.files.slice(0,12).map(f => `  📄 ${f}`).join('\n')}` +
                (result.files.length > 12 ? `\n  ...+${result.files.length - 12} more` : '') +
                `\n\nPath: \`${result.dir}\``
            )
        }

        // ── delete project ─────────────────────────────────────────────────
        if (sub === 'delete' || sub === 'del' || sub === 'remove') {
            const name = args[1]
            if (!name) return reply(`❌ Usage: ${prefix}replit delete <project-name>`)
            await react('🗑️')
            const result = await R.deleteProject(sender, name)
            await react(result.success ? '✅' : '❌')
            return reply(result.output || result.error)
        }

        // ── git operations ─────────────────────────────────────────────────
        if (sub === 'git') {
            const project = args[1]
            const action  = (args[2] || 'status').toLowerCase()
            if (!project) return reply(`❌ Usage: ${prefix}replit git <project> <init|status|diff|pull|branch>`)
            await react('🔀')
            let result
            if (action === 'init')   result = await R.gitInit(sender, project)
            else if (action === 'status') result = await R.gitStatus(sender, project)
            else if (action === 'diff')   result = await R.gitDiff(sender, project)
            else if (action === 'pull')   result = await R.gitPull(sender, project)
            else if (action === 'branch') result = await R.gitBranch(sender, project, args[3])
            else return reply(`❌ Unknown git action '${action}'. Use: init, status, diff, pull, branch`)
            await react(result.success ? '✅' : '❌')
            return reply(`\`\`\`\n${result.output || result.error}\n\`\`\``)
        }

        // ── deploy ─────────────────────────────────────────────────────────
        if (sub === 'deploy') {
            const name = args[1]
            if (!name) return reply(`❌ Usage: ${prefix}replit deploy <project-name>`)
            await react('🚀')
            const result = await R.deployInfo(sender, name)
            return reply(result.output)
        }

        // ── search npm/pypi ────────────────────────────────────────────────
        if (sub === 'search' || sub === 'pkg') {
            const query   = args.slice(1).join(' ')
            const isPypi  = args.includes('--python') || args.includes('--pip')
            if (!query) return reply(`❌ Usage: ${prefix}replit search <query> [--python]\nExample: ${prefix}replit search web scraper`)
            await react('🔍')
            const result = isPypi ? await R.searchPypi(query) : await R.searchNpm(query)
            return reply(result.output)
        }

        return reply(`❓ Unknown sub-command '${sub}'. Type *${prefix}replit* for help.`)
    }

    // ══════════════════════════════════════════════════════════════════════
    //  .shell / .term — interactive persistent terminal session
    //  Every message runs in the user's own persistent working directory
    // ══════════════════════════════════════════════════════════════════════
    if (command === 'shell' || command === 'term' || command === 'terminal') {
        const SM   = require('../Library/lib/sessionManager')
        const react = (emoji) => conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {})

        if (!text || text === 'help') {
            const info = SM.sessionInfo(sender)
            return reply(
                `💻 *Bera Shell — Interactive Terminal*\n\n` +
                `📁 CWD: \`${info.cwd}\`\n` +
                `⏱️ Session: ${info.uptime} old\n` +
                (info.activeProject ? `🏗️ Project: ${info.activeProject}\n` : '') +
                `\n*Usage:*\n` +
                `  ${prefix}shell <command> — run any command\n` +
                `  ${prefix}shell cd <dir> — change directory\n` +
                `  ${prefix}shell history — last 10 commands\n` +
                `  ${prefix}shell status — session info\n` +
                `  ${prefix}shell reset — new session\n\n` +
                `*Examples:*\n` +
                `  ${prefix}shell ls -la\n` +
                `  ${prefix}shell node -e "console.log(1+1)"\n` +
                `  ${prefix}shell python3 --version\n` +
                `  ${prefix}shell npm init -y\n` +
                `  ${prefix}shell git status`
            )
        }

        if (text === 'reset') {
            SM.resetSession(sender)
            return reply(`🔄 Session reset. New workspace: \`${SM.sessionInfo(sender).cwd}\``)
        }

        if (text === 'status' || text === 'info') {
            const info = SM.sessionInfo(sender)
            return reply(
                `💻 *Session Status*\n\n` +
                `📁 CWD: \`${info.cwd}\`\n` +
                `🆔 User ID: ${info.uid}\n` +
                `⏱️ Uptime: ${info.uptime}\n` +
                `🕐 Last active: ${info.lastActive}\n` +
                `📜 History: ${info.historyCount} commands\n` +
                (info.activeProject ? `🏗️ Project: ${info.activeProject}` : '')
            )
        }

        if (text === 'history') {
            const hist = SM.getHistory(sender, 10)
            if (!hist.length) return reply(`📜 No history yet.`)
            const lines = hist.map((h, i) => `${i+1}. \`${h.cmd}\`\n   ${h.output.slice(0,60)}...`)
            return reply(`📜 *Last ${hist.length} commands:*\n\n${lines.join('\n\n')}`)
        }

        // Run the command in session
        await react('⏳')
        const result = await SM.runInSession(sender, text, 30000)
        const info   = SM.sessionInfo(sender)
        await react(result.success ? '✅' : '❌')

        const header = `💻 \`${text}\``
        const footer = `\n📁 ${info.cwd}`
        const body   = result.output ? `\n\`\`\`\n${result.output.slice(0, 2800)}\n\`\`\`` : '\n_(no output)_'

        return reply(`${header}${body}${footer}`)
    }

    return _origHandle(m, ctx)
}
handleWrapper.before = handle.before
handleWrapper.command = ['bera', 'agent', 'chatbot', 'beraclone', 'workspace', 'tagreply', 'transcribe', 'listen', 'beratrigger', 'beratrig', 'beralisten',
    'remember', 'recall', 'memories', 'forget', 'deletememory',
    'berahistory', 'apidocs', 'cron',
    'scaffold', 'create', 'init',
    'newrepo', 'createrepo',
    'gitpush', 'pushrepo',
    'pm2list', 'pm2ls', 'processes',
    'pm2start', 'startapp',
    'pm2stop', 'stopapp',
    'pm2logs', 'applogs',
    'replit', 'rpl',
    'shell', 'term', 'terminal']
handleWrapper.tags = ['ai']
handleWrapper.isBeraAI = true

module.exports = handleWrapper
module.exports.handleAction = handleAction
