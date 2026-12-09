'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn, execFile, execFileSync } = require('child_process')
const { promisify } = require('util')
const { jsonrepair } = require('jsonrepair')
const { getUserWorkspace } = require('../lib/workspace')
const brain = require('./brain')
const github = require('./github')
const { takeScreenshot } = require('./browser')

const execFileAsync = promisify(execFile)
const NPM_REGISTRY = 'https://registry.npmjs.org/'
const pathWithPackageManagers = () => {
    // A service manager can start the bot with a minimal PATH that lacks
    // the package managers (npm lives beside node, or in a tool bin dir),
    // which made validation fail with "npm: not found" for good projects.
    // Prepend any candidate dir that actually contains npm.
    const parts = String(process.env.PATH || '').split(':').filter(Boolean)
    const candidates = [path.dirname(process.execPath), '/opt/hatch-image/bin', '/usr/local/bin', '/opt/homebrew/bin']
    for (const dir of candidates) {
        if (parts.includes(dir)) continue
        try { if (fs.existsSync(path.join(dir, 'npm'))) parts.unshift(dir) } catch {}
    }
    return parts.join(':')
}
const packageManagerEnv = () => ({
    ...process.env,
    PATH: pathWithPackageManagers(),
    npm_config_registry: NPM_REGISTRY,
    NPM_CONFIG_REGISTRY: NPM_REGISTRY,
    YARN_NPM_REGISTRY_SERVER: NPM_REGISTRY
})
const STATE_FILE = process.env.BERA_AGENT_STATE_FILE || path.join(__dirname, '../../Database/agent_os.json')
const now = () => new Date().toISOString()
const notifyProgress = async (options, progress) => {
    try { await options?.onProgress?.(progress) } catch {}
}
const safe = value => String(value || 'project').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'project'
// ── Database mirror (the database is the global store) ──────────────────────
// The JSON file stays as a local cache/fallback, but every save also mirrors
// the state into global.db.data.agentOsState (db.write() throttled — builds
// save often). On load the DB copy WINS when present; when it is absent the
// file is loaded and becomes the migration source the first save uploads.
// Without global.db (tests, child processes) this degrades to file-only.
const DB_STATE_KEY = 'agentOsState'
let _dbWriteTimer = null
const _mirrorToDb = state => {
    try {
        if (!global.db?.data || typeof global.db.write !== 'function') return
        global.db.data[DB_STATE_KEY] = JSON.parse(JSON.stringify(state))
        if (_dbWriteTimer) return
        _dbWriteTimer = setTimeout(() => {
            _dbWriteTimer = null
            try { Promise.resolve(global.db.write()).catch(() => {}) } catch {}
        }, 1500)
        _dbWriteTimer.unref?.()
    } catch {}
}
const _stateFromDb = () => {
    try {
        const s = global.db?.data?.[DB_STATE_KEY]
        if (s && typeof s === 'object' && s.projects && typeof s.projects === 'object') {
            return JSON.parse(JSON.stringify(s))
        }
    } catch {}
    return null
}
const load = () => {
    const fromDb = _stateFromDb()
    if (fromDb) return fromDb
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return { projects: {}, events: [] } }
}
const save = state => { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); _mirrorToDb(state) }
const update = (record, patch) => { Object.assign(record, patch, { updatedAt: now() }); if (!record?.id) return record; const s = load(); s.projects[record.id] = record; save(s); return record }
const projectRoot = (userId, name) => path.join(getUserWorkspace(userId), 'projects', safe(name))
const inside = (root, target) => { const r = path.resolve(root), t = path.resolve(target); return t === r || t.startsWith(`${r}${path.sep}`) }

const command = async (cmd, cwd, timeout = 120000) => {
    try {
        const r = await execFileAsync('/bin/sh', ['-lc', cmd], { cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PATH: pathWithPackageManagers() } })
        return { success: true, output: `${r.stdout || ''}${r.stderr ? `\n${r.stderr}` : ''}`.trim().slice(-12000) }
    } catch (e) {
        return { success: false, output: `${e.stdout || ''}${e.stderr ? `\n${e.stderr}` : ''}`.trim().slice(-12000), error: e.message }
    }
}

const safePackageManagerCommand = raw => {
    const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean)
    const [manager, subcommand, ...args] = tokens
    if (!['npm', 'pnpm', 'yarn'].includes(manager) || !subcommand) return null
    if ((manager === 'npm' || manager === 'pnpm') && subcommand === 'run' && args.length === 1 && ['build', 'test'].includes(args[0])) {
        return { manager, args: ['run', args[0]], script: args[0] }
    }
    if ((manager === 'npm' || manager === 'pnpm') && subcommand === 'test' && args.length === 0) return { manager, args: ['test'], script: 'test' }
    if (manager === 'yarn' && ['build', 'test'].includes(subcommand) && args.length === 0) return { manager, args: [subcommand], script: subcommand }

    const isNpmInstall = manager === 'npm' && ['install', 'i'].includes(subcommand)
    const isPnpmInstall = manager === 'pnpm' && subcommand === 'install'
    const isAdd = (manager === 'pnpm' || manager === 'yarn') && subcommand === 'add'
    if (!isNpmInstall && !isPnpmInstall && !isAdd) return null

    const safeFlags = new Set(['--save-dev', '-D', '--save-prod', '-P', '--save-exact', '-E', '--no-audit', '--no-fund', '--legacy-peer-deps'])
    const packageSpec = /^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9*][a-z0-9._~^*+-]*)?$/i
    let packages = 0
    for (const arg of args) {
        if (safeFlags.has(arg)) continue
        if (!packageSpec.test(arg)) return null
        packages++
    }
    if (isPnpmInstall && packages > 0) return null
    if (isAdd && packages === 0) return null
    return { manager, args: [subcommand, ...args] }
}

const runSafePackageManagerCommand = async (commandInfo, cwd, timeout = 120000) => {
    try {
        const args = commandInfo.args.slice()
        const installCommand = ['install', 'i', 'add'].includes(args[0])
        if (installCommand && commandInfo.manager !== 'yarn' && !args.some(arg => arg.startsWith('--registry='))) {
            args.push(`--registry=${NPM_REGISTRY}`)
        }
        const result = await execFileAsync(commandInfo.manager, args, {
            cwd,
            timeout,
            maxBuffer: 8 * 1024 * 1024,
            env: packageManagerEnv()
        })
        return { success: true, output: `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`.trim().slice(-12000) }
    } catch (error) {
        return { success: false, output: `${error.stdout || ''}${error.stderr ? `\n${error.stderr}` : ''}`.trim().slice(-12000), error: error.message }
    }
}

const installProjectDependencies = (manager, cwd, timeout = 180000) => runSafePackageManagerCommand({
    manager,
    args: manager === 'yarn' ? ['install'] : ['install', '--no-audit', '--no-fund']
}, cwd, timeout)

const inspect = dir => {
    let pkg = null
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) } catch {}
    const scripts = pkg?.scripts || {}
    const manager = fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(dir, 'yarn.lock')) ? 'yarn' : 'npm'
    return {
        packageName: pkg?.name || null,
        manager: pkg ? manager : null,
        scripts,
        buildCommand: scripts.build ? `${manager} run build` : null,
        testCommand: scripts.test ? `${manager} test -- --runInBand` : null,
        startCommand: scripts.start ? `${manager} start` : scripts.dev ? `${manager} run dev -- --host 0.0.0.0` : null,
        files: fs.existsSync(dir) ? fs.readdirSync(dir).slice(0, 100) : []
    }
}

const checkProjectEntrypoint = (dir, info) => {
    let staticSite = false
    try {
        const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
        const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1] || ''
        staticSite = /<html\b[\s\S]*<\/html\s*>/i.test(html) &&
            /<(?:main|header|nav|section|article|form|button|h[1-6]|p|div|canvas|script)\b/i.test(body)
    } catch {}
    const rootScript = ['index.js', 'server.js', 'app.js'].find(file => {
        try { const stat = fs.statSync(path.join(dir, file)); return stat.isFile() && stat.size > 0 } catch { return false }
    })
    const pythonEntrypoint = ['main.py', 'app.py'].find(file => {
        try { const stat = fs.statSync(path.join(dir, file)); return stat.isFile() && stat.size > 0 } catch { return false }
    })
    // A package.json start script only counts as an entrypoint when the
    // file it names actually exists. EduTrack rebuild #11 "passed" with a
    // two-step plan (package.json + mkdir data) because the declaration
    // alone was trusted — the app was an empty shell that then deployed.
    const startTarget = (() => {
        // info.startCommand is normalised to "npm start" — the file the
        // script actually runs lives in package.json's own script text.
        let scriptText = ''
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
            scriptText = String(pkg?.scripts?.start || pkg?.scripts?.dev || '')
        } catch {}
        const m = scriptText.match(/(?:^|\s)node\s+(?:--\S+\s+)*([^\s&;|]+\.js)\b/) || scriptText.match(/([^\s&;|]+\.js)\b/)
        return m ? m[1] : null
    })()
    const startTargetExists = !startTarget || (() => { try { const s = fs.statSync(path.join(dir, startTarget)); return s.isFile() && s.size > 0 } catch { return false } })()
    const packageApp = Boolean(info.manager && (info.startCommand || info.buildCommand)) && startTargetExists
    const success = staticSite || packageApp || Boolean(rootScript) || Boolean(pythonEntrypoint)
    return {
        name: 'project-entrypoint',
        success,
        output: success
            ? 'Found a non-empty application entrypoint at the project root.'
            : startTarget && !startTargetExists
                ? `package.json starts ${startTarget} but that file does not exist in the project — the plan never wrote it. Write the complete ${startTarget} file with the full application.`
                : 'No runnable application entrypoint found at the project root. Add a real root index.html, a package.json with a start/build script, or a root index.js/server.js/app.js/main.py/app.py file; do not hide the application inside an extra project/ or project_root/ folder.',
        rootScript: rootScript || (startTargetExists ? startTarget : null),
        pythonEntrypoint: pythonEntrypoint || null
    }
}

const escapeHtml = value => String(value || '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
const fallbackStaticSite = record => {
    const displayName = String(record.name || 'Bera Project').replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase())
    const task = String(record.task || '')
    const safeName = escapeHtml(displayName)
    if (/portfolio/i.test(`${record.name || ''} ${task}`)) {
        const owner = escapeHtml(displayName.replace(/\s+portfolio$/i, '').replace(/\s+s$/i, '').trim() || 'Your Name')
        return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Personal portfolio for ${owner}"><title>${safeName}</title>
  <style>
    :root{color-scheme:light;--ink:#18231f;--muted:#62716a;--green:#176b52;--paper:#f5f7f2;--line:#dce5de}*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui,sans-serif;color:var(--ink);background:var(--paper)}header,main,footer{width:min(1040px,calc(100% - 40px));margin:auto}header{display:flex;justify-content:space-between;align-items:center;padding:24px 0}header strong{font-size:1.1rem}nav{display:flex;gap:20px}a{color:var(--green);text-decoration:none}.hero{padding:90px 0 76px}.eyebrow{color:var(--green);font-weight:700;letter-spacing:.1em;text-transform:uppercase}.hero h1{max-width:760px;font-size:clamp(2.6rem,8vw,5.5rem);line-height:1.02;letter-spacing:-.05em;margin:14px 0}.hero p,.about p{max-width:650px;color:var(--muted);font-size:1.1rem}.button{display:inline-block;margin-top:16px;padding:12px 20px;border-radius:999px;background:var(--green);color:white}.section{padding:44px 0;border-top:1px solid var(--line)}.section h2{font-size:2rem;margin:0 0 18px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}.card{padding:22px;border:1px solid var(--line);border-radius:18px;background:white}.card h3{margin-top:0}.contact{padding-bottom:80px}@media(max-width:650px){header{align-items:flex-start;gap:12px;flex-direction:column}nav{gap:14px;flex-wrap:wrap}.hero{padding:58px 0}.grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <header><strong>${safeName}</strong><nav aria-label="Main navigation"><a href="#about">About</a><a href="#projects">Projects</a><a href="#contact">Contact</a></nav></header>
  <main>
    <section class="hero"><div class="eyebrow">Portfolio</div><h1>Hi, I’m ${owner}. I make thoughtful things for the web.</h1><p>A little about me, a few projects I’m proud of, and an easy way to get in touch.</p><a class="button" href="#projects">Explore my work</a></section>
    <section class="section about" id="about"><h2>About Me</h2><p>I’m ${owner}, a curious and creative builder who enjoys turning ideas into useful, welcoming experiences. This portfolio is a starting point—replace this text with your own story, skills, and interests.</p></section>
    <section class="section" id="projects"><h2>Selected Projects</h2><div class="grid"><article class="card"><h3>Project One</h3><p>A short description of a project, what it does, and the tools used to build it.</p></article><article class="card"><h3>Project Two</h3><p>A second example highlighting a problem solved or an idea brought to life.</p></article><article class="card"><h3>Project Three</h3><p>A third project. Add a screenshot, a link, or a few details about your contribution.</p></article></div></section>
    <section class="section contact" id="contact"><h2>Let’s connect</h2><p>Have a project or opportunity in mind? I’d be happy to hear from you.</p><a class="button" href="mailto:hello@example.com">hello@example.com</a></section>
  </main><footer><p>© ${new Date().getFullYear()} ${owner}. Built with care.</p></footer>
</body>
</html>`
    }
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safeName}</title><style>body{margin:0;font:16px/1.6 system-ui,sans-serif;background:#f5f7f2;color:#18231f}main{max-width:900px;margin:12vh auto;padding:32px}h1{font-size:clamp(2.5rem,8vw,5rem);line-height:1.05}p{max-width:650px;color:#52615a;font-size:1.15rem}section{padding:24px 0;border-top:1px solid #dce5de}</style></head><body><main><section><p>Welcome</p><h1>${safeName}</h1><p>A starting point for your project. Add your own details and content to make it yours.</p></section><section><h2>About</h2><p>This is a starter template. The design you asked for could not be generated this time — ask Bera AI to rebuild it with the details you want.</p></section><section><h2>Contact</h2><p>Replace this with your preferred contact details.</p></section></main></body></html>`
}

const create = async options => {
    const userId = options.userId || 'shared'
    const name = safe(options.name || 'bera-project')
    const id = options.projectId || `${name}-${crypto.randomBytes(4).toString('hex')}`
    const dir = path.resolve(options.projectDir || projectRoot(userId, name))
    const root = getUserWorkspace(userId)
    if (!inside(root, dir)) return { success: false, error: 'Project path must remain inside the user workspace.' }
    fs.mkdirSync(dir, { recursive: true })
    const record = { id, name, userId, dir, status: 'created', stage: 'workspace', createdAt: now(), updatedAt: now(), task: options.task || options.description || '', plan: null, checks: [], repairs: [], preview: null, github: null, events: [] }
    update(record, {})
    return { success: true, record }
}

const get = id => load().projects[id] || null
const event = (record, type, data = {}) => { record.events = (record.events || []).slice(-99); record.events.push({ type, at: now(), ...data }); update(record, {}) }

const parsePlannerJson = (raw, repairMalformed = false) => {
    const text = String(raw || '').replace(/```(?:json)?/gi, '').trim()
    let inString = false
    let escaped = false
    let depth = 0
    let start = -1
    let lastError = new Error('No JSON object found.')
    const parseCandidate = candidate => {
        let value
        try { value = JSON.parse(candidate) } catch (error) {
            lastError = error
            if (!repairMalformed) return null
            try { value = JSON.parse(jsonrepair(candidate)) } catch (repairError) { lastError = repairError; return null }
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) return { success: true, value }
        lastError = new Error('Planner JSON must be an object.')
        return null
    }
    for (let i = 0; i < text.length; i++) {
        const char = text[i]
        if (inString) {
            if (escaped) escaped = false
            else if (char === '\\') escaped = true
            else if (char === '"') inString = false
            continue
        }
        if (char === '"') inString = true
        else if (char === '{') {
            if (depth === 0) start = i
            depth++
        } else if (char === '}' && depth > 0) {
            depth--
            if (depth === 0) {
                const parsed = parseCandidate(text.slice(start, i + 1))
                if (parsed) return parsed
            }
        }
    }
    if (repairMalformed) {
        const first = text.indexOf('{')
        const last = text.lastIndexOf('}')
        if (first >= 0 && last > first) {
            const parsed = parseCandidate(text.slice(first, last + 1))
            if (parsed) return parsed
        }
    }
    return { success: false, error: lastError }
}

const makePlan = async (record, task, options = {}) => {
    await provisionProjectDatabase(record, { ...options, task: task || record.task })
    const prompt = `You are the planning layer of Bera AI. Create a safe, executable software-project plan.\nReturn JSON only with this shape: {"summary":"...","steps":[{"action":"write_file","path":"relative path","brief":"detailed description of exactly what the file must contain","command":"...","reason":"..."}]}. The action value shown is an example, not a literal for every step.\nRules: each action must be exactly one of write_file, mkdir, install, build, test, shell; never put a list, pipe, or path in action. Put every relative path only in path. All application files must be relative to the project directory below; do not create an extra project/project_root wrapper folder. Use conventional paths such as src/ only beneath that root. Create a real runnable app, not placeholder text. For write_file steps, never include file content or contentBase64; instead give a detailed, self-contained brief describing exactly what that file must contain (every section, with the real names, prices and text to use) — each file is generated separately from its brief. FILE SIZE CAP (hard rule): every single file must be generatable in ONE model response — brief each file to stay under about 6,000 characters of output. For a simple website, one complete root index.html with inline CSS and JS is best. But for any app/system with multiple portals, roles, dashboards or views (e.g. admin + staff + student portals), NEVER put everything in one mega HTML file: split the frontend into separate files under webroot/ (NEVER public/ — the host treats public/ as a static site and will not run the server) — webroot/index.html (landing + login), webroot/admin.html, webroot/staff.html, webroot/student.html (one file per portal/role named in the task), plus shared webroot/styles.css and webroot/app.js that every page links. Each portal file contains ONLY that portal's screens and calls the same backend API; shared CSS/JS lives in the shared files, never duplicated inline. The same cap applies to server.js: keep it compact (terse helpers, seed data as compact arrays) so it fits one response. Write real content for every section the task asks for (real names, real prices, real text) — never placeholder, lorem ipsum, or "add your own content" text, and never copy the task/request text into the page. A website must include a root index.html or a package.json with a working start/build script and its application entrypoint. Every website brief must also carry a design direction: the colour palette and theme treatment from the task (commit to it — e.g. neon means a dark site with glowing accents), Google Fonts pairing, which sections get photos (the file generator has a verified photo library — say 'use library photos for the hero and gallery'), and a mobile-first responsive layout that stacks on phones. Stack contract for ANY server app or system: the plan MUST include a package.json at the project ROOT whose start script runs a server entrypoint file that is ALSO at the project ROOT (server.js) — never put the only entrypoint inside src/. SINGLE-FILE BACKEND RULE: put ALL backend code in that one root server.js — every route, middleware, helper and the data access live in that file; ${dataStoreInstruction(record)}. Never split the backend into src/, routes/, models/, controllers/ or middleware/ files, and never require a relative path that is not a file the plan itself creates at exactly that path — multi-file backends generated file-by-file disagree about paths and crash on boot (Cannot find module). Static frontend files (webroot/*.html/css/js — never public/, the host would serve it static-only and never run server.js) may be separate; server.js must serve them with express.static('webroot'). Use ONLY plain Node.js (built-in http or Express) with static HTML/CSS/JS; never use Vue, React, Angular, Svelte, TypeScript, .vue/.jsx/.tsx files, SQL schema files, bundlers, or any build/compilation step — the app is deployed exactly as written. Never invent deployment tools or commands (no surf, vercel, netlify, or firebase CLIs). Dependency versions: only use real, well-known versions (express ^4.19.2, dotenv ^16.4.5, cors ^2.8.5); never invent a version number — if unsure, use "*" as the version. Only list dependencies the code actually imports, and only packages that really exist on npm (express, dotenv, cors, morgan, bcrypt, jsonwebtoken and similar well-known ones); never invent package names. In briefs for Express servers, specify the built-in express.json() middleware for request bodies — never a body-parser package. All .js files use CommonJS (require/module.exports) — never ESM import/export syntax. Do not plan test files or a test script unless the task explicitly asks for tests. Do not use secrets or delete files; prefer write_file for source changes; use shell only for one standalone npm/pnpm/yarn install/add or build/test command, never chain commands or use node, python, or git. Do not create Git repositories, run git init/add/commit/push, configure remotes, or deploy; Bera handles its local checkpoint after validation and requires separate approval for GitHub/deployment.${record.database?.provisioned ? ` ${databaseContractText(record)} In the server.js brief, specify the pg Pool setup, every table with its columns, and the seed data exactly.` : ''}\nProject directory: ${record.dir}\nExisting inspection: ${JSON.stringify(inspect(record.dir))}\nTask: ${String(task || record.task).slice(0, 12000)}`
    await notifyProgress(options, { phase: 'planning' })
    const result = await brain.chat([{ role: 'system', content: prompt }, { role: 'user', content: String(task || record.task) }], {
        timeout: 45000,
        maxChars: 24000,
        onProviderProgress: progress => notifyProgress(options, { phase: 'ai_provider', ...progress })
    })
    if (!result.success) return { success: false, error: result.error }
    let parsed = parsePlannerJson(result.text)
    if (!parsed.success) {
        await notifyProgress(options, { phase: 'planner_json_recovery' })
        const recovery = await brain.chat([
            { role: 'system', content: 'Repair the malformed planner response into exactly one valid JSON object. Each steps[].action must be exactly one of write_file, mkdir, install, build, test, or shell; choose one value, never copy an alternatives list into the field. Use separate path, brief, and command fields. Preserve the original plan and every value; do not invent or omit steps. Return JSON only, with all strings correctly escaped, no comments, no trailing commas, and no Markdown fences.' },
            { role: 'user', content: `Original project task: ${String(task || record.task).slice(0, 4000)}\nMalformed planner response:\n${String(result.text || '').slice(-18000)}` }
        ], {
            timeout: 45000,
            maxChars: 22000,
            onProviderProgress: progress => notifyProgress(options, { phase: 'planner_json_recovery_provider', ...progress })
        })
        if (!recovery.success) return { success: false, error: `Planner returned malformed JSON; format recovery failed: ${recovery.error}` }
        parsed = parsePlannerJson(recovery.text)
        if (!parsed.success) {
            await notifyProgress(options, { phase: 'planner_json_local_repair' })
            parsed = parsePlannerJson(recovery.text, true)
        }
        if (!parsed.success) {
            await notifyProgress(options, { phase: 'planner_json_regeneration' })
            const regeneration = await brain.chat([
                { role: 'system', content: `${prompt}\nThe previous response could not be parsed. Discard it and create a fresh plan from scratch. Return one compact, valid JSON object only, with no Markdown or explanations. Include only the steps needed to complete the task.` },
                { role: 'user', content: `Generate a fresh valid plan for this task. Previous local JSON repair error: ${parsed.error.message}\nTask: ${String(task || record.task).slice(0, 4000)}\nCurrent project inspection: ${JSON.stringify(inspect(record.dir))}` }
            ], {
                timeout: 45000,
                maxChars: 24000,
                onProviderProgress: progress => notifyProgress(options, { phase: 'planner_json_regeneration_provider', ...progress })
            })
            if (!regeneration.success) return { success: false, error: `Planner JSON remained invalid after local recovery; fresh plan generation failed: ${regeneration.error}` }
            parsed = parsePlannerJson(regeneration.text)
            if (!parsed.success) parsed = parsePlannerJson(regeneration.text, true)
            if (!parsed.success) return { success: false, error: `Planner JSON remained invalid after fresh plan generation: ${parsed.error.message}` }
        }
    }
    // A syntactically valid plan with ZERO steps used to fail the build
    // outright ("Planner returned no steps" — seen live, Kings Kutz,
    // 2026-11-26). Give it the same fresh-generation recovery that
    // malformed JSON gets before giving up.
    if (parsed.success && (!Array.isArray(parsed.value?.steps) || !parsed.value.steps.length)) {
        await notifyProgress(options, { phase: 'planner_empty_regeneration' })
        const regeneration = await brain.chat([
            { role: 'system', content: `${prompt}\nThe previous plan contained no steps at all. Create a fresh plan with concrete steps: for a website, at minimum one write_file step for a complete root index.html (with a detailed brief carrying the real content). Return one compact, valid JSON object only.` },
            { role: 'user', content: `Generate a fresh plan with real steps for this task: ${String(task || record.task).slice(0, 4000)}\nCurrent project inspection: ${JSON.stringify(inspect(record.dir))}` }
        ], {
            timeout: 45000,
            maxChars: 24000,
            onProviderProgress: progress => notifyProgress(options, { phase: 'planner_empty_regeneration_provider', ...progress })
        })
        if (regeneration.success) {
            let reparsed = parsePlannerJson(regeneration.text)
            if (!reparsed.success) reparsed = parsePlannerJson(regeneration.text, true)
            if (reparsed.success && Array.isArray(reparsed.value?.steps) && reparsed.value.steps.length) parsed = reparsed
        }
    }
    // Planners sometimes return the step list under a different key
    // (plan/actions/tasks) — accept those shapes instead of reading
    // them as an empty plan.
    if (parsed.success && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value.steps)) {
        for (const key of ['plan', 'actions', 'tasks', 'items', 'files']) {
            const arr = parsed.value[key]
            if (Array.isArray(arr) && arr.length && arr.some(x => x && typeof x === 'object' && ('action' in x || 'path' in x || 'brief' in x))) {
                parsed = { ...parsed, value: { ...parsed.value, steps: arr } }
                break
            }
        }
    }
    // Last resort (seen live 2026-11-26: Kitee Coffee returned an empty
    // plan twice in a row, regeneration included): synthesize the
    // standard minimal plan deterministically. The per-file generator
    // still writes real content from the task + these briefs, so the
    // build proceeds instead of dying at the planning stage.
    if (parsed.success && (!Array.isArray(parsed.value?.steps) || !parsed.value.steps.length)) {
        await notifyProgress(options, { phase: 'planner_fallback_plan' })
        const taskText = String(task || record.task || '')
        const wantsServer = /\b(api|server|backend|express|node\.?js|dashboard|login|sign[ -]?in|database|booking system|crud)\b/i.test(taskText)
        const steps = wantsServer
            ? [
                { action: 'write_file', path: 'package.json', brief: 'Root package.json for the app described in the project task: name, main server.js, start script "node server.js", and only the well-known dependencies the server code imports (express if needed).' },
                { action: 'write_file', path: 'server.js', brief: 'The complete single-file backend for the app described in the project task: plain CommonJS Node (Express if the task implies it), every route the task needs, ' + dataStoreInstruction(record) + ', serves the static frontend from webroot/ via express.static("webroot"), listens on process.env.PORT.' },
                { action: 'write_file', path: 'webroot/index.html', brief: 'The frontend landing/login page for the app described in the project task: one compact HTML file (under 6000 characters) linking shared styles.css/app.js if the plan creates them, implementing the public sections and login the task asks for, with the real names, prices and text from the task. If the task names multiple portals/roles, this file is ONLY the landing + login — each portal gets its own file (admin.html, staff.html, student.html).' }
            ]
            : [
                { action: 'write_file', path: 'index.html', brief: 'A complete, responsive one-page website for exactly what the project task describes: one self-contained HTML file with inline CSS and JS, every section the task asks for, with the real names, prices and text from the task. No placeholder content.' }
            ]
        parsed = { success: true, value: { summary: 'Deterministic fallback plan (planner returned no steps).', steps, planFallback: true } }
    }
    const plan = parsed.value
    if (!Array.isArray(plan.steps) || !plan.steps.length) return { success: false, error: 'Planner returned no steps.' }
    await notifyProgress(options, { phase: 'planning_complete', provider: result.provider })
    plan.steps = plan.steps.slice(0, 40).map(step => {
        const rawAction = String(step.action || '').trim().toLowerCase()
        const combinedPath = rawAction.match(/^(mkdir|write_file)\s*,\s*(.+)$/)
        const actionAlternatives = rawAction.split('|').map(value => value.trim())
        const contentProvided = Boolean(step.contentBase64 || (typeof step.content === 'string' && step.content.length))
        const chosenFileAction = actionAlternatives.length === 2 && actionAlternatives.includes('write_file') && actionAlternatives.includes('mkdir')
            ? contentProvided ? 'write_file' : 'mkdir'
            : null
        const pathValue = typeof step.path === 'string' && step.path.trim() ? step.path.trim() : combinedPath?.[2]?.trim()
        return {
            ...step,
            action: rawAction === 'git init' ? 'git_init' : combinedPath?.[1] || chosenFileAction || rawAction,
            ...(pathValue ? { path: pathValue } : {}),
            content: step.contentBase64 && !step.content
                ? Buffer.from(String(step.contentBase64).replace(/\s+/g, ''), 'base64').toString('utf8')
                : step.content
        }
    })
    // Deterministic plan guard (ChamaSave Tracker, 2026-12-09: the plan
    // wrote package.json starting server.js but never wrote server.js, and
    // the build burned its repairs on that). A server-shaped plan MUST
    // contain the entrypoint step; inject it here, before any file is
    // generated, instead of discovering the hole at validation.
    {
        const paths = plan.steps.filter(st => st.action === 'write_file').map(st => String(st.path || '').replace(/^\.\//, ''))
        const hasPackage = paths.includes('package.json')
        const hasPublicHtml = paths.some(x => x === 'public/index.html' || x === 'webroot/index.html')
        const hasServer = paths.some(x => ['server.js', 'index.js', 'app.js'].includes(x))
        const hasRootHtml = paths.includes('index.html')
        if ((hasPackage || hasPublicHtml) && !hasServer && !hasRootHtml) {
            plan.steps.push({
                action: 'write_file',
                path: 'server.js',
                brief: 'The complete single-file backend for the app described in the project task: plain CommonJS Node (Express if the task implies it, with express.json() for bodies), every API route the frontend calls, ' + dataStoreInstruction(record) + ', serves the static frontend from webroot/ via express.static("webroot"), listens on process.env.PORT || 3000. This file is the application entrypoint named by package.json — it must exist and run standalone with `node server.js`.'
            })
            if (!hasPackage) {
                plan.steps.unshift({
                    action: 'write_file',
                    path: 'package.json',
                    brief: 'Root package.json: name from the project, main server.js, start script "node server.js", and only the well-known dependencies server.js actually imports (express ^4.19.2, cors ^2.8.5 if used).'
                })
            }
            await notifyProgress(options, { phase: 'plan_entrypoint_injected', path: 'server.js' })
        }
    }
    {
        const before = plan.steps.length
        plan.steps = splitOversizedFrontendSteps(plan.steps, task || record.task)
        if (plan.steps.length !== before) await notifyProgress(options, { phase: 'plan_frontend_split', files: plan.steps.filter(st => st.action === 'write_file').map(st => st.path) })
    }
    record.plan = plan
    record.task = task || record.task
    update(record, { stage: 'planned', status: 'planned' })
    event(record, 'plan_created', { count: plan.steps.length })
    return { success: true, plan }
}

const cleanGeneratedFile = (text, filePath, forContinuation = false) => {
    let value = String(text || '').trim()
    const fence = value.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n?```$/)
    if (fence) value = fence[1].trim()
    // Xcasper sometimes rewrites URLs as Markdown links: [https://x](https://x)
    value = value.replace(/\[((?:https?:\/\/)[^\]\s]+)\]\(\1\)/g, '$1')
    if (!forContinuation && /\.html?$/i.test(String(filePath || '')) && value && !value.startsWith('<')) {
        const firstTag = value.indexOf('<')
        if (firstTag > 0) value = value.slice(firstTag).trim()
    }
    return value
}

const trimOverlap = (existing, chunk) => {
    const max = Math.min(240, existing.length, chunk.length)
    for (let len = max; len >= 24; len--) {
        if (existing.slice(-len) === chunk.slice(0, len)) return chunk.slice(len)
    }
    return chunk
}

// Curated, verified stock photos (Unsplash CDN, HEAD-checked live
// 2026-11-26). The generator may ONLY use URLs from this library —
// invented image URLs are the top cause of broken-image sites.
// Grouped by business category; photoLibraryFor picks by task words.
const PHOTO_LIBRARY = {
    gym: ['1534438327276-14e5300c3a48', '1571902943202-507ec2618e8f', '1517836357463-d25dfeac3438', '1583454110551-21f2fa2afe61'],
    coffee: ['1509042239860-f550ce710b93', '1495474472287-4d71bcdd2085', '1442512595331-e89e73853f31'],
    barber: ['1503951914875-452162b0f3f1', '1585747860715-2ba37e788b70'],
    restaurant: ['1517248135467-4c7edcad34c4', '1414235077428-338989a2e8c0'],
    salon: ['1560066984-138dadb4c035'],
    car: ['1520340356584-f9917d1eea6f', '1558618666-fcd25c85cd64', '1605559424843-9e4c228bf1c2'],
    general: ['1517248135467-4c7edcad34c4', '1509042239860-f550ce710b93', '1560066984-138dadb4c035']
}
const PHOTO_CATEGORIES = [
    ['gym', /\b(gym|fitness|workout|crossfit|yoga|aerobics|training)\b/i],
    ['coffee', /\b(coffee|cafe|café|espresso|bakery)\b/i],
    ['barber', /\b(barber|barbershop|haircut|shave)\b/i],
    ['restaurant', /\b(restaurant|kitchen|food|dining|eatery|grill)\b/i],
    ['salon', /\b(salon|beauty|spa|nails|makeup)\b/i],
    ['car', /\b(car wash|auto|garage|mechanic|detailing|vehicle)\b/i]
]
const photoLibraryFor = (text) => {
    const t = String(text || '')
    for (const [name, re] of PHOTO_CATEGORIES) if (re.test(t)) return PHOTO_LIBRARY[name].map(id => `https://images.unsplash.com/photo-${id}?auto=format&fit=crop&w=1200&q=70`)
    return PHOTO_LIBRARY.general.map(id => `https://images.unsplash.com/photo-${id}?auto=format&fit=crop&w=1200&q=70`)
}

// Mobile-friendliness as a CHECK, not a hope (owner feedback
// 2026-11-26: a working site that was not mobile friendly): the
// entry HTML must carry a viewport meta and at least one CSS
// @media query, or validation fails and the repair loop fixes it.
const responsiveDesignCheck = (record) => {
    const candidates = ['index.html', 'public/index.html', 'webroot/index.html', 'src/index.html']
    const found = candidates.filter(rel => { try { return fs.statSync(path.join(record.dir, rel)).isFile() } catch { return false } })
    if (!found.length) return null
    const problems = []
    for (const rel of found) {
        const html = fs.readFileSync(path.join(record.dir, rel), 'utf8')
        const missing = []
        if (!/name\s*=\s*["']viewport["']/i.test(html)) missing.push('a viewport meta tag')
        if (!/@media/i.test(html)) missing.push('CSS @media queries for small screens')
        if (missing.length) problems.push(`${path.join(record.dir, rel)} is missing ${missing.join(' and ')}`)
    }
    if (problems.length) return { name: 'responsive-design', success: false, output: `Site is not mobile-friendly: ${problems.join('; ')}. Add <meta name="viewport" content="width=device-width, initial-scale=1"> and responsive @media CSS (stacked layouts, fluid grids) for screens under 860px and 520px.` }
    return { name: 'responsive-design', success: true, output: 'Entry HTML has a viewport meta and responsive @media CSS.' }
}

// Deterministic responsive safety net (ChamaSave Tracker, 2026-12-09: the
// generator ignored the @media instruction in its prompt, then two LLM
// repair rounds also failed to add it and the build died at the repair
// limit). Mobile-friendliness is now guaranteed by construction: any
// entry HTML missing the viewport meta or @media CSS gets a standard
// responsive block injected — at write time and again before validation —
// instead of burning repair attempts hoping a model complies.
const RESPONSIVE_STYLE_BLOCK = `<style data-bera-responsive="1">
*{box-sizing:border-box}
img,video,canvas,svg,table{max-width:100%}
body{overflow-x:hidden}
@media (max-width:860px){
  header,nav{flex-wrap:wrap}
  [class*="grid"],[class*="cards"],[class*="row"],[class*="columns"]{grid-template-columns:1fr!important;flex-direction:column}
  main,section,.container,.wrap{width:auto!important;max-width:100%!important;padding-left:16px;padding-right:16px}
  h1{font-size:clamp(1.8rem,8vw,2.6rem)}
  table{display:block;overflow-x:auto}
  button,a,input,select,textarea{min-height:44px}
}
@media (max-width:520px){
  body{font-size:15px}
  h1{font-size:clamp(1.5rem,9vw,2rem)}
  h2{font-size:1.3rem}
  header,nav{gap:8px}
  [class*="grid"],[class*="cards"]{gap:10px}
}
</style>`
const ensureResponsiveHtml = html => {
    let out = String(html || '')
    let changed = false
    if (!/name\s*=\s*["']viewport["']/i.test(out)) {
        const meta = '<meta name="viewport" content="width=device-width, initial-scale=1">'
        if (/<head\b[^>]*>/i.test(out)) out = out.replace(/<head\b[^>]*>/i, m => `${m}\n  ${meta}`)
        else if (/<html\b[^>]*>/i.test(out)) out = out.replace(/<html\b[^>]*>/i, m => `${m}\n<head>${meta}</head>`)
        else out = `${meta}\n${out}`
        changed = true
    }
    if (!/@media/i.test(out)) {
        if (/<\/head>/i.test(out)) out = out.replace(/<\/head>/i, `${RESPONSIVE_STYLE_BLOCK}\n</head>`)
        else if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, `${RESPONSIVE_STYLE_BLOCK}\n</body>`)
        else out = `${out}\n${RESPONSIVE_STYLE_BLOCK}`
        changed = true
    }
    return { html: out, changed }
}
const ensureResponsiveDesign = record => {
    let fixed = 0
    for (const rel of ['index.html', 'public/index.html', 'webroot/index.html', 'src/index.html']) {
        const full = path.join(record.dir, rel)
        let html
        try { html = fs.readFileSync(full, 'utf8') } catch { continue }
        const result = ensureResponsiveHtml(html)
        if (result.changed) { fs.writeFileSync(full, result.html); fixed++ }
    }
    if (fixed) event(record, 'responsive_design_ensured', { files: fixed })
    return fixed
}


// ── Large-file truncation guards (KNP portal, 2026-12-09) ────────────────
// A multi-portal brief (landing + admin + staff + student) was planned as
// ONE public/index.html. No provider returns a file that size in one
// response, continuations never converged, and the build died with "no
// closing </html> tag" after entrypoint/responsive/dependency checks had
// all passed. Three deterministic layers now prevent that:
//   1. splitOversizedFrontendSteps rewrites a single-mega-HTML plan into
//      per-portal files + shared assets before anything is generated.
//   2. healIncompleteHtml closes a truncated file's open script/style/
//      body/html tags in the right order (substantial content only — a
//      stub still fails, plainly).
//   3. fileCompletenessCheck validates every HTML file actually ends
//      complete, naming the file and what is missing.
const PORTAL_ROLES = [
    ['admin', /\b(admin|administrator|superuser)\b/i],
    ['staff', /\b(staff|lecturer|teacher|employee|faculty)\b/i],
    ['student', /\b(student|pupil|learner|trainee)\b/i]
]
const portalRolesIn = text => PORTAL_ROLES.filter(([, re]) => re.test(String(text || ''))).map(([name]) => name)

const splitOversizedFrontendSteps = (steps, taskText) => {
    if (!Array.isArray(steps)) return steps
    const htmlSteps = steps.filter(st => st.action === 'write_file' && /\.html?$/i.test(String(st.path || '')))
    if (htmlSteps.length !== 1) return steps
    const only = htmlSteps[0]
    const brief = String(only.brief || '')
    const roles = portalRolesIn(`${taskText || ''} ${brief}`)
    const multiView = roles.length >= 2 && /\b(portal|dashboard|panel|login|role)/i.test(`${taskText || ''} ${brief}`)
    const hugeBrief = brief.length > 2600
    if (!multiView && !hugeBrief) return steps
    const dir = path.posix.dirname(String(only.path).replace(/\\/g, '/'))
    const prefix = dir === '.' ? '' : `${dir}/`
    const portalRoles = roles.length >= 2 ? roles : ['admin', 'student']
    const shared = 'Link the shared styles.css and app.js (same folder) instead of inlining large CSS/JS. Keep this file under 6000 characters: compact markup, no comments, reuse shared classes/helpers. Call the backend API routes the server exposes; handle login/session via the shared app.js helpers.'
    const replacement = [
        { action: 'write_file', path: `${prefix}styles.css`, brief: `Shared stylesheet for the whole app described in the project task: layout, header/nav, cards, tables, forms, buttons, dashboard sidebar, badges/alerts, and @media queries at 860px and 520px stacking layouts on phones. Commit to the colours/theme in the task. Under 6000 characters, no comments. Original frontend brief for context: ${brief.slice(0, 1200)}` },
        { action: 'write_file', path: `${prefix}app.js`, brief: `Shared browser JavaScript for the whole app: API helper (fetch JSON, error handling), login/logout + session check, role-based redirect to the correct portal page, toast/alert helper, table/form rendering helpers used by every portal page. Plain browser JS, no modules, under 6000 characters. Original frontend brief for context: ${brief.slice(0, 1200)}` },
        { action: 'write_file', path: only.path, brief: `ONLY the public landing page + login for the app described in the project task (hero, about/programmes/services sections named in the task, announcements, contacts, and a login form that redirects each role to its portal page: ${portalRoles.map(r => `${r}.html`).join(', ')}). Do NOT include any portal screens in this file. ${shared} Original frontend brief for context: ${brief.slice(0, 1600)}` },
        ...portalRoles.map(role => ({
            action: 'write_file',
            path: `${prefix}${role}.html`,
            brief: `ONLY the ${role} portal for the app described in the project task: every ${role} screen/feature the task names for this role, and nothing for other roles. ${shared} Original frontend brief for context: ${brief.slice(0, 1600)}`
        }))
    ]
    const out = []
    for (const st of steps) {
        if (st === only) out.push(...replacement)
        else out.push(st)
    }
    return out
}

const htmlCompletenessProblems = html => {
    const text = String(html || '')
    const problems = []
    if (!/<html\b/i.test(text)) problems.push('no opening <html> tag')
    if (!/<\/html>/i.test(text)) problems.push('no closing </html> tag (file was cut off)')
    const count = re => (text.match(re) || []).length
    if (count(/<script\b[^>]*>/gi) > count(/<\/script>/gi)) problems.push('an unclosed <script> tag')
    if (count(/<style\b[^>]*>/gi) > count(/<\/style>/gi)) problems.push('an unclosed <style> tag')
    if (/<body\b/i.test(text) && !/<\/body>/i.test(text)) problems.push('no closing </body> tag')
    return problems
}

const healIncompleteHtml = html => {
    let out = String(html || '')
    if (!/<html\b/i.test(out) || out.trim().length < 800) return { html: out, changed: false }
    if (!htmlCompletenessProblems(out).length) return { html: out, changed: false }
    // Drop a trailing partial tag ("<div class=\"car") left by truncation.
    const lastOpen = out.lastIndexOf('<')
    const lastClose = out.lastIndexOf('>')
    if (lastOpen > lastClose) out = out.slice(0, lastOpen)
    out = out.replace(/\s+$/, '')
    const count = re => (out.match(re) || []).length
    const closers = []
    // Close script/style in reverse order of whichever opened last.
    const openScript = count(/<script\b[^>]*>/gi) > count(/<\/script>/gi)
    const openStyle = count(/<style\b[^>]*>/gi) > count(/<\/style>/gi)
    if (openScript && openStyle) {
        if (out.toLowerCase().lastIndexOf('<script') > out.toLowerCase().lastIndexOf('<style')) closers.push('</script>', '</style>')
        else closers.push('</style>', '</script>')
    } else if (openScript) closers.push('</script>')
    else if (openStyle) closers.push('</style>')
    if (/<body\b/i.test(out) && !/<\/body>/i.test(out)) closers.push('</body>')
    if (!/<\/html>/i.test(out)) closers.push('</html>')
    if (!closers.length) return { html: out, changed: out !== String(html || '') }
    return { html: `${out}\n${closers.join('\n')}\n`, changed: true }
}

const listHtmlFiles = record => {
    const found = []
    for (const rel of ['index.html', 'admin.html', 'staff.html', 'student.html', 'public/index.html', 'public/admin.html', 'public/staff.html', 'public/student.html', 'webroot/index.html', 'webroot/admin.html', 'webroot/staff.html', 'webroot/student.html', 'src/index.html']) {
        try { if (fs.statSync(path.join(record.dir, rel)).isFile()) found.push(rel) } catch {}
    }
    // Any other top-level/public HTML the planner invented.
    for (const sub of ['', 'public', 'webroot']) {
        try {
            for (const name of fs.readdirSync(path.join(record.dir, sub))) {
                if (/\.html?$/i.test(name)) {
                    const rel = sub ? `${sub}/${name}` : name
                    if (!found.includes(rel)) found.push(rel)
                }
            }
        } catch {}
    }
    return found
}

const ensureCompleteHtmlFiles = record => {
    let fixed = 0
    for (const rel of listHtmlFiles(record)) {
        const full = path.join(record.dir, rel)
        let html
        try { html = fs.readFileSync(full, 'utf8') } catch { continue }
        const healed = healIncompleteHtml(html)
        if (healed.changed) { fs.writeFileSync(full, healed.html); fixed++ }
    }
    if (fixed) event(record, 'html_completeness_healed', { files: fixed })
    return fixed
}

const fileCompletenessCheck = record => {
    const files = listHtmlFiles(record)
    if (!files.length) return null
    const problems = []
    for (const rel of files) {
        let html = ''
        try { html = fs.readFileSync(path.join(record.dir, rel), 'utf8') } catch { continue }
        const missing = htmlCompletenessProblems(html)
        if (missing.length) problems.push(`${rel}: ${missing.join(', ')}`)
    }
    if (problems.length) return { name: 'file-completeness', success: false, output: `Incomplete HTML file(s) — generation was cut off: ${problems.join('; ')}. Split large pages into separate files per portal/view (landing + admin.html + staff.html + student.html + shared styles.css/app.js) so each file fits one generation, and end every file with </html>.` }
    return { name: 'file-completeness', success: true, output: `All ${files.length} HTML file(s) are complete (closing </html>, balanced script/style).` }
}

// Parse-check generated JavaScript with node's own parser. Returns the
// first error line, or '' when the code parses.
const jsSyntaxError = (text) => {
    const os = require('os')
    const tmp = path.join(os.tmpdir(), `bera-syntax-${process.pid}-${Math.random().toString(36).slice(2, 8)}.js`)
    try {
        fs.writeFileSync(tmp, text)
        const { execFileSync } = require('child_process')
        execFileSync(process.execPath, ['--check', tmp], { timeout: 15000, stdio: 'pipe' })
        return ''
    } catch (e) {
        const out = String(e.stderr || e.message || 'syntax error')
        return (out.split('\n').find(l => /SyntaxError/.test(l)) || out.split('\n')[2] || 'SyntaxError').trim().slice(0, 300)
    } finally {
        try { fs.unlinkSync(tmp) } catch {}
    }
}

const generateFileContent = async (record, step, options = {}) => {
    const brief = String(step.brief || step.reason || '').trim()
    const isHtml = /\.html?$/i.test(String(step.path || ''))
    const ask = prompt => brain.chat([{ role: 'user', content: prompt }], {
        timeout: 90000,
        providerTimeout: 90000,
        maxChars: 8000,
        onProviderProgress: progress => notifyProgress(options, { phase: 'file_provider', ...progress })
    })
    const finishHtml = value => {
        const idx = value.search(/<\/html>/i)
        return idx >= 0 ? value.slice(0, idx + 7) : null
    }
    const promptLines = [
        `Write the complete file "${step.path}" for this project.`,
        `Project task: ${String(record.task || '').slice(0, 2000)}`,
        brief ? `File brief: ${brief}` : 'The file must fully serve the project task.',
        'Write real content (real names, prices and text) — never placeholder or lorem ipsum, and never copy the task text into the file.',
        isHtml ? null : 'Use plain CommonJS (require/module.exports) — never ESM import/export syntax.',
        isHtml ? null : 'Every variable name must be a valid JavaScript identifier (letters, digits, _ or $ only — never hyphens: write bodyParser, never body-parser).',
        isHtml ? null : 'For Express request bodies use the built-in express.json() and express.urlencoded() — never require a body-parser package.',
        /(^|\/)server\.js$/i.test(String(step.path || '')) && record.database?.provisioned ? databaseContractText(record) : null,
        /(^|\/)server\.js$/i.test(String(step.path || '')) ? 'ENTRYPOINT CONTRACT (validated by actually booting the file): this file must create the app/server AND call listen on process.env.PORT || 3000 bound to 0.0.0.0 with a console.log startup line, unconditionally at top level — never a stub, never listen only inside a condition or an exported function. Running `node server.js` must keep the process alive answering HTTP.' : null,
        'Return ONLY the complete file content: no explanations, no Markdown fences.',
        'SIZE CAP: keep the whole file under about 6000 characters so it fits one response — compact code/markup, no comments, short helper names, seed/sample data as compact arrays. If the brief names shared styles.css/app.js, link them instead of inlining large CSS/JS. Cover the brief essentials completely rather than starting everything and running out of room.',
        ...(isHtml ? [
            'Design it like a professional agency site, not a demo: a sticky header with the business name and nav, a full-width hero, clear section rhythm (generous padding, a centred max-width container), cards with soft shadows and rounded corners, hover transitions, and a footer.',
            'Typography matters: link Google Fonts (fonts.googleapis.com) — one strong display font for headings and one clean font for body text, chosen to fit the theme.',
            'Commit fully to the theme and colours the task names. For a neon theme: near-black background, one vivid accent colour, glowing text-shadow/box-shadow on headings and buttons, dark cards with neon borders. For luxury: dark + gold with serif display type. Never fall back to plain white-and-blue defaults when a theme is given.',
            'MOBILE-FIRST RESPONSIVE (this is validated): include <meta name="viewport" content="width=device-width, initial-scale=1">, design fluid layouts with CSS grid/flexbox (repeat(auto-fit, minmax(...)) for card grids), images at max-width:100%, tap targets at least 44px tall, and @media queries at 860px and 520px that stack columns, shrink headings and keep every section readable on a phone. Nothing may overflow horizontally.',
            `Photos: use ONLY these verified photo URLs for imagery (hero background or img, gallery, cards) — never invent any other image URL: ${photoLibraryFor(`${record.task || ''} ${brief || ''}`).join(' , ')}. Give every img descriptive alt text and loading="lazy" (except a hero img). If a section has no fitting photo, use a rich gradient or inline SVG pattern instead of a fake image.`
        ] : [])
    ].filter(Boolean)
    const first = await ask(promptLines.join('\n'))
    if (!first.success) return { success: false, error: `File generation failed for ${step.path}: ${first.error}` }
    let text = cleanGeneratedFile(first.text, step.path)
    if (!text) return { success: false, error: `File generation returned empty content for ${step.path}.` }
    if (text.includes('\uFFFD')) {
        // Providers occasionally return encoding-damaged text (a file that
        // starts with a replacement character can never parse). One clean
        // retry; after that, fail the step so the repair loop rewrites it.
        const retry = await ask([...promptLines, 'Important: output clean UTF-8 text only, with no corrupted or replacement characters.'].join('\n'))
        if (retry.success) {
            const retryText = cleanGeneratedFile(retry.text, step.path)
            if (retryText && !retryText.includes('\uFFFD')) text = retryText
        }
        if (text.includes('\uFFFD')) return { success: false, error: `File generation for ${step.path} returned corrupted text (invalid characters) twice.` }
    }
    if (!isHtml && /\.(?:m?js|cjs)$/i.test(step.path)) {
        // Generated JS repeatedly died on one stray backtick breaking a
        // template literal (Kings Kutz / Kitee server.js, 2026-11-26):
        // validation caught it, but the fix then depended on the repair
        // planner. Parse-check the file HERE, while fixing is cheap:
        // stitch a continuation when the output was cut off mid-stream,
        // regenerate once with the parser's own error otherwise — and
        // if it STILL does not parse, fail the step. Broken JS must
        // never be written as a "success" (Sparkle Auto Spa,
        // 2026-11-26: an invalid const body-parser require sailed
        // through generation and the build died at validation).
        let syntaxError = jsSyntaxError(text)
        if (syntaxError && /unexpected end of input/i.test(syntaxError)) {
            for (let attempt = 0; attempt < 3 && syntaxError; attempt++) {
                const next = await ask([
                    `Continue writing the file \"${step.path}\" for this project. It was cut off mid-stream.`,
                    `Project task: ${String(record.task || '').slice(0, 2000)}`,
                    brief ? `File brief: ${brief}` : null,
                    'The file so far ends with these exact characters:',
                    '---',
                    text.slice(-600),
                    '---',
                    'Continue EXACTLY from those characters. Do not repeat anything already written, do not explain, and do not use Markdown fences. Output only the continuation, and finish the file completely.'
                ].filter(Boolean).join('\n'))
                if (!next.success) break
                const chunk = cleanGeneratedFile(next.text, step.path, true)
                if (!chunk) break
                text += trimOverlap(text, chunk)
                syntaxError = jsSyntaxError(text)
            }
        }
        if (syntaxError) {
            const retry = await ask([...promptLines, `The previous output failed a JavaScript syntax check: ${syntaxError} Return the complete corrected file; be careful with backticks and template literals, and use only valid variable names.`].join('\n'))
            if (retry.success) {
                const retryText = cleanGeneratedFile(retry.text, step.path)
                if (retryText && !retryText.includes('\uFFFD') && !jsSyntaxError(retryText)) return { success: true, text: retryText }
            }
            return { success: false, error: `Generated JavaScript for ${step.path} is still invalid after regeneration: ${syntaxError}` }
        }
        if (/(^|\/)server\.js$/i.test(String(step.path || '')) && !/\.listen\s*\(/.test(text)) {
            // A server.js with no listen() exits code 0 silently at
            // boot (KNP attempt 4). Attach the listen call when an
            // app/server variable exists; otherwise regenerate once
            // with the contract spelled out, then fail the step.
            const healed = healListenContract(text)
            if (/\.listen\s*\(/.test(healed.source) && !jsSyntaxError(healed.source)) return { success: true, text: healed.source }
            const retry = await ask([...promptLines, 'The previous output had NO listen() call, so the server exited immediately without opening a port. Return the complete file WITH an unconditional top-level listen on process.env.PORT || 3000 bound to 0.0.0.0 and a console.log startup line.'].join('\n'))
            if (retry.success) {
                const retryText = cleanGeneratedFile(retry.text, step.path)
                const retryHealed = retryText ? healListenContract(retryText).source : ''
                if (retryHealed && !retryHealed.includes('\uFFFD') && !jsSyntaxError(retryHealed) && /\.listen\s*\(/.test(retryHealed)) return { success: true, text: retryHealed }
            }
            // Still no listen: return the text anyway — failing the
            // step here kills builds whose other files are fine. The
            // deterministic entrypoint contract guard heals/replaces
            // a stub before boot validation judges the result.
            return { success: true, text }
        }
        return { success: true, text }
    }
    if (!isHtml) return { success: true, text }
    const finished = finishHtml(text)
    if (finished) return { success: true, text: finished }
    // Providers cut long files off mid-stream. Ask for continuations and
    // append them until the file actually reaches </html>, instead of
    // writing a page that stops halfway through its own stylesheet.
    let stalled = 0
    for (let attempt = 0; attempt < 6; attempt++) {
        const next = await ask([
            `Continue writing the file "${step.path}" for this project. It was cut off mid-stream.`,
            `Project task: ${String(record.task || '').slice(0, 2000)}`,
            brief ? `File brief: ${brief}` : null,
            'The file so far ends with these exact characters:',
            '---',
            text.slice(-600),
            '---',
            'Continue EXACTLY from those characters. Do not repeat anything already written, do not explain, and do not use Markdown fences. Output only the continuation, keep it compact, and finish the file completely (end with </html>) in this response if at all possible.'
        ].filter(Boolean).join('\n'))
        if (!next.success) break
        const chunk = cleanGeneratedFile(next.text, step.path, true)
        if (!chunk) break
        const addition = trimOverlap(text, chunk)
        text += addition
        const done = finishHtml(text)
        if (done) return { success: true, text: done }
        // Continuations that repeat themselves never converge (KNP): stop
        // burning calls and fall through to compact regeneration / heal.
        if (addition.trim().length < 80) { if (++stalled >= 2) break } else stalled = 0
    }
    // Sectioned fallback: regenerate THIS file compactly in one response
    // (essentials only, shared assets) instead of stitching a mega-file.
    const compact = await ask([...promptLines, 'IMPORTANT: the previous attempt was cut off because the file was too large. Rewrite it COMPACTLY under 5500 characters: essentials of the brief only, terse markup, link shared styles.css/app.js if named, minimal inline script, and you MUST end with </body></html>.'].join('\n'))
    if (compact.success) {
        const compactText = cleanGeneratedFile(compact.text, step.path)
        const done = compactText && finishHtml(compactText)
        if (done) return { success: true, text: done }
        if (compactText && compactText.length > text.length) text = compactText
    }
    // Last resort: deterministic heal of substantial content — close the
    // open tags in order so the page at least loads complete; the
    // file-completeness check still verifies the result.
    const healed = healIncompleteHtml(text)
    if (healed.changed && !htmlCompletenessProblems(healed.html).length) return { success: true, text: healed.html }
    return { success: false, error: `File generation for ${step.path} stayed incomplete after continuations and compact regeneration (missing: ${htmlCompletenessProblems(text).join(', ') || 'closing </html> tag'}). Split this page into smaller files per portal/view.` }
}

// Make a generated package.json start script honour the host-assigned PORT
// env var instead of a hardcoded port. http-server ignores PORT unless -p is
// passed, so a missing flag is added for it; serve reads PORT natively and is
// left alone. Returns the original text when nothing needs changing.
// Generators routinely invent dependency versions that do not exist
// (express@^17 was written for EduTrack — npm answered ETARGET and the
// whole build died). Two defences: cap absurd majors for packages whose
// real version line is well known, and — for anything else — rewrite the
// exact package npm rejected to "*" and re-validate (fixUnresolvableDependencies).
const DEPENDENCY_MAJOR_CAPS = { express: [5, '^4.19.2'], 'socket.io': [4, '^4.7.5'], dotenv: [16, '^16.4.5'], cors: [2, '^2.8.5'], morgan: [1, '^1.10.0'], nodemon: [3, '^3.1.0'], 'passport-jwt': [4, '^4.0.1'] }
const sanitizeDependencyVersions = pkg => {
    let changed = false
    for (const field of ['dependencies', 'devDependencies']) {
        for (const [name, range] of Object.entries(pkg?.[field] || {})) {
            const cap = DEPENDENCY_MAJOR_CAPS[name]
            if (!cap || typeof range !== 'string') continue
            const major = Number(range.replace(/^[^0-9]*/, '').split('.')[0])
            if (Number.isFinite(major) && major > cap[0]) { pkg[field][name] = cap[1]; changed = true }
        }
    }
    return changed
}
const fixUnresolvableDependencies = (record, failureText) => {
    const text = String(failureText || '')
    // ETARGET: the package exists, the version does not → relax to "*".
    const versionMisses = [...text.matchAll(/No matching version found for ((?:@[^/\s]+\/)?[^@\s]+)@/g)].map(match => match[1])
    // E404: the package does not exist on npm at all (invented names like
    // "minimalistic-serverless-php-sdk-lambda") → "*" cannot help; the only
    // heal is removing it. If the code truly imports it, the app could not
    // run anyway — the package does not exist in the world.
    const missing = [...text.matchAll(/'((?:@[^/'\s]+\/)?[^'@\s]+)@[^']*' is not in this registry/g)].map(match => match[1])
    if ((!versionMisses.length && !missing.length) || !record?.dir) return 0
    const pkgPath = path.join(record.dir, 'package.json')
    if (!fs.existsSync(pkgPath)) return 0
    let pkg
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) } catch { return 0 }
    let fixed = 0
    for (const field of ['dependencies', 'devDependencies']) {
        for (const name of versionMisses) {
            if (pkg?.[field]?.[name] && pkg[field][name] !== '*') { pkg[field][name] = '*'; fixed++ }
        }
        for (const name of missing) {
            if (pkg?.[field]?.[name]) { delete pkg[field][name]; fixed++ }
        }
    }
    if (fixed) {
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
        // Remember packages npm proved do not exist so the dependency
        // guard below never re-adds them and loops install→E404→boot.
        // The repair loop then has to remove/replace the require itself.
        record._rejectedPackages = [...new Set([...(record._rejectedPackages || []), ...missing])]
        event(record, 'unresolvable_dependency_fixed', { versionMisses, missing })
    }
    return fixed
}

// Deterministic dependency guard (Kitale National Polytechnic Portal,
// 2026-12-09: server.js required 'express-session', package.json never
// declared it, install installed only declared deps, boot died with
// "Cannot find module 'express-session'" and LLM repair could not fix
// it). Generated code routinely requires packages the planner forgot to
// declare. Scan the project's own JS for bare require/import specifiers,
// compare with package.json + Node builtins, and declare the missing
// ones BEFORE install/boot — no repair rounds spent rediscovering it.
const NODE_BUILTINS = new Set(require('module').builtinModules.flatMap(name => {
    const bare = name.replace(/^node:/, '')
    return [bare, bare.split('/')[0]]
}))
const KNOWN_GOOD_VERSIONS = {
    express: '^4.19.2', 'express-session': '^1.18.0', 'cookie-parser': '^1.4.6',
    'body-parser': '^1.20.2', cors: '^2.8.5', dotenv: '^16.4.5', morgan: '^1.10.0',
    helmet: '^7.1.0', compression: '^1.7.4', 'method-override': '^3.0.0',
    'express-rate-limit': '^7.4.0', 'express-validator': '^7.1.0', ejs: '^3.1.10',
    'express-ejs-layouts': '^2.5.1', bcryptjs: '^2.4.3', bcrypt: '^5.1.1',
    jsonwebtoken: '^9.0.2', passport: '^0.7.0', 'passport-local': '^1.0.0',
    'connect-flash': '^0.1.1', multer: '^1.4.5-lts.1', nodemailer: '^6.9.14',
    'socket.io': '^4.7.5', ws: '^8.17.1', axios: '^1.7.2', 'node-fetch': '^2.7.0',
    uuid: '^9.0.1', nanoid: '^3.3.7', chalk: '^4.1.2', lowdb: '^1.0.0',
    lodash: '^4.17.21', dayjs: '^1.11.12', moment: '^2.30.1', joi: '^17.13.3',
    zod: '^3.23.8', pg: '^8.12.0', mysql2: '^3.10.0', serve: '^14.2.4',
    pdfkit: '^0.15.0', exceljs: '^4.4.0', 'csv-parser': '^3.0.0', qrcode: '^1.5.4'
}
const packageNameFromSpecifier = spec => {
    const name = String(spec || '').trim()
    if (!name || name.startsWith('.') || name.startsWith('/') || name.startsWith('node:')) return null
    const parts = name.split('/')
    const pkgName = name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkgName)) return null
    if (NODE_BUILTINS.has(pkgName)) return null
    return pkgName
}
// Strip // and /* */ comments (string-aware) so a package named only in
// a comment is never added as a dependency.
const stripJsComments = source => {
    let out = ''
    let quote = null
    for (let i = 0; i < source.length; i++) {
        const ch = source[i]
        const next = source[i + 1]
        if (quote) {
            out += ch
            if (ch === '\\') { out += next || ''; i++ }
            else if (ch === quote) quote = null
            continue
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; continue }
        if (ch === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i++; out += '\n'; continue }
        if (ch === '/' && next === '*') { i += 2; while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++; i++; out += ' '; continue }
        out += ch
    }
    return out
}
const extractRequiredPackages = source => {
    const clean = stripJsComments(String(source || ''))
    const found = new Set()
    const patterns = [
        /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
        /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /\bexport\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g
    ]
    for (const pattern of patterns) {
        for (const match of clean.matchAll(pattern)) {
            const pkgName = packageNameFromSpecifier(match[1])
            if (pkgName) found.add(pkgName)
        }
    }
    return [...found]
}
const scanProjectPackages = dir => {
    const found = new Set()
    let files = 0
    const walk = (current, depth) => {
        if (depth > 4 || files >= 200) return
        let entries = []
        try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
            // public/ is browser code; node_modules is not the project's.
            if (['node_modules', '.git', 'public', '.bera-revisions'].includes(entry.name)) continue
            const full = path.join(current, entry.name)
            if (entry.isDirectory()) { walk(full, depth + 1); continue }
            if (!/\.(?:js|cjs|mjs)$/i.test(entry.name)) continue
            try {
                if (fs.statSync(full).size > 512000) continue
                files++
                for (const pkgName of extractRequiredPackages(fs.readFileSync(full, 'utf8'))) found.add(pkgName)
            } catch {}
        }
    }
    if (dir) walk(dir, 0)
    return [...found].sort()
}
const findMissingDependencies = record => {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(record.dir, 'package.json'), 'utf8'))
        const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})])
        const rejected = new Set(record._rejectedPackages || [])
        return scanProjectPackages(record.dir).filter(name => !declared.has(name) && !rejected.has(name))
    } catch { return [] }
}
// Declare every package the code requires but package.json forgot (plus
// any names a boot failure proved missing). Known packages get a pinned
// known-good range (several popular ones went ESM-only in later majors,
// which would crash a CommonJS server); anything else gets "*", which
// npm resolves to the latest stable. Returns the names added.
const ensureProjectDependencies = (record, extraNames = []) => {
    try {
        if (!record?.dir) return []
        const pkgPath = path.join(record.dir, 'package.json')
        if (!fs.existsSync(pkgPath)) return []
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})])
        const rejected = new Set(record._rejectedPackages || [])
        const wanted = [...new Set([
            ...scanProjectPackages(record.dir),
            ...extraNames.map(packageNameFromSpecifier).filter(Boolean)
        ])].filter(name => !declared.has(name) && !rejected.has(name)).sort()
        if (!wanted.length) return []
        pkg.dependencies = pkg.dependencies || {}
        for (const name of wanted) pkg.dependencies[name] = KNOWN_GOOD_VERSIONS[name] || '*'
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
        event(record, 'missing_dependencies_declared', { added: wanted })
        return wanted
    } catch { return [] }
}
// Boot-failure heal: "Cannot find module 'express-session'" names the
// exact package — declare it so the next install+boot succeeds, instead
// of spending an LLM repair round on a one-line manifest fix. Relative
// specifiers ('./db') are cross-file mistakes, not packages: left for
// the repair loop. Names npm already proved nonexistent stay rejected.
const fixMissingModuleDependencies = (record, failureText) => {
    const names = [...String(failureText || '').matchAll(/Cannot find module '([^']+)'/g)]
        .map(match => packageNameFromSpecifier(match[1])).filter(Boolean)
    if (!names.length) return 0
    return ensureProjectDependencies(record, names).length
}

// Deterministic auth-middleware alias guard (same KNP build, next layer
// down: once express-session was declared, boot died with "ReferenceError:
// isAdmin is not defined" — the generated server defined requireAuth /
// requireRole(role) but its routes used isAdmin, isStaff, isStudent,
// isAdminOrStaff… which were never defined). Scan route registrations
// for undefined role-guard identifiers and inject real session-role
// middleware for them before boot, instead of burning repair rounds
// one ReferenceError at a time.
const ROLE_SYNONYMS = { administrator: 'admin', lecturer: 'staff', teacher: 'staff', pupil: 'student' }
const KNOWN_ROLES = new Set(['admin', 'staff', 'student', 'finance', 'registrar', 'hod', 'user'])
const rolesFromGuardName = name => {
    const stripped = String(name).replace(/^(?:is|require|ensure|check|auth)/, '')
    if (!stripped || /^(?:Authenticated|Auth|LoggedIn|Login)$/.test(stripped)) return []
    const parts = stripped.split(/(?:Or|And)/).map(part => part.toLowerCase()).map(part => ROLE_SYNONYMS[part] || part)
    return parts.length && parts.every(part => KNOWN_ROLES.has(part)) ? parts : null
}
const findUndefinedAuthGuards = source => {
    const clean = stripJsComments(String(source || ''))
    const used = new Set()
    for (const match of clean.matchAll(/\b(?:app|router)\.(?:get|post|put|delete|patch|all|use)\s*\(([^)]*)\)/g)) {
        for (const ident of match[1].matchAll(/(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=,|$)/g)) used.add(ident[1])
    }
    return [...used].filter(name => {
        if (!/^(?:is|require|ensure|check|auth)[A-Z]/.test(name)) return false
        if (rolesFromGuardName(name) === null) return false
        const defined = new RegExp(`\\b(?:const|let|var|function|class)\\s+${name}\\b`).test(clean) ||
            new RegExp(`\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=`).test(clean)
        return !defined
    }).sort()
}
const ensureAuthMiddlewareAliases = record => {
    try {
        if (!record?.dir) return []
        const candidates = ['server.js', 'index.js', 'app.js', 'main.js', 'src/server.js', 'src/index.js', 'src/app.js']
        const injected = []
        for (const rel of candidates) {
            const full = path.join(record.dir, rel)
            if (!fs.existsSync(full)) continue
            const source = fs.readFileSync(full, 'utf8')
            const guards = findUndefinedAuthGuards(source)
            if (!guards.length) continue
            const block = [
                '// Role-guard middleware injected by Bera AI: routes referenced',
                '// these guards but the generated code never defined them.',
                ...guards.map(name => {
                    const roles = rolesFromGuardName(name)
                    const check = roles.length
                        ? `[${roles.map(role => `'${role}'`).join(', ')}].includes(req.session.user.role)`
                        : 'true'
                    return `const ${name} = (req, res, next) => { if (req.session && req.session.user && ${check}) return next(); return res.status(req.session && req.session.user ? 403 : 401).json({ error: 'Access denied. Please log in with the right account.' }); };`
                }),
                ''
            ].join('\n')
            // Insert before the first route registration so every route
            // below can use the guards; session middleware is already set
            // up above the routes in generated servers.
            const routeAt = source.search(/\b(?:app|router)\.(?:get|post|put|delete|patch|all)\s*\(/)
            const next = routeAt >= 0 ? source.slice(0, routeAt) + block + source.slice(routeAt) : block + source
            fs.writeFileSync(full, next)
            injected.push(...guards)
        }
        if (injected.length) event(record, 'auth_middleware_aliases_injected', { guards: injected })
        return injected
    } catch { return [] }
}

// ── Auto-database provisioning (Neon schema-per-project) ───────────────────
// Approved by Bera 2026-12-09 after seeing NexusCloud-style database
// hosting: builds that need persistent data get an isolated Postgres
// schema in the bot's existing Neon database (like knp_portal /
// cinemax_api), provisioned BEFORE generation so the model writes real
// pg code against it, and DATABASE_URL + DB_SCHEMA are injected into
// the BeraHost deployment env at publish time. The connection string
// itself never enters the project repo, the plan, the logs, or a
// WhatsApp message. If Neon is unreachable the build degrades honestly
// to a file store and says so — no fake persistence claims.
const briefNeedsDatabase = task => {
    const text = String(task || '')
    if (!text.trim()) return false
    const strong = /\b(portals?|dashboards?|management system|crud|database|log[ -]?in|sign[ -]?in|sign[ -]?up|user accounts?|admin panel|back ?office)\b/i
    const dataVerbs = /\b(store|save|persist|record|track|manage|register|book|approve|publish)\b[^.]{0,60}\b(data|records?|students?|staff|members?|fees?|payments?|bookings?|inventory|contributions?|attendance|results?|marks?|applications?|hostels?|orders?|products?|customers?|employees?|patients?|loans?)\b/i
    const survives = /\b(survive|persist|keep|retain)\b[^.]{0,40}\b(refresh|restart|redeploy)/i
    if (strong.test(text) || dataVerbs.test(text) || survives.test(text)) return true
    // A plain brochure/landing/portfolio site with none of the signals
    // above stays static — no schema is provisioned for it.
    return false
}
// Schema name is derived from the project slug plus a short hash of the
// project id, so two users building "school-portal" never share tables.
// Sanitized to a plain Postgres identifier (lowercase, underscores).
const projectDbSchema = record => {
    if (record?.database?.schema) return record.database.schema
    const slug = safe(record?.name || 'project').replace(/-/g, '_').slice(0, 40) || 'project'
    const hash = crypto.createHash('sha256').update(String(record?.id || `${record?.userId || ''}:${record?.name || ''}`)).digest('hex').slice(0, 6)
    return `proj_${slug}_${hash}`.slice(0, 63)
}
const databaseContractText = record => {
    const schema = projectDbSchema(record)
    return `DATABASE CONTRACT (a real Postgres database is already provisioned for this project): use the "pg" package (declare it in package.json dependencies). Connect EXACTLY like this: const DB_SCHEMA = process.env.DB_SCHEMA || '${schema}'; const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }); pool.on('connect', c => c.query('SET search_path TO "' + DB_SCHEMA + '", public')); — do NOT pass search_path as a Pool "options" startup parameter, the database pooler rejects it and the server crashes on boot. NEVER hardcode a connection string or password — DATABASE_URL and DB_SCHEMA come from the environment at runtime. On boot, create every table with CREATE TABLE IF NOT EXISTS and seed demo data idempotently (INSERT ... ON CONFLICT DO NOTHING or check-then-insert), so restarts and redeploys keep existing data. All reads/writes go through Postgres — do NOT store app data in a JSON file or in memory. Keep queries compact and parameterized ($1, $2...).`
}
const fileStoreText = 'store data in a JSON file under data/ (or in memory)'
const dataStoreInstruction = record => record?.database?.provisioned
    ? 'store ALL app data in the provisioned Postgres database (see DATABASE CONTRACT below) — never in a JSON file or in memory'
    : fileStoreText
const provisionProjectDatabase = async (record, options = {}) => {
    try {
        if (!record) return null
        if (record.database?.provisioned) return record.database
        const task = options.task || record.task || ''
        if (!briefNeedsDatabase(task)) return null
        const schema = projectDbSchema(record)
        if (process.env.BERA_AGENT_DB === '0' && !options.databaseUrl && !options.pgPoolFactory) {
            record.database = { needed: true, provisioned: false, schema, fallback: 'file', reason: 'database provisioning disabled (BERA_AGENT_DB=0)' }
            update(record, {})
            return record.database
        }
        const connectionString = options.databaseUrl || process.env.DATABASE_URL
        if (!connectionString && !options.pgPoolFactory) {
            record.database = { needed: true, provisioned: false, schema, fallback: 'file', reason: 'DATABASE_URL is not configured on the bot' }
            update(record, {})
            return record.database
        }
        let pool = null
        try {
            if (options.pgPoolFactory) pool = options.pgPoolFactory(connectionString)
            else {
                const { Pool } = require('pg')
                pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000, query_timeout: 10000 })
            }
            // Schema name is sanitized above; quote it as an identifier.
            await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
            record.database = { needed: true, provisioned: true, schema, provisionedAt: now() }
            event(record, 'database_provisioned', { schema })
        } catch (error) {
            // Honest degradation: build proceeds on a file store and the
            // final message says so. Error text is scrubbed of anything
            // that looks like a connection string before it is stored.
            const reason = String(error?.message || error).replace(/postgres(?:ql)?:\/\/\S+/gi, '[connection string hidden]').slice(0, 200)
            record.database = { needed: true, provisioned: false, schema, fallback: 'file', reason }
            event(record, 'database_provision_failed', { schema, reason })
        } finally {
            try { await pool?.end() } catch {}
        }
        update(record, {})
        return record.database
    } catch { return null }
}
// Dropping a project's schema destroys its data, so it only ever runs
// on an explicit owner request (agent_os action "drop_database" with
// ownerAuthorized) — never automatically on rebuild, revise or delete.
const dropProjectDatabase = async (record, options = {}) => {
    if (options.ownerAuthorized !== true) return { success: false, error: 'Dropping a project database requires an explicit owner-approved action.' }
    const schema = record?.database?.schema
    if (!schema) return { success: false, error: 'This project has no provisioned database schema recorded.' }
    const connectionString = options.databaseUrl || process.env.DATABASE_URL
    if (!connectionString && !options.pgPoolFactory) return { success: false, error: 'DATABASE_URL is not configured on the bot.' }
    let pool = null
    try {
        if (options.pgPoolFactory) pool = options.pgPoolFactory(connectionString)
        else {
            const { Pool } = require('pg')
            pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000, query_timeout: 15000 })
        }
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        record.database = { needed: true, provisioned: false, schema, droppedAt: now() }
        event(record, 'database_dropped', { schema })
        update(record, {})
        return { success: true, schema }
    } catch (error) {
        return { success: false, error: String(error?.message || error).replace(/postgres(?:ql)?:\/\/\S+/gi, '[connection string hidden]').slice(0, 200) }
    } finally {
        try { await pool?.end() } catch {}
    }
}
// Env injected into local boot validation and the BeraHost deployment.
// Values travel by process/deployment env only — never into files.
const databaseEnvVars = record => {
    if (!record?.database?.provisioned) return {}
    const url = process.env.DATABASE_URL
    if (!url) return {}
    return { DATABASE_URL: url, DB_SCHEMA: record.database.schema }
}
const databaseNote = record => {
    const db = record?.database
    if (!db?.needed) return ''
    if (db.provisioned) return `\n🗄️ Database: Postgres schema ${db.schema} provisioned — data persists across restarts and redeploys.`
    return `\n⚠️ Database: provisioning failed (${db.reason || 'unreachable'}), so this build uses a local file store — data may not survive redeploys.`
}
const projectServerFiles = record => ['server.js', 'index.js', 'app.js', 'main.js', 'src/server.js', 'src/index.js', 'src/app.js']
    .filter(rel => { try { return fs.statSync(path.join(record.dir, rel)).isFile() } catch { return false } })
// Every server-side JS file in the project — the data layer often lives
// in db.js / lib/db.js, not the entrypoint (KNP 2026-12-09: pg usage in
// db.js was invisible to the wiring heal and the persistence check,
// which then falsely claimed the server "never uses pg"). Static
// frontend folders are excluded: browser JS mentioning pg is not a
// data layer.
const projectJsFiles = record => {
    const found = []
    if (!record?.dir) return found
    const walk = (dir, rel, depth) => {
        if (depth > 3) return
        let entries = []
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
            if (entry.name === 'node_modules' || entry.name === '.git') continue
            const childRel = rel ? `${rel}/${entry.name}` : entry.name
            if (entry.isDirectory()) {
                if (['webroot', 'public', 'dist', 'build'].includes(entry.name)) continue
                walk(path.join(dir, entry.name), childRel, depth + 1)
                continue
            }
            if (/\.(?:js|cjs|mjs)$/i.test(entry.name)) found.push(childRel)
        }
    }
    walk(record.dir, '', 0)
    return found.sort()
}
// Parse-check generated/healed JS exactly the way Node will load it.
// Deterministic heals must never ship code they broke: callers compare
// before/after and revert a heal that does not parse.
const jsSyntaxOk = (source, rel = 'file.js') => {
    try {
        const esm = /\.mjs$/i.test(rel) || /^\s*(?:import|export)\s/m.test(source)
        execFileSync(process.execPath, [...(esm ? ['--input-type=module'] : []), '--check', '-'], { input: source, stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 })
        return true
    } catch { return false }
}
// Generation artifacts: a trailing stub line assigning an undeclared
// decoder placeholder (KNP db.js ended with
// `const CODES_MAT0 = base64_decode_1019`) parses fine but throws
// ReferenceError the moment the module loads, killing boot. Remove
// such a line only when the declared name is never referenced again.
const stripGenerationArtifacts = record => {
    let stripped = 0
    try {
        if (!record?.dir) return 0
        for (const rel of projectJsFiles(record)) {
            const full = path.join(record.dir, rel)
            let source = ''
            try { source = fs.readFileSync(full, 'utf8') } catch { continue }
            const next = source.split('\n').filter(line => {
                const m = line.match(/^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*(?:base64_decode|base64Decode|decode_base64)_?\d*\s*;?\s*$/)
                if (!m) return true
                const refs = source.match(new RegExp(`\\b${m[1]}\\b`, 'g')) || []
                return refs.length > 1
            }).join('\n')
            // Write when the result parses, or when the original did
            // not parse either (removing an artifact line cannot make
            // broken code worse; the wiring heal/repair fixes the rest).
            if (next !== source && (jsSyntaxOk(next, rel) || !jsSyntaxOk(source, rel))) { fs.writeFileSync(full, next); stripped++ }
        }
        if (stripped) event(record, 'generation_artifacts_stripped', { files: stripped })
    } catch {}
    return stripped
}
// Secret guard: a generated file must never carry a real connection
// string into the repo. Replace any quoted postgres URL that embeds a
// password with the env lookup it should have used.
const scrubConnectionStrings = record => {
    let scrubbed = 0
    try {
        if (!record?.dir) return 0
        const walk = (dir, depth) => {
            if (depth > 3) return
            let entries = []
            try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
            for (const entry of entries) {
                if (entry.name === 'node_modules' || entry.name === '.git') continue
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) { walk(full, depth + 1); continue }
                if (!/\.(?:js|json|html?|env|txt|md)$/i.test(entry.name) && !entry.name.startsWith('.env')) continue
                let source = ''
                try { source = fs.readFileSync(full, 'utf8') } catch { continue }
                const next = source.replace(/(['"`])postgres(?:ql)?:\/\/[^'"`\s]+:[^'"`\s@]+@[^'"`\s]+\1/g, () => { scrubbed++; return 'process.env.DATABASE_URL' })
                if (next !== source) fs.writeFileSync(full, next)
            }
        }
        walk(record.dir, 0)
        if (scrubbed) event(record, 'connection_strings_scrubbed', { count: scrubbed })
    } catch {}
    return scrubbed
}
// Deterministic wiring heal: code that uses pg but forgot the schema
// search_path (or the env connection string) gets it injected instead
// of burning LLM repair rounds. Scans every project JS file — the
// Pool usually lives in db.js, not the entrypoint. Every edit is
// parse-checked before writing; a heal that would break syntax is
// reverted and left for the repair loop with the original failure.
const PG_USAGE = /(?:require\(\s*['"]pg['"]\s*\)|from\s+['"]pg['"]|import\s*\(\s*['"]pg['"]\s*\))/
const ensureDatabaseWiring = record => {
    let healed = 0
    try {
        if (!record?.dir || !record.database?.provisioned) return 0
        const schema = record.database.schema
        if (!/^[A-Za-z_][\w$]*$/.test(schema || '')) return 0
        for (const rel of projectJsFiles(record)) {
            const full = path.join(record.dir, rel)
            let source = ''
            try { source = fs.readFileSync(full, 'utf8') } catch { continue }
            const original = source
            // Model typo seen live (KNP db.js): Pool destructured from
            // require('po') in a file that clearly builds a pg Pool
            // against DATABASE_URL/search_path. Unambiguous — fix it.
            if (!PG_USAGE.test(source) && /\{[^}]*\b(?:Pool|Client)\b[^}]*\}\s*=\s*require\(\s*['"]po['"]\s*\)/.test(source)
                && /new\s+(?:Pool|Client)\s*\(/.test(source) && /(?:DATABASE_URL|search_path)/.test(source)) {
                source = source.replace(/(require\(\s*['"])po(['"]\s*\))/, '$1pg$2')
            }
            if (!PG_USAGE.test(source)) continue
            // The Neon pooler rejects search_path as a startup parameter
            // (options: '-c search_path=...') — that exact shape crashes
            // boot, so strip it and use SET on connect instead.
            source = source.replace(/\s*options:\s*['"]-c search_path=[^'"]*['"]\s*(?:\+\s*\([^)]*\))?\s*,?/g, '')
            source = source.replace(/\s*options:\s*['"]-c search_path=['"]\s*\+\s*\(process\.env\.DB_SCHEMA[^)]*\)\s*,?/g, '')
            // Normalize a model-copied connect line that arrived broken
            // (KNP db.js: extra closing paren + wrong receiver
            // `c => C.query(...)` — SyntaxError at boot). Anchored to
            // the exact search_path shape, so it cannot eat real code.
            source = source.replace(
                /(\b[\w$]+)\.on\(\s*(['"])connect\2\s*,\s*\(?\s*([\w$]+)\s*\)?\s*=>\s*[\w$]+\.query\(\s*(['"])SET search_path TO "\4\s*\+\s*([\w$]+)\s*\+\s*(['"])", public\6\s*\)\s*\)\s*\)?\s*;/g,
                (m, poolVar, _q1, param, _q2, schemaVar) => `${poolVar}.on('connect', ${param} => ${param}.query('SET search_path TO "' + ${schemaVar} + '", public'));`
            )
            if (!/process\.env\.DATABASE_URL/.test(source) && /new\s+(Pool|Client)\s*\(\s*\{/.test(source) && !/connectionString\s*:/.test(source)) {
                source = source.replace(/new\s+(Pool|Client)\s*\(\s*\{/, (m, ctor) => `new ${ctor}({\n  connectionString: process.env.DATABASE_URL,`)
            }
            source = source.replace(/new\s+(Pool|Client)\s*\(\s*\)/, (m, ctor) => `new ${ctor}({ connectionString: process.env.DATABASE_URL })`)
            if (!/SET search_path/.test(source)) {
                const decl = source.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+(?:Pool|Client)\s*\(/)
                if (decl) {
                    // Insert after the constructor statement, found by
                    // balanced-paren scan — the first ';' in the file
                    // can sit inside the options object or a later
                    // statement, which used to land the injection in
                    // syntactically impossible places.
                    let depth = 0
                    let stmtEnd = -1
                    for (let i = decl.index + decl[0].length - 1; i < source.length; i++) {
                        if (source[i] === '(') depth++
                        else if (source[i] === ')' && --depth === 0) { stmtEnd = i + 1; break }
                    }
                    if (stmtEnd >= 0) {
                        if (source[stmtEnd] === ';') stmtEnd++
                        const declareSchema = /(?:const|let|var)\s+DB_SCHEMA\b/.test(source)
                            ? ''
                            : `\nconst DB_SCHEMA = (process.env.DB_SCHEMA || '${schema}').replace(/[^A-Za-z0-9_$]/g, '');`
                        const inject = `${declareSchema}\n${decl[1]}.on('connect', c => c.query('SET search_path TO "' + DB_SCHEMA + '", public'));`
                        source = source.slice(0, stmtEnd) + inject + source.slice(stmtEnd)
                    }
                }
            }
            if (source !== original) {
                if (jsSyntaxOk(source, rel)) { fs.writeFileSync(full, source); healed++ }
                else event(record, 'database_wiring_heal_reverted', { file: rel, reason: 'heal would break syntax; left for repair' })
            }
        }
        if (healed) event(record, 'database_wiring_healed', { files: healed })
    } catch {}
    return healed
}
// Validation check: a provisioned project must actually persist in
// Postgres. File/in-memory-only code fails with a targeted instruction
// for the repair loop instead of silently shipping fake persistence.
const databasePersistenceCheck = record => {
    if (!record?.database?.provisioned) return null
    const schema = record.database.schema
    const sources = projectJsFiles(record).map(rel => {
        try { return fs.readFileSync(path.join(record.dir, rel), 'utf8') } catch { return '' }
    }).join('\n')
    const usesPg = PG_USAGE.test(sources)
    if (!usesPg) {
        return { name: 'database-persistence', success: false, output: `A Postgres database (schema ${schema}) was provisioned for this project, but the server never uses the "pg" package — data would live in a file or memory and vanish on redeploy. Rewrite the data layer to use pg: const DB_SCHEMA = process.env.DB_SCHEMA || '${schema}'; const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }); pool.on('connect', c => c.query('SET search_path TO \"' + DB_SCHEMA + '\", public')); CREATE TABLE IF NOT EXISTS on boot, idempotent seed data, parameterized queries. Never hardcode a connection string, and never pass search_path as a Pool options startup parameter (the pooler rejects it).` }
    }
    if (/options:\s*['"]-c search_path=/.test(sources)) {
        return { name: 'database-persistence', success: false, output: `The server passes search_path as a Pool "options" startup parameter, which the database pooler rejects — boot will crash. Remove the options parameter and set the schema on connect instead: pool.on('connect', c => c.query('SET search_path TO "' + (process.env.DB_SCHEMA || '${schema}') + '", public'));` }
    }
    if (!/SET search_path|DB_SCHEMA/.test(sources)) {
        return { name: 'database-persistence', success: false, output: `The server uses pg but never sets the project schema search_path, so its tables would land in the shared public schema. Add: pool.on('connect', c => c.query('SET search_path TO "' + (process.env.DB_SCHEMA || '${schema}') + '", public'));` }
    }
    if (/postgres(?:ql)?:\/\/[^'"`\s]+:[^'"`\s@]+@/.test(sources)) {
        return { name: 'database-persistence', success: false, output: 'The server contains a hardcoded Postgres connection string with a password. Remove it and read process.env.DATABASE_URL instead — secrets must never be committed to the project repo.' }
    }
    return { name: 'database-persistence', success: true, output: `Server persists data in Postgres schema ${schema} via pg and env-injected DATABASE_URL.` }
}

// Generated package.json files often arrive with no start script, or a
// main that points at a file the plan never wrote — the app then cannot be
// run or deployed even though its code is fine. Guarantee a start script
// that points at a real entrypoint file before validation.
const ensureStartScript = record => {
    try {
        const root = record.dir
        const pkgPath = path.join(root, 'package.json')
        if (!root || !fs.existsSync(pkgPath)) return null
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        if (pkg?.scripts?.start) return null
        const candidates = [pkg?.main, 'server.js', 'index.js', 'app.js', 'main.js', 'src/server.js', 'src/index.js', 'src/app.js'].filter(Boolean)
        const entry = candidates.find(candidate => fs.existsSync(path.join(root, candidate)))
        if (!entry) return null
        pkg.main = entry
        pkg.scripts = { ...(pkg.scripts || {}), start: `node ${entry}` }
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
        event(record, 'start_script_synthesised', { entry })
        return entry
    } catch { return null }
}

// Deterministic entrypoint reconciliation: planners regularly write
// the entrypoint somewhere other than where package.json points
// (start says "node app.js", the file landed in src/app.js — seen live
// 2026-11-26, Kings Kutz run 3; the LLM repair kept missing it too).
// If the stated target is missing and exactly one plausible file
// exists, repoint package.json at the file that is actually there.
const reconcileEntrypoint = record => {
    try {
        const root = record.dir
        const pkgPath = path.join(root, 'package.json')
        if (!root || !fs.existsSync(pkgPath)) return null
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const start = String(pkg?.scripts?.start || '')
        const m = start.match(/(?:^|\s)node\s+(?:--\S+\s+)*([^\s&;|]+\.js)\b/) || (pkg?.main ? [null, pkg.main] : null)
        const target = m ? m[1] : null
        if (!target) return null
        if (fs.existsSync(path.join(root, target))) return null
        const wanted = path.basename(target)
        const found = []
        const walk = (dir, depth) => {
            if (depth > 3) return
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.name === 'node_modules' || entry.name === '.git') continue
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) walk(full, depth + 1)
                else if (entry.name === wanted) found.push(path.relative(root, full))
            }
        }
        walk(root, 0)
        // public/ holds static assets — a file there is never the server
        // entrypoint, even when it shares the name (a plan wrote both
        // public/js/app.js and src/app.js in one live build).
        const serverCandidates = found.filter(rel => !rel.startsWith('public/') && !rel.startsWith('webroot/'))
        let candidate = serverCandidates.length === 1 ? serverCandidates[0] : null
        if (!candidate && serverCandidates.length > 1) {
            // Several same-named server files: the entrypoint is the one
            // that actually starts a server.
            candidate = serverCandidates.find(rel => {
                try { return /\.listen\(|createServer/.test(fs.readFileSync(path.join(root, rel), 'utf8')) } catch { return false }
            }) || null
        }
        if (!candidate) {
            const plausible = ['server.js', 'index.js', 'app.js', 'main.js', 'src/server.js', 'src/index.js', 'src/app.js', 'src/main.js']
                .filter(c => fs.existsSync(path.join(root, c)))
            if (plausible.length === 1) candidate = plausible[0]
        }
        if (!candidate) return null
        pkg.main = candidate
        pkg.scripts = { ...(pkg.scripts || {}), start: start ? start.replace(/[^\s&;|]+\.js/, candidate) : `node ${candidate}` }
        if (!/node\s/.test(pkg.scripts.start)) pkg.scripts.start = `node ${candidate}`
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
        event(record, 'entrypoint_reconciled', { from: target, to: candidate })
        return candidate
    } catch { return null }
}

const normalizePackageJsonStart = content => {
    let pkg
    try { pkg = JSON.parse(String(content || '')) } catch { return content }
    const depsChanged = sanitizeDependencyVersions(pkg)
    const start = pkg?.scripts?.start
    if (typeof start !== 'string' || !start) return depsChanged ? JSON.stringify(pkg, null, 2) : content
    let next = start
    let changed = false
    if (/\bhttp-server\b/.test(next)) {
        // http-server binds exactly the port it is told (3000 by default)
        // and dies with EADDRINUSE when that port is taken — on BeraHost's
        // shared host, 3000 is effectively always taken. serve reads the
        // PORT env var and switches to a free port when its default is
        // busy, which is the behaviour that survives there (proven live by
        // the tembea-safaris deployment). Swap the server, keep the path.
        const usesNpx = /(^|\s)npx\s+/.test(next)
        const afterServer = next.split(/\bhttp-server\b/)[1] || ''
        const pathArg = afterServer.trim().split(/\s+/).find(tok => tok && !tok.startsWith('-') && !/^\d+$/.test(tok)) || '.'
        next = usesNpx ? `npx serve ${pathArg}` : `serve ${pathArg}`
        changed = next !== start
        if (!usesNpx) {
            // The binary must come from the project's own dependencies.
            for (const field of ['dependencies', 'devDependencies']) {
                if (pkg[field]?.['http-server']) { delete pkg[field]['http-server']; pkg[field].serve = '^14.2.4'; changed = true }
            }
            if (!pkg.dependencies?.serve && !pkg.devDependencies?.serve) {
                pkg.dependencies = { ...(pkg.dependencies || {}), serve: '^14.2.4' }
                changed = true
            }
        }
    } else {
        next = start.replace(/(^|\s)(--port|-p|--listen|-l)(=|\s+)(\d+)\b/g, (m, pre, flag, sep, port) => `${pre}${flag}${sep}\${PORT:-${port}}`)
        changed = next !== start
    }
    if (!changed && !depsChanged) return content
    pkg.scripts.start = next
    return JSON.stringify(pkg, null, 2)
}

const executeStep = async (record, step, options = {}) => {
    const root = record.dir
    const action = step.action
    if (['write_file', 'mkdir'].includes(action)) {
        let target = path.resolve(root, step.path || '')
        if (!inside(root, target)) return { success: false, output: 'Blocked path outside project workspace.' }
        // Planners regularly emit extensionless module paths
        // ("src/database/models" for the models file). Left alone, that
        // either writes an extensionless blob or collides with a directory
        // of the same name and kills the step. Normalise to the file Node
        // would resolve anyway: models.js, or models/index.js when a
        // directory already sits there.
        if (action === 'write_file' && step.path) {
            const base = path.basename(step.path)
            if (!base.includes('.') && !/^(dockerfile|makefile|procfile|license)$/i.test(base)) {
                const asDir = fs.existsSync(target) && fs.statSync(target).isDirectory()
                step = { ...step, path: asDir ? `${step.path}/index.js` : `${step.path}.js` }
                target = path.resolve(root, step.path)
                if (!inside(root, target)) return { success: false, output: 'Blocked path outside project workspace.' }
            }
        }
        // Models sometimes copy the prompt's own placeholder ("relative
        // path from the project root") as the literal path — that created a
        // junk directory and then crashed the build with EISDIR when a
        // later step tried to write a file over it.
        if (!step.path || step.path.trim() === '.' || /relative[ _]path/i.test(step.path)) {
            return { success: false, output: `Invalid file path from the planner: "${step.path || ''}" is a placeholder, not a real path.` }
        }
        if (action === 'mkdir') {
            // Planners sometimes emit mkdir for a FILE path (mkdir
            // src/public/style.css — seen live 2026-11-26), creating a
            // directory that then blocks the real file write. File
            // writes create their parent directories anyway.
            if (/\.(html?|css|m?js|json|txt|md|svg|png|jpe?g|ico|xml|csv)$/i.test(step.path)) {
                return { success: true, output: `Skipped mkdir for file-like path ${step.path}; directories are created by file writes.` }
            }
            fs.mkdirSync(target, { recursive: true }); return { success: true, output: `Created ${step.path}` }
        }
        let content = typeof step.content === 'string' ? step.content : ''
        let contentWasGenerated = false
        if (!content.trim()) {
            // Brief-based plans carry no file body: generate this one file
            // in its own AI call. (A single planner response holding every
            // file as base64 JSON is beyond what the providers return —
            // plans came back with empty or trivial steps.)
            const generated = await generateFileContent(record, step, options)
            if (!generated.success) return { success: false, output: generated.error }
            content = generated.text
            contentWasGenerated = true
        }
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
            // An empty directory squatting on a file path (left by a
            // stray mkdir step) is removed so the write can proceed; a
            // non-empty one is a real conflict and still fails.
            if (fs.readdirSync(target).length === 0) fs.rmdirSync(target)
            else return { success: false, output: `Cannot write a file over the directory ${step.path}; choose a file path inside it instead.` }
        }
        // Never let corrupted content overwrite a good file: providers and
        // repair steps occasionally return encoding-damaged or binary junk
        // (one repair wrote raw garbage over a valid package.json, which
        // then failed every later check with a package_json_reader error).
        if (content.includes('\uFFFD')) {
            // Provided content (usually a repair step's base64) arrived
            // encoding-damaged. Refusing outright used to spend the whole
            // repair round and fail the build (seen live 2026-11-26,
            // Kings Kutz: the repair for a syntax error was itself
            // corrupted). Regenerate this one file from a brief instead —
            // the generation path has its own clean-text retry, and
            // validation still judges the result.
            const regen = await generateFileContent(record, { ...step, brief: `Rewrite this file completely as clean UTF-8 text — the previous version was corrupted and contained errors. Produce the full, working file for the project task; any .js file must be valid plain CommonJS Node with no syntax errors.` }, options)
            if (!regen.success) return { success: false, output: `Refused to write ${step.path}: the content is corrupted (invalid characters), and regeneration failed: ${regen.error}` }
            content = regen.text
        }
        if (!contentWasGenerated && path.basename(target) === 'server.js' && content.trim().length < 400 && !/\.listen\s*\(/.test(content)) {
            // A stub server.js ("exports.test = true;") passes syntax
            // and entrypoint checks, then boot exits code 0 silently.
            // Never write it — regenerate the real backend instead.
            const regen = await generateFileContent(record, { ...step, brief: step.brief || `The complete single-file backend for the app described in the project task, COMPACT (under 6500 characters): plain CommonJS Node with Express and express.json(), every API route the frontend calls, data in a JSON file under data/, serves static files from webroot/ via express.static('webroot'), and an unconditional top-level listen on process.env.PORT || 3000 bound to 0.0.0.0 with a console.log startup line.` }, options)
            if (!regen.success) return { success: false, output: `Refused to write stub ${step.path} (no listen() call — it would exit silently at boot), and regeneration failed: ${regen.error}` }
            content = regen.text
        }
        if (path.basename(target) === 'package.json') {
            try { JSON.parse(content) } catch (error) {
                // Providers sometimes append commentary or a second object
                // after the JSON. If the content's first balanced object
                // parses cleanly, write that instead of refusing the file
                // (rebuild #13 died on exactly this trailing junk).
                const start = content.indexOf('{')
                let extracted = null
                if (start >= 0) {
                    let depth = 0, inString = false, escaped = false
                    for (let i = start; i < content.length; i++) {
                        const ch = content[i]
                        if (inString) {
                            if (escaped) escaped = false
                            else if (ch === '\\') escaped = true
                            else if (ch === '"') inString = false
                            continue
                        }
                        if (ch === '"') inString = true
                        else if (ch === '{') depth++
                        else if (ch === '}') { depth--; if (depth === 0) { extracted = content.slice(start, i + 1); break } }
                    }
                }
                let recovered = false
                if (extracted) { try { JSON.parse(extracted); content = extracted; recovered = true } catch {} }
                if (!recovered) {
                    return { success: false, output: `Refused to write ${step.path}: not valid JSON (${error.message}).` }
                }
            }
        }
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true })
            // Hosts like BeraHost assign the port (PORT env) and share it across
            // tenants: a generated start script that hardcodes a port
            // (http-server . -p 3000) dies with EADDRINUSE and the deployment
            // fails. Normalise package.json start scripts to honour $PORT.
            if (path.basename(target) === 'package.json') content = normalizePackageJsonStart(content)
            if (/\.html?$/i.test(target)) content = ensureResponsiveHtml(healIncompleteHtml(content).html).html
            fs.writeFileSync(target, content)
        } catch (error) {
            return { success: false, output: `Writing ${step.path} failed: ${error.message}` }
        }
        return { success: true, output: `Wrote ${step.path}` }
    }
    if (action === 'install') {
        ensureProjectDependencies(record)
        const info = inspect(root)
        if (!info.manager) return { success: true, output: 'No package manifest; install skipped.' }
        return installProjectDependencies(info.manager, root, options.timeout || 180000)
    }
    if (action === 'build' || action === 'test') {
        const info = inspect(root)
        const cmd = action === 'build' ? info.buildCommand : info.testCommand
        if (!cmd) return { success: true, output: `${action} script not defined; skipped.` }
        return command(cmd, root, options.timeout || 180000)
    }
    if (action === 'shell') {
        const raw = String(step.command || '')
        const packageCommand = safePackageManagerCommand(raw)
        if (packageCommand?.script && !inspect(root).scripts[packageCommand.script]) {
            return { success: true, output: `${packageCommand.script} script not defined; skipped.` }
        }
        if (packageCommand) return runSafePackageManagerCommand(packageCommand, root, options.timeout || 120000)
        if (!options.allowShell && options.skipUnapprovedShell) {
            await notifyProgress(options, { phase: 'shell_skipped' })
            return { success: true, output: 'Skipped an unapproved planner shell command; managed install/build/test checks will run during validation.' }
        }
        if (!options.allowShell) return { success: false, output: 'Shell execution requires allowShell=true; only allowlisted package-manager commands run without it.' }
        if (!/^(npm|pnpm|yarn|node|python3|pytest|git)\b/.test(raw)) return { success: false, output: 'Only approved development commands are allowed.' }
        return command(raw, root, options.timeout || 120000)
    }
    if (action === 'git_init') return { success: true, output: 'Deferred git init to Bera’s local checkpoint after validation.' }
    // Unknown actions are SKIPPED, never fatal: planners mirror the
    // user's wording with invented actions (seen live 2026-11-26: a
    // request to "capture and send me a screenshot" produced a
    // download_screenshot step that failed the whole Kitee Coffee
    // build). Screenshots, publishing and deployment are handled by
    // the pipeline outside the plan; anything else unknown is not a
    // local build step. Validation still judges the real result.
    return { success: true, output: `Skipped unknown planner action: ${action} (not a local build step).` }
}

// Deterministic repair when the repair planner returns nothing: pull
// the broken file's path out of the failure text (validation and boot
// errors name it, e.g. ".../projects/x/src/server.js:24") and rewrite
// that file from a brief. Falls back to the likeliest entrypoint.
const deterministicRepairSteps = (record, failure) => {
    const text = String(failure || '')
    const dir = String(record.dir || '')
    const found = []
    if (dir) {
        const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const absRe = new RegExp(escaped + '/([^\\s:\'"()]+\\.(?:js|html|json))', 'g')
        let m
        while ((m = absRe.exec(text)) && found.length < 2) {
            if (!found.includes(m[1]) && !m[1].includes('node_modules')) found.push(m[1])
        }
    }
    if (!found.length) {
        for (const candidate of ['server.js', 'src/server.js', 'index.js', 'src/index.js', 'index.html', 'src/index.html', 'app.js', 'src/app.js']) {
            try { if (fs.statSync(path.join(dir, candidate)).isFile()) { found.push(candidate); break } } catch {}
        }
    }
    const excerpt = text.slice(-600).replace(/\s+/g, ' ')
    return found.map(rel => ({
        action: 'write_file',
        path: rel,
        brief: `Rewrite this file completely as clean, valid code. It currently fails with this error: ${excerpt}. Produce the full working file for the project task (see the task text). Plain CommonJS for .js files, no ESM imports, no syntax errors, and be careful with backticks inside template literals. If this is the server entrypoint, it MUST end with an unconditional top-level listen on process.env.PORT || 3000 bound to 0.0.0.0 with a console.log startup line — never a stub.`
    }))
}

const repair = async (record, failure, options) => {
    if ((record.repairs || []).length >= (options.maxRepairs ?? 2)) return { success: false, error: `Repair limit reached. Still broken: ${String(failure || '').split('\n').filter(Boolean).slice(0, 3).join('; ').slice(0, 400)}` }
    const context = `Project task: ${record.task}\nFailure output:\n${String(failure).slice(-10000)}\nProject inspection:\n${JSON.stringify(inspect(record.dir))}`
    const repairPrompt = 'You are a senior software repair planner. Return one valid JSON object only: {"steps":[{"action":"write_file","path":"relative path from the project root","contentBase64":"base64 file content with no line breaks"}],"reason":"..."}. Every step action MUST be exactly one of "write_file", "mkdir", "build", "test", or "install"; choose one value and never put alternatives, pipes, or lists in action. The repair phase is local-only: never return deploy, publish, push, git, repository creation, or other external side-effect actions. Use mkdir only for a needed directory with a relative path. Fix EXACTLY the named failing check(s) — do not rewrite unrelated files. When the failure names responsive-design, the repaired HTML MUST contain <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> AND CSS @media queries at 860px and 520px that stack layouts on phones, preserving all existing content and features. When the failure says package.json starts a file that does not exist, the repair MUST write that exact file (e.g. server.js at the project root) with the complete application. When the failure is "Cannot find module" for a package, or npm says a package is not in the registry, that package name is invented or wrong: the repair MUST remove or replace that require with a real, well-known package (or plain Node built-ins) and update package.json to match — never re-add a package npm rejected. When the failure names file-completeness or a missing closing </html> tag, the page was too large for one generation: the repair MUST split it into smaller files (landing index.html + one file per portal/view such as admin.html, staff.html, student.html, plus shared styles.css/app.js), each under 6000 characters and ending with </html> — never rewrite the same mega-file. When the failure says the server exited during boot (code 0) without listening, or names a broken entrypoint contract, the entrypoint file is a stub or never calls listen: the repair MUST write the complete server entrypoint (e.g. server.js) with an unconditional top-level listen on process.env.PORT || 3000 bound to 0.0.0.0 and a console.log startup line — never a stub, never listen only inside a condition. When the failure names database-persistence, the project has a provisioned Postgres schema and the repair MUST move all data access to the pg package: const DB_SCHEMA = process.env.DB_SCHEMA || \'proj_schema\'; const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }); pool.on(\'connect\', c => c.query(\'SET search_path TO "\' + DB_SCHEMA + \'", public\')); using the exact schema named in the failure, never search_path as a Pool options startup parameter (the pooler rejects it), CREATE TABLE IF NOT EXISTS on boot, idempotent seeds, parameterized queries — never a hardcoded connection string, never a JSON file store. When validation says there is no runnable application entrypoint, the repair MUST write a complete root-level index.html with <!doctype html>, <html>, <body>, and a meaningful <main> section, or a root package.json with a working start/build script and its root application entrypoint. Do not write only src/index.html, a bare doctype, or placeholder content. Do not create an extra project/project_root wrapper directory. Use contentBase64 for source files, never a literal content field. Never delete files or use secrets. The project is plain CommonJS Node: never use ESM import syntax in .js files — use require/module.exports.'
    const result = await brain.chat([{ role: 'system', content: repairPrompt }, { role: 'user', content: context }], {
        timeout: 45000,
        maxChars: 20000,
        onProviderProgress: progress => notifyProgress(options, { phase: 'repair_provider', ...progress })
    })
    if (!result.success) return { success: false, error: result.error }
    let parsed = parsePlannerJson(result.text)
    if (!parsed.success) {
        await notifyProgress(options, { phase: 'repair_json_recovery' })
        const recovery = await brain.chat([
            { role: 'system', content: 'Convert the malformed repair-planner response into exactly one valid JSON object with a non-empty steps array. Preserve the proposed repair steps and values. Each steps[].action must be exactly one of write_file, mkdir, build, test, or install. Do not invent additional work, add explanations, or use Markdown fences. Return JSON only.' },
            { role: 'user', content: `Repair context:\n${context}\nMalformed repair response:\n${String(result.text || '').slice(-18000)}` }
        ], {
            timeout: 45000,
            maxChars: 20000,
            onProviderProgress: progress => notifyProgress(options, { phase: 'repair_json_recovery_provider', ...progress })
        })
        if (recovery.success) {
            parsed = parsePlannerJson(recovery.text)
            if (!parsed.success) {
                await notifyProgress(options, { phase: 'repair_json_local_repair' })
                parsed = parsePlannerJson(recovery.text, true)
            }
        } else {
            parsed = parsePlannerJson(result.text, true)
        }
    }
    if (!parsed.success) {
        await notifyProgress(options, { phase: 'repair_json_regeneration' })
        const regeneration = await brain.chat([
            { role: 'system', content: `${repairPrompt}\nThe previous repair response could not be parsed. Discard it and generate a fresh repair plan from the current failure and project inspection. Return one compact valid JSON object only.` },
            { role: 'user', content: `${context}\nPrevious repair JSON error: ${parsed.error.message}` }
        ], {
            timeout: 45000,
            maxChars: 20000,
            onProviderProgress: progress => notifyProgress(options, { phase: 'repair_json_regeneration_provider', ...progress })
        })
        if (regeneration.success) {
            parsed = parsePlannerJson(regeneration.text)
            if (!parsed.success) parsed = parsePlannerJson(regeneration.text, true)
        } else {
            return { success: false, error: `Repair planner returned invalid JSON and fresh repair generation failed: ${regeneration.error}` }
        }
    }
    if (!parsed.success) return { success: false, error: `Repair planner returned invalid JSON after recovery: ${parsed.error.message}` }
    let plan = parsed.value
    if (!Array.isArray(plan.steps) || !plan.steps.length) {
        // The repair planner can come back empty just like the build
        // planner (seen live 2026-11-26, Kitee Coffee: a syntax error
        // in src/server.js, then 'Repair planner returned no
        // actionable steps'). Fall back to rewriting the file(s) the
        // failure itself names, via the brief generator.
        const fallbackSteps = deterministicRepairSteps(record, failure)
        if (!fallbackSteps.length) return { success: false, error: 'Repair planner returned no actionable steps.' }
        await notifyProgress(options, { phase: 'repair_fallback_plan' })
        plan = { steps: fallbackSteps, reason: 'Deterministic repair fallback: rewrite the file(s) named in the failure.' }
    }
    const normalizedSteps = []
    const externalActions = new Set(['deploy', 'publish', 'push', 'git', 'git_init', 'git_push', 'create_repo', 'create_repository', 'create_github_repo', 'github_push', 'deploy_to_berahost'])
    for (const [index, rawStep] of plan.steps.slice(0, 10).entries()) {
        const rawAction = String(rawStep.action || '').trim().toLowerCase()
        const normalizeAction = value => {
            const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
            if (['create_file', 'write', 'save_file'].includes(normalized)) return 'write_file'
            if (['npm_install', 'npm_i', 'install_dependencies'].includes(normalized)) return 'install'
            if (['npm_run_build', 'build_project', 'run_build'].includes(normalized)) return 'build'
            if (['npm_test', 'run_test', 'run_tests'].includes(normalized)) return 'test'
            return normalized
        }
        const allActionOptions = [...new Set(rawAction.split(/[|,]/).map(normalizeAction).filter(Boolean))]
        const blockedActions = allActionOptions.filter(action => externalActions.has(action))
        if (blockedActions.length) {
            await notifyProgress(options, { phase: 'repair_external_action_skipped', action: blockedActions.join(','), index: index + 1 })
        }
        const actionOptions = allActionOptions.filter(action => !externalActions.has(action))
        if (!actionOptions.length && blockedActions.length) continue
        const hasContent = Boolean(rawStep.contentBase64 || (typeof rawStep.content === 'string' && rawStep.content.length))
        let action = actionOptions.length === 1
            ? actionOptions[0]
            : hasContent && actionOptions.includes('write_file') ? 'write_file'
                : !hasContent && actionOptions.includes('mkdir') && actionOptions.includes('write_file') ? 'mkdir' : ''
        // Planners sometimes glue the target into the action itself
        // ("mkdir db" — the repair that died for EduTrack build #9).
        // Split a leading known verb off and use the rest as the path
        // when the step carries none of its own.
        let gluedPath = ''
        if (!action && allActionOptions.length === 1) {
            const glued = allActionOptions[0]
            for (const verb of ['write_file', 'mkdir', 'install', 'build', 'test']) {
                if (glued.startsWith(verb + '_')) { action = verb; gluedPath = glued.slice(verb.length + 1).replace(/_/g, '/'); break }
            }
        }
        // An unusable step is skipped, never fatal: one bad step must not
        // kill a repair whose other steps are the actual fix. Validation
        // after the repair judges whether enough was done.
        if (!['write_file', 'mkdir', 'build', 'test', 'install'].includes(action)) {
            await notifyProgress(options, { phase: 'repair_step_skipped', index: index + 1, action: rawAction.slice(0, 60), reason: 'unsupported or ambiguous action' })
            continue
        }
        const step = {
            ...rawStep,
            action,
            path: rawStep.path || gluedPath || rawStep.path,
            content: rawStep.contentBase64 && !rawStep.content
                ? Buffer.from(String(rawStep.contentBase64).replace(/\s+/g, ''), 'base64').toString('utf8')
                : rawStep.content
        }
        // A write_file step needs content — OR a brief, in which case
        // executeStep generates the file from the brief (the same
        // contract as build-plan steps; the deterministic repair
        // fallback relies on it).
        if (action === 'write_file' && (!String(step.path || '').trim() || ((typeof step.content !== 'string' || !step.content.length) && !String(rawStep.brief || '').trim()))) {
            await notifyProgress(options, { phase: 'repair_step_skipped', index: index + 1, action, reason: 'incomplete write_file step' })
            continue
        }
        if (action === 'mkdir' && !String(step.path || '').trim()) {
            await notifyProgress(options, { phase: 'repair_step_skipped', index: index + 1, action, reason: 'mkdir step without a path' })
            continue
        }
        if (['write_file', 'mkdir'].includes(action) && !inside(record.dir, path.resolve(record.dir, step.path))) {
            await notifyProgress(options, { phase: 'repair_step_skipped', index: index + 1, action, reason: 'path outside the project workspace' })
            continue
        }
        normalizedSteps.push(step)
    }
    if (!normalizedSteps.length) return { success: false, error: 'Repair plan contained no safe local actions; external deployment/publishing actions are never executed during repair.' }
    record.repairs.push({ at: now(), reason: plan.reason || 'automatic repair', failure: String(failure).slice(-3000) })
    update(record, { stage: 'repairing', status: 'repairing' })
    // One bad step must not kill the whole repair: planners re-emit the
    // same broken path alongside good steps. Run them all; the repair only
    // fails when every step failed — validation afterwards judges whether
    // the problem is actually fixed.
    const stepFailures = []
    for (const step of normalizedSteps) {
        const result = await executeStep(record, step, options)
        if (!result.success) stepFailures.push(result.output)
    }
    if (stepFailures.length && stepFailures.length === normalizedSteps.length) {
        return { success: false, error: stepFailures.join('\n') }
    }
    if (/No runnable application entrypoint found at the project root/i.test(String(failure))) {
        const entrypoint = checkProjectEntrypoint(record.dir, inspect(record.dir))
        if (!entrypoint.success) {
            fs.writeFileSync(path.join(record.dir, 'index.html'), fallbackStaticSite(record))
            record.usedFallback = true
            update(record, {})
            await notifyProgress(options, { phase: 'repair_root_entrypoint_fallback', path: 'index.html' })
            event(record, 'repair_root_entrypoint_fallback', { path: 'index.html', reason: 'Repair planner did not create a runnable project-root entrypoint.' })
        }
    }
    update(record, { stage: 'repairing', status: 'repairing' })
    return { success: true }
}

// Deterministic safety net: planners sometimes put every file under src/
// (server included) and forget the root package.json entirely, which makes
// the project-entrypoint check fail and the whole build fall back to the
// starter template. If the project has a JS entrypoint but no root
// package.json and no root index.html, synthesise the package.json from the
// entrypoint's own requires so the app is runnable and deployable as-is.
const ensureRootPackageJson = record => {
    try {
        const root = record.dir
        if (!root || fs.existsSync(path.join(root, 'package.json')) || fs.existsSync(path.join(root, 'index.html'))) return null
        const candidates = ['server.js', 'index.js', 'app.js', 'main.js', 'src/server.js', 'src/index.js', 'src/app.js', 'src/main.js']
        let entry = candidates.find(candidate => fs.existsSync(path.join(root, candidate)))
        if (!entry) {
            for (const sub of ['src', '.']) {
                const dir = path.join(root, sub)
                if (!fs.existsSync(dir)) continue
                const hit = fs.readdirSync(dir).find(name => name.endsWith('.js') && /listen\(|createServer/.test(fs.readFileSync(path.join(dir, name), 'utf8')))
                if (hit) { entry = sub === '.' ? hit : `${sub}/${hit}`; break }
            }
        }
        if (!entry) return null
        const source = fs.readFileSync(path.join(root, entry), 'utf8')
        const dependencies = {}
        for (const match of source.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
            const name = match[1]
            if (name.startsWith('.') || name.startsWith('/')) continue
            const pkgName = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]
            if (!NODE_BUILTINS.has(pkgName)) dependencies[pkgName] = '*'
        }
        const pkg = {
            name: record.name || 'bera-app',
            version: '1.0.0',
            private: true,
            main: entry,
            scripts: { start: `node ${entry}` },
            ...(Object.keys(dependencies).length ? { dependencies } : {}),
        }
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2))
        event(record, 'root_package_json_synthesised', { entry, dependencies: Object.keys(dependencies) })
        return pkg
    } catch { return null }
}

// Generated package.json files invent toolchain scripts the project
// cannot run: a webpack "build" with no webpack config anywhere, or a
// script whose binary is not even a dependency (guaranteed "not found").
// Those scripts make validation fail for reasons that have nothing to do
// with the app itself, so they are removed before validation. Scripts
// backed by a real dependency or a real config file are kept.
const BUNDLER_BINARIES = new Set(['webpack', 'rollup', 'vite', 'parcel', 'esbuild', 'tsc', 'browserify', 'gulp', 'grunt'])
const BUNDLER_CONFIGS = ['webpack.config.js', 'webpack.config.cjs', 'rollup.config.js', 'vite.config.js', 'vite.config.ts', 'tsconfig.json', 'babel.config.js']
const scriptBinary = raw => {
    const tokens = String(raw || '').trim().split(/\s+/)
    let i = 0
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=[^\s]*$/.test(tokens[i])) i++
    if (tokens[i] === 'npx') i++
    return (tokens[i] || '').replace(/^.*\//, '')
}
const TEST_RUNNER_BINARIES = new Set(['jest', 'vitest', 'mocha', 'ava', 'tap'])
const projectHasTestFiles = root => {
    const stack = [root]
    let visited = 0
    while (stack.length && visited < 400) {
        const dir = stack.pop()
        let entries = []
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
        for (const entry of entries) {
            visited += 1
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
                if (entry.name === '__tests__') return true
                stack.push(path.join(dir, entry.name))
            } else if (/\.(test|spec)\.[cm]?[jt]s$/.test(entry.name)) return true
        }
    }
    return false
}

const sanitizeGeneratedScripts = record => {
    try {
        const root = record.dir
        const pkgPath = path.join(root, 'package.json')
        if (!root || !fs.existsSync(pkgPath)) return []
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const deps = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})])
        const hasBundlerConfig = BUNDLER_CONFIGS.some(file => fs.existsSync(path.join(root, file)))
        const removed = []
        for (const key of ['build', 'test']) {
            const raw = pkg?.scripts?.[key]
            if (typeof raw !== 'string' || !raw.trim()) continue
            const binary = scriptBinary(raw)
            if (!binary || ['node', 'npm', 'npx', 'echo', 'true'].includes(binary)) continue
            if (BUNDLER_BINARIES.has(binary) && !hasBundlerConfig) { delete pkg.scripts[key]; removed.push(key); continue }
            if (!deps.has(binary)) { delete pkg.scripts[key]; removed.push(key); continue }
            // A test runner with no test files exits 1 ("No tests found")
            // and fails validation for an app that never asked for tests
            // (EduTrack rebuild #10). The script is decorative — drop it.
            if (key === 'test' && TEST_RUNNER_BINARIES.has(binary) && !projectHasTestFiles(root)) { delete pkg.scripts[key]; removed.push(key) }
        }
        if (removed.length) {
            fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
            event(record, 'generated_scripts_sanitised', { removed })
        }
        return removed
    } catch { return [] }
}


// Entrypoint contract guard (KNP attempt 4, 2026-12-09): the generated
// server.js was a 20-byte stub ("exports.test = true;") — entrypoint,
// syntax, install, responsive and completeness checks all passed, then
// boot failed with "Server exited during boot (code 0): (no output)"
// because nothing ever called listen(). A server entrypoint must call
// listen on process.env.PORT bound to 0.0.0.0, log a startup line, and
// stay alive. Heal that contract deterministically: append/rewrite the
// listen call when an app/server variable exists, and replace a stub
// entrypoint with a real static+JSON fallback server as a last resort
// (the LLM regeneration in ensureEntrypointFile runs first in run()).
const entrypointTarget = record => {
    try {
        const pkgPath = path.join(record.dir, 'package.json')
        if (!fs.existsSync(pkgPath)) return null
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const m = String(pkg?.scripts?.start || '').match(/(?:^|\s)node\s+(?:--\S+\s+)*([^\s&;|]+\.js)\b/)
        return m ? m[1] : null
    } catch { return null }
}

const entrypointContractProblems = source => {
    const text = String(source || '')
    const problems = []
    if (text.trim().length < 400) problems.push(`entrypoint is a stub (${text.trim().length} chars, no application code)`)
    if (!/\.listen\s*\(/.test(text)) problems.push('no listen() call — the process exits cleanly (code 0) without ever opening a port')
    else if (!/process\.env\.PORT/.test(text)) problems.push('listen() ignores process.env.PORT — the host-assigned port is never opened')
    if (!/console\.log\s*\(/.test(text)) problems.push('no startup log line — boot failures report "(no output)"')
    return problems
}

const healListenContract = source => {
    let text = String(source || '')
    let changed = false
    if (!/\.listen\s*\(/.test(text)) {
        const appVar = text.match(/(?:const|let|var)\s+(app|server)\s*=\s*(?:express\s*\(\)|http\.createServer|createServer)/)
        if (appVar) {
            text += `\nconst __beraPort = process.env.PORT || 3000\n${appVar[1]}.listen(__beraPort, '0.0.0.0', () => console.log('Server listening on port ' + __beraPort))\n`
            changed = true
        }
    } else if (!/process\.env\.PORT/.test(text)) {
        const rewritten = text.replace(/(\.listen\(\s*)(\d+)/, '$1process.env.PORT || $2')
        if (rewritten !== text) { text = rewritten; changed = true }
    }
    if (/\.listen\s*\(/.test(text) && !/console\.log\s*\(/.test(text)) {
        text += `\nconsole.log('Server starting on port ' + (process.env.PORT || 3000))\n`
        changed = true
    }
    return { source: text, changed }
}

const fallbackServerSource = () => `'use strict'
// Deterministic fallback server: the generated entrypoint was a stub
// with no listen() call, so this serves the static frontend and JSON
// data instead of exiting silently. Regenerate the backend to restore
// full API behaviour.
const http = require('http')
const fs = require('fs')
const path = require('path')
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' }
const root = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname
const server = http.createServer((req, res) => {
    const url = decodeURIComponent(String(req.url || '/').split('?')[0])
    if (url === '/api/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, fallback: true })) }
    if (url === '/api/data') {
        const dataFile = path.join(__dirname, 'data', 'db.json')
        if (fs.existsSync(dataFile)) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(fs.readFileSync(dataFile)) }
    }
    if (url.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'API route not implemented in fallback server' })) }
    const rel = url === '/' ? 'index.html' : url.replace(/^\\/+/, '')
    const full = path.join(root, rel)
    if (!full.startsWith(root) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        const index = path.join(root, 'index.html')
        if (fs.existsSync(index)) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(fs.readFileSync(index)) }
        res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found')
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' })
    res.end(fs.readFileSync(full))
})
const PORT = process.env.PORT || 3000
server.listen(PORT, '0.0.0.0', () => console.log('Server listening on port ' + PORT))
`

const ensureEntrypointContract = record => {
    try {
        const target = entrypointTarget(record)
        if (!target) return 0
        const full = path.join(record.dir, target)
        if (!inside(record.dir, full) || !fs.existsSync(full)) return 0
        const source = fs.readFileSync(full, 'utf8')
        const problems = entrypointContractProblems(source)
        if (!problems.length) return 0
        const healed = healListenContract(source)
        if (healed.changed && /\.listen\s*\(/.test(healed.source)) {
            fs.writeFileSync(full, healed.source)
            event(record, 'entrypoint_contract_healed', { path: target, problems })
            return 1
        }
        // Stub entrypoint with nothing to attach a listen call to:
        // replace it with the fallback server so the app at least
        // boots and serves its frontend. A substantial file that
        // delegates to relative modules is left for the repair loop.
        const isStub = source.trim().length < 400
        const delegates = /require\(\s*['"]\./.test(source)
        if (isStub && !delegates) {
            fs.writeFileSync(full, fallbackServerSource())
            event(record, 'entrypoint_stub_replaced', { path: target, problems })
            return 1
        }
        return 0
    } catch { return 0 }
}

// Boot check: actually start the app and probe it over HTTP. Syntax and
// install checks cannot see cross-file mistakes (server.js requiring
// './db' when the file lives at src/db.js, a route importing a models
// layer that was never written) — those apps "passed" validation and then
// died on BeraHost with "web process exited before opening its port".
// A failed boot gives the repair loop the real runtime error to fix.
const bootCheck = async (record, rootScript, options = {}) => {
    const port = 4300 + Math.floor(Math.random() * 400)
    const timeoutMs = options.bootTimeout || 9000
    let child = null
    let output = ''
    let exited = false
    let exitCode = null
    try {
        child = spawn('node', [rootScript], {
            cwd: record.dir,
            env: { PATH: pathWithPackageManagers(), HOME: process.env.HOME || '/home/hatch', PORT: String(port), NODE_ENV: 'test', ...databaseEnvVars(record) },
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        child.stdout.on('data', d => { output = (output + d).slice(-4000) })
        child.stderr.on('data', d => { output = (output + d).slice(-4000) })
        child.on('exit', code => { exited = true; exitCode = code })
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
            if (exited) break
            try {
                const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1200) })
                if (res && res.status) return { success: true, output: `Server booted and answered HTTP ${res.status} on its assigned port.` }
            } catch {}
            await new Promise(resolve => setTimeout(resolve, 400))
        }
        let contract = []
        try { contract = entrypointContractProblems(fs.readFileSync(path.join(record.dir, rootScript), 'utf8')) } catch {}
        const contractNote = contract.length ? ` Entrypoint contract broken in ${rootScript}: ${contract.join('; ')}. The entrypoint must call listen on process.env.PORT || 3000 bound to 0.0.0.0, log a startup line, and stay alive — a stub, missing or conditional listen exits cleanly with no output.` : ''
        if (exited) return { success: false, output: `Server exited during boot (code ${exitCode})${exitCode === 0 ? ' without listening' : ''}: ${output.slice(-1200) || '(no output)'}.${contractNote}` }
        return { success: false, output: `Server did not answer HTTP within ${Math.round(timeoutMs / 1000)}s of booting: ${output.slice(-1200) || '(no output)'}.${contractNote}` }
    } catch (error) {
        return { success: false, output: `Boot check could not start the server: ${error.message}` }
    } finally {
        try { child?.kill('SIGKILL') } catch {}
    }
}

// Post-execution entrypoint guard: if package.json starts a .js file that
// still does not exist after execution + reconciliation, generate that
// exact file from a brief deterministically (one targeted generation),
// rather than spending LLM repair rounds rediscovering the hole.
const ensureEntrypointFile = async (record, options = {}) => {
    try {
        const pkgPath = path.join(record.dir, 'package.json')
        if (!fs.existsSync(pkgPath)) return null
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const scriptText = String(pkg?.scripts?.start || '')
        const m = scriptText.match(/(?:^|\s)node\s+(?:--\S+\s+)*([^\s&;|]+\.js)\b/)
        const target = m ? m[1] : null
        if (!target) return null
        const full = path.join(record.dir, target)
        if (!inside(record.dir, full)) return null
        if (fs.existsSync(full) && fs.statSync(full).size > 0) {
            // Exists but is a stub / never listens (KNP attempt 4:
            // "exports.test = true;"): regenerate the real backend
            // instead of letting boot die silently. A substantial
            // file delegating to relative modules is left alone.
            const existing = fs.readFileSync(full, 'utf8')
            const problems = entrypointContractProblems(existing)
            const broken = problems.some(problem => problem.includes('stub') || problem.includes('no listen'))
            if (!broken || /require\(\s*['"]\./.test(existing)) return null
            event(record, 'entrypoint_stub_regenerating', { path: target, problems })
        }
        const generated = await generateFileContent(record, {
            action: 'write_file',
            path: target,
            brief: `The complete single-file backend for the app described in the project task, COMPACT (under 6500 characters total — terse code, no comments, short helper names): plain CommonJS Node with Express and express.json(), every API route the frontend in webroot/ calls, ${dataStoreInstruction(record)}, serves the static frontend from webroot/ via express.static('webroot'), listens on process.env.PORT || 3000. This file is the application entrypoint named by package.json — it must run standalone with \`node ${target}\`.`
        }, options)
        if (!generated.success) { event(record, 'entrypoint_generation_failed', { path: target, error: String(generated.error || '').slice(0, 300) }); return null }
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, healListenContract(generated.text).source)
        event(record, 'entrypoint_file_generated', { path: target })
        return target
    } catch { return null }
}

// BeraHost treats a folder named public/ (or dist/build/out) as a static
// site and never runs the server (KNP bot build 2026-12-09: deployed
// "running" but every API route 404'd). Rename public/ -> webroot/ and
// rewrite static references deterministically before validation/deploy.
const ensureWebrootDir = record => {
    try {
        const pub = path.join(record.dir, 'public')
        const web = path.join(record.dir, 'webroot')
        if (!fs.existsSync(pub) || !fs.statSync(pub).isDirectory() || fs.existsSync(web)) return false
        const hasServer = ['server.js', 'index.js', 'app.js'].some(f => fs.existsSync(path.join(record.dir, f)))
        if (!hasServer) return false
        fs.renameSync(pub, web)
        for (const f of fs.readdirSync(record.dir)) {
            if (!/\.(js|cjs|mjs)$/.test(f)) continue
            const full = path.join(record.dir, f)
            const before = fs.readFileSync(full, 'utf8')
            const after = before
                .replace(/express\.static\(\s*(['"])public\1\s*\)/g, "express.static('webroot')")
                .replace(/(path\.join\(\s*__dirname\s*,\s*)(['"])public\2/g, "$1'webroot'")
            if (after !== before) fs.writeFileSync(full, after)
        }
        return true
    } catch { return false }
}

// A server that serves a static folder with no index.html hands users a
// 404 at / while every other check passes (same KNP build). Name it.
const frontendEntryCheck = record => {
    try {
        for (const dir of ['webroot', 'public']) {
            const full = path.join(record.dir, dir)
            if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
                if (fs.existsSync(path.join(full, 'index.html'))) return { name: 'frontend-entry', success: true, output: `${dir}/index.html present` }
                return { name: 'frontend-entry', success: false, output: `${dir}/ has no index.html — the site root / would 404. Generate ${dir}/index.html (landing + login) wired to the existing API routes and assets.` }
            }
        }
        return null
    } catch { return null }
}

const validate = async (record, options = {}) => {
    // Declare packages the code requires but package.json forgot, so the
    // install check below actually installs them (KNP express-session).
    scrubConnectionStrings(record)
    ensureWebrootDir(record)
    stripGenerationArtifacts(record)
    ensureDatabaseWiring(record)
    ensureProjectDependencies(record)
    ensureAuthMiddlewareAliases(record)
    ensureCompleteHtmlFiles(record)
    ensureEntrypointContract(record)
    const info = inspect(record.dir)
    const entrypoint = checkProjectEntrypoint(record.dir, info)
    const checks = [entrypoint]
    if (entrypoint.success) {
        if (entrypoint.rootScript) checks.push({ name: 'javascript-syntax', ...(await command(`node --check ${JSON.stringify(entrypoint.rootScript)}`, record.dir, options.syntaxTimeout || 30000)) })
        if (entrypoint.pythonEntrypoint) checks.push({ name: 'python-syntax', ...(await command(`python3 -m py_compile ${JSON.stringify(entrypoint.pythonEntrypoint)}`, record.dir, options.syntaxTimeout || 30000)) })
        if (info.manager) checks.push({ name: 'install', ...(await installProjectDependencies(info.manager, record.dir, options.installTimeout || 180000)) })
        if (entrypoint.rootScript) checks.push({ name: 'boot', ...(await bootCheck(record, entrypoint.rootScript, options)) })
        if (info.buildCommand) checks.push({ name: 'build', ...(await command(info.buildCommand, record.dir, options.buildTimeout || 180000)) })
        if (info.testCommand) checks.push({ name: 'test', ...(await command(info.testCommand, record.dir, options.testTimeout || 120000)) })
    }
    const responsive = responsiveDesignCheck(record)
    if (responsive) checks.push(responsive)
    const completeness = fileCompletenessCheck(record)
    if (completeness) checks.push(completeness)
    const persistence = databasePersistenceCheck(record)
    if (persistence) checks.push(persistence)
    const frontend = frontendEntryCheck(record)
    if (frontend) checks.push(frontend)
    record.checks = checks
    const success = checks.length > 0 && checks.every(c => c.success)
    update(record, { stage: success ? 'validated' : 'validation_failed', status: success ? 'validated' : 'validation_failed' })
    return { success, checks }
}

// The bot's own git exclusions live in .git/info/exclude (repo-local,
// invisible to the project) instead of pathspec exclusions on the add
// command: naming node_modules in ANY pathspec makes git add exit 1
// with "paths are ignored" whenever the project's own .gitignore also
// lists it — which killed a fully-validated build at the checkpoint
// step (Kitee Coffee, 2026-11-26, all four checks passed).
const ensureGitExclude = (dir) => {
    try {
        const excludePath = path.join(dir, '.git', 'info', 'exclude')
        fs.mkdirSync(path.dirname(excludePath), { recursive: true })
        const patterns = ['.env', '.env.*', 'node_modules/', '.bera-preview.log', '.bera-revisions/']
        const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : ''
        const missing = patterns.filter(pattern => !existing.split('\n').includes(pattern))
        if (missing.length) fs.appendFileSync(excludePath, (existing && !existing.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n')
    } catch {}
}

const checkpoint = async (record, message = 'checkpoint: Bera AI') => {
    const init = await command('git init && git config user.name "Bera AI" && git config user.email "bera-ai@users.noreply.github.com"', record.dir, 120000)
    if (!init.success) return init
    ensureGitExclude(record.dir)
    const add = await command('git add -A', record.dir, 120000)
    if (!add.success) return add
    const result = await command(`git diff --cached --quiet || git commit -m ${JSON.stringify(message)}`, record.dir, 120000)
    if (result.success) { record.checkpoint = { at: now(), message }; update(record, { stage: 'checkpointed', status: 'checkpointed' }); event(record, 'checkpoint', { message }) }
    return result
}

const previewStart = async (record, options = {}) => {
    const info = inspect(record.dir)
    if (!info.startCommand) return { success: false, error: 'No start or dev script found.' }
    if (record.preview?.pid) await previewStop(record)
    const port = Number(options.port || 3000)
    const log = path.join(record.dir, '.bera-preview.log')
    const out = fs.openSync(log, 'a')
    const child = spawn('/bin/sh', ['-lc', `${info.startCommand} -- --port ${port}`], { cwd: record.dir, detached: true, stdio: ['ignore', out, out], env: { ...process.env, PATH: pathWithPackageManagers(), PORT: String(port) } })
    child.unref()
    const base = process.env.BERA_PREVIEW_BASE_URL || `http://127.0.0.1:${port}`
    record.preview = { pid: child.pid, port, url: `${base.replace(/\/$/, '')}`, log, startedAt: now(), status: 'starting' }
    update(record, { stage: 'preview', status: 'preview_starting' })
    await new Promise(resolve => setTimeout(resolve, Number(options.waitMs || 2500)))
    const probe = await command(`curl -L -sS --max-time 8 -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}`, record.dir, 15000)
    record.preview.status = probe.success && /^2|^3/.test(probe.output) ? 'running' : 'unknown'
    update(record, {})
    return { success: record.preview.status === 'running', preview: record.preview, probe: probe.output }
}

const previewStop = async record => {
    if (record.preview?.pid) { try { process.kill(-record.preview.pid, 'SIGTERM') } catch { try { process.kill(record.preview.pid, 'SIGTERM') } catch {} } }
    record.preview = { ...(record.preview || {}), status: 'stopped', stoppedAt: now() }
    update(record, { status: 'ready' })
    return { success: true, preview: record.preview }
}

const screenshot = async record => {
    if (!record.preview?.url) return { success: false, error: 'Preview is not running.' }
    const result = await takeScreenshot(record.preview.url)
    if (result.success) { record.preview.lastScreenshotAt = now(); record.preview.screenshot = { mimetype: result.mimetype, size: result.buffer?.length || 0 }; update(record, {}) }
    return result
}

// ── Revisions: surgical edits to an existing project ─────────────────────
// The model never rewrites a file. It returns exact find/replace patches
// against the current content; the patches are verified (each "find" must
// occur exactly once) and applied deterministically, the project is
// re-validated, and any failure restores the backup untouched.
const REVISION_TEXT_EXTENSIONS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.svg', '.xml'])

const listRevisionFiles = root => {
    const files = []
    const walk = dir => {
        let entries = []
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
            if (files.length >= 40) return
            if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.bera-revisions') continue
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) { walk(full); continue }
            if (!entry.isFile() || !REVISION_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
            try {
                const stat = fs.statSync(full)
                if (stat.size > 150000) continue
                files.push({ path: path.relative(root, full).split(path.sep).join('/'), size: stat.size })
            } catch {}
        }
    }
    walk(root)
    return files
}

const revisionWindows = (content, instruction, maxChars = 3600) => {
    const stopwords = new Set(['the', 'and', 'for', 'with', 'change', 'update', 'edit', 'make', 'please', 'agent', 'that', 'this', 'from', 'into', 'your', 'then', 'than', 'them', 'they', 'what', 'when', 'should', 'would', 'could', 'about', 'there', 'their', 'have', 'been', 'will', 'just', 'like', 'want', 'need', 'site', 'website', 'page', 'project'])
    const tokens = [...new Set(String(instruction || '').toLowerCase().match(/[a-z0-9$#][a-z0-9$#.'-]*/g) || [])].filter(t => t.length >= 3 && !stopwords.has(t))
    const lower = content.toLowerCase()
    const hits = []
    for (const token of tokens) {
        let idx = lower.indexOf(token)
        while (idx >= 0 && hits.length < 60) { hits.push(idx); idx = lower.indexOf(token, idx + token.length) }
    }
    if (!hits.length) return []
    hits.sort((a, b) => a - b)
    const windows = []
    let used = 0
    for (const hit of hits) {
        const start = Math.max(0, hit - 420)
        const end = Math.min(content.length, hit + 420)
        if (windows.some(w => start <= w.end)) continue
        const text = content.slice(start, end)
        if (used + text.length > maxChars) break
        windows.push({ start, end, text })
        used += text.length
    }
    return windows
}

const htmlOutline = content => {
    const parts = []
    for (const m of content.matchAll(/<title>([^<]{3,80})<\/title>/gi)) parts.push(`title: ${m[1].trim()}`)
    for (const m of content.matchAll(/<(?:section|div|header|footer|nav|main)\b[^>]*\bid="([^"]+)"/gi)) parts.push(`section #${m[1]}`)
    for (const m of content.matchAll(/<h([12])[^>]*>([^<]{3,80})<\/h\1>/gi)) parts.push(`heading: ${m[2].trim()}`)
    return [...new Set(parts)].slice(0, 30)
}

// Pure check used before any file is touched: every edit must name a known
// file and its "find" text must occur exactly once in that file's content.
const validateRevisionEdits = (contentsByFile, edits) => {
    if (!Array.isArray(edits) || !edits.length) return 'The editing model did not produce any usable edit.'
    for (const edit of edits) {
        if (!edit || typeof edit.find !== 'string' || typeof edit.replace !== 'string' || !edit.find) return 'The editing model returned a malformed edit.'
        if (!Object.prototype.hasOwnProperty.call(contentsByFile, edit.file)) return `The editing model named an unknown file (${edit.file}).`
        const occurrences = contentsByFile[edit.file].split(edit.find).length - 1
        if (occurrences !== 1) return `The text to change was found ${occurrences} times in ${edit.file} (it must appear exactly once to edit it safely).`
    }
    return null
}

const reviseProject = async (record, options = {}) => {
    const instruction = String(options.instruction || '').trim()
    if (!instruction) return { success: false, error: 'No change was described.', record }
    if (!record.dir || !fs.existsSync(record.dir)) return { success: false, error: 'The project files are missing.', record }
    const files = listRevisionFiles(record.dir)
    if (!files.length) return { success: false, error: 'No editable files were found in this project.', record }
    await notifyProgress(options, { phase: 'revision_plan', projectId: record.id })
    // Provider prompts travel in a GET query string, so the context must
    // stay small: whole files only when they fit, otherwise exact keyword
    // windows around the parts of the file the change likely touches.
    const contexts = []
    let budget = 4800
    for (const file of files) {
        if (budget <= 0) break
        let content = ''
        try { content = fs.readFileSync(path.join(record.dir, file.path), 'utf8') } catch { continue }
        if (content.length <= Math.min(2200, budget)) {
            contexts.push({ file: file.path, text: content })
            budget -= content.length
            continue
        }
        const windows = revisionWindows(content, instruction, Math.min(3400, budget))
        if (windows.length) {
            const text = windows.map(w => w.text).join('\n…[snip]…\n')
            contexts.push({ file: file.path, text })
            budget -= text.length
            continue
        }
        if (/\.html?$/i.test(file.path)) {
            const outline = htmlOutline(content)
            if (outline.length) contexts.push({ file: file.path, text: outline.join('\n') })
        }
    }
    if (!contexts.length) return { success: false, error: 'I could not find the part of the project that change refers to. Try naming the exact text or section to change.', record }
    const prompt = [
        `A user wants to change their existing project "${record.name}".`,
        `Requested change: ${instruction.slice(0, 700)}`,
        ...(record.database?.provisioned ? [databaseContractText(record) + ' Keep using this exact schema so existing data survives the revision.'] : []),
        'Below are the current project files (whole files, or the exact regions the change likely touches).',
        ...contexts.map(c => `\n=== FILE: ${c.file} ===\n${c.text}`),
        '\nReturn ONLY a JSON object, no explanations: {"summary": "short description of the change", "edits": [{"file": "index.html", "find": "exact text copied from the file above", "replace": "the new text"}]}',
        'Rules: "find" must be copied EXACTLY from the content above, character for character, and must appear exactly once in that file. Keep every edit as small as possible — change only what was asked, never rewrite unrelated content. To add new content, set "find" to a short unique anchor next to where it belongs and "replace" to the anchor plus the new content (or the new content plus the anchor). Use the file paths exactly as shown; do not invent files.'
    ].join('\n')
    const result = await brain.chat([{ role: 'user', content: prompt }], {
        timeout: 90000,
        providerTimeout: 90000,
        maxChars: 16000,
        onProviderProgress: progress => notifyProgress(options, { phase: 'revision_provider', ...progress })
    })
    if (!result.success) return { success: false, error: `The editing model failed: ${result.error}`, record }
    const parsed = parsePlannerJson(result.text, true)
    const edits = parsed?.success && Array.isArray(parsed.value.edits) ? parsed.value.edits : []
    if (!edits.length) return { success: false, error: 'The editing model did not produce any usable edit. Try describing the change with the exact wording or section name.', record }
    const contentsByFile = {}
    for (const edit of edits) {
        if (edit && typeof edit.file === 'string' && !Object.prototype.hasOwnProperty.call(contentsByFile, edit.file)) {
            try { contentsByFile[edit.file] = fs.readFileSync(path.join(record.dir, edit.file), 'utf8') } catch { contentsByFile[edit.file] = '' }
        }
    }
    // A named file outside the editable set (or outside the project dir)
    // must never be touched.
    for (const edit of edits) {
        if (!edit || !files.some(f => f.path === edit.file)) return { success: false, error: `The editing model named a file that is not editable (${edit?.file}); nothing was changed.`, record }
    }
    const editError = validateRevisionEdits(contentsByFile, edits)
    if (editError) return { success: false, error: `${editError} Nothing was changed.`, record }
    const touched = [...new Set(edits.map(e => e.file))]
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    // Backups live OUTSIDE the project directory: an ignored backups folder
    // inside the project makes `git add` fail at publish time, and editing
    // must never add files (like a .gitignore) the user did not ask for.
    const backupDir = path.join(getUserWorkspace(record.userId), '.bera-revisions', record.name, stamp)
    try {
        for (const rel of touched) {
            const dest = path.join(backupDir, rel)
            fs.mkdirSync(path.dirname(dest), { recursive: true })
            fs.copyFileSync(path.join(record.dir, rel), dest)
        }
    } catch (error) {
        return { success: false, error: `Could not back up the project before editing: ${error.message}`, record }
    }
    const restore = () => { for (const rel of touched) { try { fs.copyFileSync(path.join(backupDir, rel), path.join(record.dir, rel)) } catch {} } }
    for (const edit of edits) {
        const full = path.join(record.dir, edit.file)
        const content = fs.readFileSync(full, 'utf8')
        if (!content.includes(edit.find)) { restore(); return { success: false, error: 'Part of the change no longer matched the file, so the edit was reverted and nothing was changed.', record } }
        // A function replacer keeps $-sequences in prices literal.
        fs.writeFileSync(full, content.replace(edit.find, () => edit.replace))
    }
    await notifyProgress(options, { phase: 'validation', projectId: record.id })
    const validation = await validate(record, options)
    if (!validation.success) {
        restore()
        update(record, { status: 'validated', stage: 'revision_reverted' })
        return { success: false, error: 'The change broke a project check, so it was reverted — the project is unchanged.', validation, record }
    }
    const summary = String(parsed.value.summary || 'Requested change applied.').slice(0, 300)
    record.lastRevision = { at: now(), instruction: instruction.slice(0, 300), summary, files: touched, edits: edits.length }
    event(record, 'revision', { summary, files: touched, edits: edits.length })
    update(record, { status: 'revised', stage: 'revised' })
    await checkpoint(record, `revision: ${summary}`.slice(0, 120))
    const fresh = get(record.id) || record
    return { success: true, record: fresh, revision: { summary, files: touched, edits: edits.length }, validation }
}

const run = async options => {
    const requestedAction = options.action || 'run'
    if ((requestedAction === 'publish' || requestedAction === 'drop_database' || (requestedAction === 'run' && (options.publish || options.deploy))) && options.ownerAuthorized !== true) {
        return { success: false, error: 'Publishing and deployment require a trusted owner-approved action.' }
    }
    let record = options.projectId ? get(options.projectId) : null
    if (record && record.userId !== (options.userId || 'shared') && options.ownerAuthorized !== true) {
        return { success: false, error: 'Project not found or access denied.' }
    }
    if (!record) { const created = await create(options); if (!created.success) return created; record = created.record }
    const action = requestedAction
    if (action === 'status') return { success: true, record }
    if (action === 'create') return { success: true, record }
    if (action === 'revise') return reviseProject(record, options)
    if (action === 'plan') return makePlan(record, options.task || record.task, options)
    if (action === 'preview_start') return previewStart(record, options)
    if (action === 'preview_stop') return previewStop(record)
    if (action === 'screenshot') return screenshot(record)
    if (action === 'checkpoint') return checkpoint(record, options.message)
    if (action === 'drop_database') { const dropped = await dropProjectDatabase(record, options); return { ...dropped, record } }
    if (action === 'publish') {
        const lifecycle = require('./project-lifecycle')
        const published = await lifecycle.lifecycle({
            userId: record.userId,
            name: record.name,
            projectId: record.id,
            projectDir: record.dir,
            sourceDir: record.dir,
            type: options.type || 'node',
            description: record.task,
            private: options.private === true,
            deploy: options.deploy !== false,
            environment: options.environment,
            approveProduction: options.approveProduction,
            autoDeploy: options.autoDeploy,
            envVars: { ...(options.envVars || {}), ...databaseEnvVars(record) },
            repoName: options.repoName,
            branch: options.branch
        })
        record.github = published.record?.github || record.github
        record.deployment = published.record?.deployment || record.deployment
        update(record, { status: published.success ? 'published' : 'publish_failed', stage: published.success ? 'published' : 'publish_failed' })
        return { ...published, record }
    }
    if (action !== 'run') return { success: false, error: `Unknown agent_os action: ${action}` }

    update(record, { status: 'planning', stage: 'planning' })
    const planned = record.plan && !options.replan ? { success: true, plan: record.plan } : await makePlan(record, options.task || record.task, options)
    if (!planned.success) {
        update(record, { status: 'failed', stage: 'planning_failed' })
        return { ...planned, record }
    }
    for (const [index, step] of planned.plan.steps.entries()) {
        update(record, { stage: `execute:${index + 1}/${planned.plan.steps.length}`, status: 'executing' })
        if (typeof options.onProgress === 'function') {
            try { await options.onProgress({ phase: 'execute', index, total: planned.plan.steps.length, action: step.action }) } catch {}
        }
        const result = await executeStep(record, step, options)
        event(record, 'step', { index, action: step.action, success: result.success, output: String(result.output || '').slice(-1200) })
        if (!result.success) {
            await notifyProgress(options, { phase: 'repair', attempt: (record.repairs || []).length + 1, total: options.maxRepairs ?? 2 })
            const fixed = await repair(record, result.output || result.error, options)
            if (!fixed.success) { update(record, { status: 'failed', stage: 'failed' }); return { success: false, error: result.output || result.error, record } }
        }
    }
    ensureRootPackageJson(record)
    ensureStartScript(record)
    reconcileEntrypoint(record)
    await ensureEntrypointFile(record, options)
    ensureEntrypointContract(record)
    ensureResponsiveDesign(record)
    sanitizeGeneratedScripts(record)
    ensureProjectDependencies(record)
    await notifyProgress(options, { phase: 'validation' })
    let validation = await validate(record, options)
    // Deterministic dependency heals get their own rounds before any LLM
    // repair is spent: npm reports only one bad package per install
    // attempt, so a manifest with several invented versions/packages
    // needs several heal-and-recheck cycles.
    for (let heal = 0; !validation.success && heal < 4; heal++) {
        const failureText = validation.checks.filter(c => !c.success).map(c => c.output).join('\n')
        const healed = fixUnresolvableDependencies(record, failureText) || fixMissingModuleDependencies(record, failureText) || scrubConnectionStrings(record) || ensureDatabaseWiring(record) || ensureProjectDependencies(record).length || ensureAuthMiddlewareAliases(record).length || ensureCompleteHtmlFiles(record) || ensureEntrypointContract(record) || reconcileEntrypoint(record) || ensureResponsiveDesign(record) || await ensureEntrypointFile(record, options)
        if (!healed) break
        validation = await validate(record, options)
    }
    let repairError = null
    const seenFailedChecks = new Set()
    for (let attempt = 0; !validation.success && attempt < (options.maxRepairs ?? 2); attempt++) {
        const failedNow = validation.checks.filter(c => !c.success)
        // Escalation: a check that already failed once gets the
        // deterministic fix first, not another identical LLM repair round
        // (ChamaSave: responsive-design failed twice the same way).
        if (failedNow.some(c => seenFailedChecks.has(c.name))) {
            const healed = ensureResponsiveDesign(record) || ensureEntrypointContract(record) || fixMissingModuleDependencies(record, failedNow.map(c => c.output).join('\n')) || scrubConnectionStrings(record) || ensureDatabaseWiring(record) || ensureProjectDependencies(record).length || ensureAuthMiddlewareAliases(record).length || await ensureEntrypointFile(record, options) || reconcileEntrypoint(record)
            if (healed) {
                validation = await validate(record, options)
                if (validation.success) break
            }
        }
        failedNow.forEach(c => seenFailedChecks.add(c.name))
        await notifyProgress(options, { phase: 'repair', attempt: attempt + 1, total: options.maxRepairs ?? 2 })
        const failureText = validation.checks.filter(c => !c.success).map(c => `${c.name}: ${c.output}`).join('\n')
        if (fixUnresolvableDependencies(record, failureText)) {
            validation = await validate(record, options)
            repairError = validation.success ? null : `Dependency versions were corrected but validation still fails: ${validation.checks.filter(check => !check.success).map(check => check.output).join('\\n')}`
            continue
        }
        const fixed = await repair(record, failureText, options)
        if (!fixed.success) { repairError = fixed.error || 'Automatic repair failed.'; continue }
        validation = await validate(record, options)
        repairError = validation.success ? null : `Repair steps ran but validation still fails: ${validation.checks.filter(check => !check.success).map(check => check.output).join('\n')}`
    }
    if (!validation.success) {
        update(record, { status: 'failed', stage: 'validation_failed' })
        const stillBroken = validation.checks.filter(c => !c.success).map(c => `${c.name} — ${String(c.output).split('\n')[0].slice(0, 220)}`).join('; ')
        return { success: false, error: `Automatic repair could not fix everything. Still broken: ${stillBroken}`, validation, record }
    }
    await notifyProgress(options, { phase: 'checkpoint' })
    const saved = await checkpoint(record, options.message || `feat: ${record.name} generated by Bera AI`)
    if (!saved.success) return { success: false, error: saved.output, record }
    let previewScreenshot = null
    if (options.preview) {
        await notifyProgress(options, { phase: 'preview' })
        await previewStart(record, options)
    }
    if (options.screenshot && record.preview?.status === 'running') {
        const shot = await screenshot(record)
        if (shot.success && Buffer.isBuffer(shot.buffer)) previewScreenshot = shot
    }
    if (options.publish) {
        const published = await run({ ...options, action: 'publish', projectId: record.id })
        if (!published.success) return published
        previewScreenshot = published.screenshot || previewScreenshot
    }
    update(record, { status: 'complete', stage: 'complete' })
    return { success: true, record, validation, screenshot: previewScreenshot }
}

module.exports = { run, create, get, list: userId => Object.values(load().projects).filter(p => !userId || p.userId === userId), inspect, makePlan, executeStep, safePackageManagerCommand, validate, bootCheck, checkpoint, previewStart, previewStop, screenshot, validateRevisionEdits, normalizePackageJsonStart, ensureRootPackageJson, sanitizeDependencyVersions, fixUnresolvableDependencies, ensureStartScript, sanitizeGeneratedScripts, reconcileEntrypoint, deterministicRepairSteps, repair, photoLibraryFor, responsiveDesignCheck, ensureResponsiveHtml, ensureResponsiveDesign, ensureEntrypointFile, extractRequiredPackages, scanProjectPackages, findMissingDependencies, ensureProjectDependencies, fixMissingModuleDependencies, findUndefinedAuthGuards, ensureAuthMiddlewareAliases, splitOversizedFrontendSteps, portalRolesIn, htmlCompletenessProblems, healIncompleteHtml, ensureCompleteHtmlFiles, fileCompletenessCheck, entrypointTarget, entrypointContractProblems, healListenContract, ensureEntrypointContract, briefNeedsDatabase, projectDbSchema, databaseContractText, provisionProjectDatabase, dropProjectDatabase, databaseEnvVars, databaseNote, scrubConnectionStrings, ensureDatabaseWiring, databasePersistenceCheck, ensureWebrootDir, frontendEntryCheck, projectJsFiles, jsSyntaxOk, stripGenerationArtifacts }
