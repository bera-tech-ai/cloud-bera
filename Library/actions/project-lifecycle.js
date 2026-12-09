'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')
const { promisify } = require('util')
const { getUserWorkspace } = require('../lib/workspace')
const github = require('./github')
const berahost = require('./berahost')
const { takeScreenshot } = require('./browser')

const execFileAsync = promisify(execFile)
const STATE_FILE = path.join(__dirname, '../../Database/project_lifecycle.json')
const safeId = value => String(value || 'project').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'project'
const now = () => new Date().toISOString()

// ── Database mirror (the database is the global store) ──────────────────────
// Same contract as agent-os: the JSON file stays as a local cache/fallback,
// every save also mirrors into global.db.data.projectLifecycleState
// (db.write() throttled), and on load the DB copy WINS when present — the
// file is the migration source until the first save uploads it. Without
// global.db (tests) this degrades to file-only behaviour.
const DB_STATE_KEY = 'projectLifecycleState'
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
const loadState = () => {
    const fromDb = _stateFromDb()
    if (fromDb) return fromDb
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return { projects: {} } }
}
const saveState = state => {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
    _mirrorToDb(state)
}
const updateRecord = (record, patch) => {
    Object.assign(record, patch, { updatedAt: now() })
    const state = loadState(); state.projects[record.id] = record; saveState(state)
    try {
        if (global.db?.data) {
            global.db.data.projects = global.db.data.projects || {}
            const safeRecord = JSON.parse(JSON.stringify(record))
            global.db.data.projects[record.id] = safeRecord
            global.db.write?.()
        }
    } catch {}
    return record
}

const pathWithPackageManagers = () => {
    // Same PATH hardening as agent-os: a service manager can start the bot
    // with a minimal PATH that lacks npm, which broke publish-time installs.
    const parts = String(process.env.PATH || '').split(':').filter(Boolean)
    const candidates = [path.dirname(process.execPath), '/opt/hatch-image/bin', '/usr/local/bin', '/opt/homebrew/bin']
    for (const dir of candidates) {
        if (parts.includes(dir)) continue
        try { if (fs.existsSync(path.join(dir, 'npm'))) parts.unshift(dir) } catch {}
    }
    return parts.join(':')
}

// Deploy self-heal: read a failed deployment's BeraHost build log and
// recognise failures the bot can fix itself. Only deterministic fixes are
// attempted — anything else is reported with the log's own error line.
const diagnoseDeploymentFailure = buildLog => {
    const log = String(buildLog || '')
    if (/EADDRINUSE|address already in use/i.test(log)) {
        return { fix: 'port', summary: 'the app tried to listen on a fixed port that was already taken on the host' }
    }
    const missing = log.match(/Cannot find module '([^']+)'/)
    if (missing) {
        const mod = missing[1]
        if (!mod.startsWith('.') && !mod.startsWith('/')) {
            return { fix: 'missing-module', module: mod, summary: `the app crashed because the '${mod}' package was missing from its dependencies` }
        }
        return { fix: null, summary: `the app crashed on a missing local file (${mod})` }
    }
    if (/GitHub repository download failed|repository.*404|clone.*failed/i.test(log)) {
        return { fix: null, summary: 'BeraHost could not clone the GitHub repository' }
    }
    // Transient host failures (seen live: deployment 40, FixPoint Kenya):
    // BeraHost dies mid-clone and the log just stops — no error line, the
    // clone never completes. Nothing is wrong with the project; a plain
    // redeploy is the cure, so the heal loop retries once as-is.
    if (/Cloning repository/i.test(log) && !/Repository cloned/i.test(log)) {
        return { fix: 'redeploy', summary: 'BeraHost died while cloning the repository (the log stops mid-clone with no error — a transient host failure)' }
    }
    return null
}

const deploymentLogErrorLine = buildLog => {
    const lines = String(buildLog || '').split('\n').map(l => l.trim()).filter(Boolean)
    const errorLine = [...lines].reverse().find(l => /ERROR|Error:/.test(l)) || lines[lines.length - 1] || ''
    return errorLine.replace(/^\[BERAHOST\]\s*/, '').slice(0, 220)
}

// Apply the deterministic fix for a diagnosed deployment failure to the
// project on disk. True when something actually changed (worth redeploying).
const fixDiagnosedProjectIssue = (dir, diagnosis) => {
    try {
        const pkgPath = path.join(dir, 'package.json')
        if (!fs.existsSync(pkgPath)) return false
        const original = fs.readFileSync(pkgPath, 'utf8')
        if (diagnosis?.fix === 'port') {
            const { normalizePackageJsonStart } = require('./agent-os')
            const fixed = normalizePackageJsonStart(original)
            if (fixed === original) return false
            fs.writeFileSync(pkgPath, fixed)
            return true
        }
        if (diagnosis?.fix === 'missing-module' && diagnosis.module) {
            const pkg = JSON.parse(original)
            pkg.dependencies = { ...(pkg.dependencies || {}) }
            if (pkg.dependencies[diagnosis.module]) return false
            pkg.dependencies[diagnosis.module] = '*'
            fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
            return true
        }
        return false
    } catch { return false }
}

// BeraHost sometimes fails a brand-new deployment while an earlier
// deployment of the same project keeps running — and already serves the
// updated repository. Find such a deployment (verified live over HTTP) so
// a publish can fall back to its URL instead of handing out a dead one.
const findRunningDeploymentForProject = async (name, excludeId, apiKey = undefined) => {
    try {
        const listed = await berahost.listWebDeployments(apiKey)
        if (!listed.success) return null
        const runningIds = new Set((listed.deployments || [])
            .filter(d => String(d.id) !== String(excludeId) && /^running$/i.test(String(d.status || '')))
            .map(d => String(d.id)))
        if (!runningIds.size) return null
        const state = loadState()
        const candidates = Object.values(state.projects || {})
            .filter(p => p.name === name && p.deployment && p.deployment.url && runningIds.has(String(p.deployment.id)))
            .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        for (const candidate of candidates) {
            try {
                const controller = new AbortController()
                const timer = setTimeout(() => controller.abort(), 10000)
                const response = await fetch(candidate.deployment.url, { signal: controller.signal })
                clearTimeout(timer)
                if (response.ok) return { id: candidate.deployment.id, status: 'running', url: candidate.deployment.url }
            } catch {}
        }
        return null
    } catch { return null }
}

const run = async (command, cwd, timeout = 120000) => {
    try {
        const r = await execFileAsync('/bin/sh', ['-lc', command], { cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PATH: pathWithPackageManagers() } })
        return { success: true, output: `${r.stdout || ''}${r.stderr ? `\n${r.stderr}` : ''}`.trim().slice(-12000) }
    } catch (e) {
        return { success: false, output: `${e.stdout || ''}${e.stderr ? `\n${e.stderr}` : ''}`.trim().slice(-12000), error: e.message }
    }
}

const extractDeploymentUrl = (value, depth = 0) => {
    if (depth > 4 || value == null) return null
    if (typeof value === 'string') {
        const candidate = value.trim()
        if (/^https?:\/\//i.test(candidate)) return candidate
        if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s]*)?$/i.test(candidate)) return `https://${candidate}`
        return null
    }
    if (typeof value !== 'object' || Array.isArray(value)) return null
    for (const key of ['url', 'liveUrl', 'live_url', 'deploymentUrl', 'deployment_url', 'publicUrl', 'public_url', 'websiteUrl', 'website_url', 'domain']) {
        const url = extractDeploymentUrl(value[key], depth + 1)
        if (url) return url
    }
    for (const key of ['deployment', 'data', 'result', 'site', 'web']) {
        const url = extractDeploymentUrl(value[key], depth + 1)
        if (url) return url
    }
    return null
}

const copyDirectory = (source, target) => {
    fs.mkdirSync(target, { recursive: true })
    for (const item of fs.readdirSync(source)) {
        if (['node_modules', '.git', '.bera-revisions', '.bera-preview.log'].includes(item) || item === '.env' || item.startsWith('.env.')) continue
        const from = path.join(source, item), to = path.join(target, item)
        const stat = fs.lstatSync(from)
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) copyDirectory(from, to)
        else fs.copyFileSync(from, to)
    }
}

const scaffold = (dir, name, type, description) => {
    const template = github.PROJECT_TEMPLATES[type] || github.PROJECT_TEMPLATES.node
    for (const file of template.files(name)) {
        const target = path.join(dir, file.path)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, file.content)
    }
    const readme = path.join(dir, 'README.md')
    if (fs.existsSync(readme) && description) fs.appendFileSync(readme, `\n\n## Description\n\n${description}\n`)
}

const inspectProject = dir => {
    const pkgPath = path.join(dir, 'package.json')
    let pkg = null
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) } catch {}
    const hasPython = fs.existsSync(path.join(dir, 'requirements.txt')) || fs.existsSync(path.join(dir, 'pyproject.toml'))
    const isStatic = fs.existsSync(path.join(dir, 'index.html')) && !pkg
    const scripts = pkg?.scripts || {}
    return {
        packageManager: pkg ? (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(dir, 'yarn.lock')) ? 'yarn' : 'npm') : null,
        packageName: pkg?.name || null,
        scripts,
        hasPython,
        isStatic,
        buildCommand: pkg && scripts.build ? `${pkg ? (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(dir, 'yarn.lock')) ? 'yarn' : 'npm') : 'npm'} run build` : null,
        startCommand: pkg && scripts.start ? `${pkg ? (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(dir, 'yarn.lock')) ? 'yarn' : 'npm') : 'npm'} start` : null
    }
}

const git = (args, cwd, env = {}) => execFileAsync('git', args, {
    cwd, timeout: 120000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env }
})

const pushToGitHub = async (dir, owner, repo, branch = 'main', message = 'feat: initial project generated by Bera AI', token = undefined) => {
    const resolvedToken = token !== undefined ? token : github.getToken()
    if (!resolvedToken) return { success: false, error: 'GitHub token is not configured.' }
    const askpass = path.join(require('os').tmpdir(), `bera-git-askpass-${process.pid}-${Date.now()}`)
    fs.writeFileSync(askpass, '#!/bin/sh\nprintf "%s" "$GITHUB_TOKEN"\n', { mode: 0o700 })
    const env = { GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0', GITHUB_TOKEN: resolvedToken }
    try {
        await git(['init'], dir, env)
        await git(['config', 'user.name', 'Bera AI'], dir, env)
        await git(['config', 'user.email', 'bera-ai@users.noreply.github.com'], dir, env)
        // Exclusions go in .git/info/exclude, NOT add pathspecs: naming
        // node_modules in a pathspec makes git add exit 1 ("paths are
        // ignored") when the project's .gitignore lists it too — the
        // same failure that killed agent-os checkpoints (2026-11-26).
        try {
            const excludePath = path.join(dir, '.git', 'info', 'exclude')
            fs.mkdirSync(path.dirname(excludePath), { recursive: true })
            const patterns = ['.env', '.env.*', 'node_modules/', '.bera-preview.log', '.bera-revisions/']
            const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : ''
            const missing = patterns.filter(pattern => !existing.split('\n').includes(pattern))
            if (missing.length) fs.appendFileSync(excludePath, (existing && !existing.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n')
        } catch {}
        await git(['add', '-A'], dir, env)
        const commit = await run(`git diff --cached --quiet || git commit -m ${JSON.stringify(message)}`, dir, 120000)
        if (!commit.success) return { success: false, error: commit.output || commit.error }
        await run(`git remote remove origin 2>/dev/null || true; git remote add origin https://github.com/${owner}/${repo}.git`, dir, 30000)
        await git(['branch', '-M', branch], dir, env)
        try {
            const pushed = await git(['push', '-u', 'origin', branch], dir, env)
            return { success: true, output: String(pushed.stdout || '').slice(-2000) }
        } catch (pushError) {
            // A rebuilt project has fresh local history, so a plain push is
            // rejected as non-fast-forward. These repositories are generated
            // and written only by Bera, and a rebuild supersedes the previous
            // generation, so retry once with force.
            const forced = await git(['push', '-u', 'origin', branch, '--force'], dir, env)
            return { success: true, output: String(forced.stdout || '').slice(-2000) }
        }
    } catch (e) {
        return { success: false, error: e.stderr || e.message }
    } finally { try { fs.unlinkSync(askpass) } catch {} }
}

const describeGitHubError = (operation, result) => {
    const status = result?.status ? ` (HTTP ${result.status})` : ''
    const rawDetails = result?.details
    const details = Array.isArray(rawDetails)
        ? rawDetails.map(item => typeof item === 'string' ? item : [item?.resource, item?.field, item?.code, item?.message].filter(Boolean).join(' ')).filter(Boolean).join('; ')
        : typeof rawDetails === 'string' ? rawDetails : ''
    return `${operation}${status}: ${result?.error || result?.message || 'unknown error'}${details ? ` — ${details}` : ''}`
}

const validateExistingRepository = (repo, owner, repoName, isPrivate) => {
    if (!repo || repo.error || !repo.html_url) throw new Error(describeGitHubError('GitHub repository lookup failed', repo))
    const actualOwner = String(repo.owner?.login || '')
    if (!actualOwner || actualOwner.toLowerCase() !== String(owner || '').toLowerCase()) {
        throw new Error(`Repository ${repoName} could not be verified as belonging to the authenticated GitHub owner.`)
    }
    if (typeof repo.private === 'boolean' && repo.private !== Boolean(isPrivate)) {
        throw new Error(`Repository ${owner}/${repoName} already exists with different visibility. Bera did not change its visibility; choose another name or update the repository settings explicitly.`)
    }
    return repo
}

const getOrCreateRepository = async (owner, repoName, { isPrivate = false, description = '', token } = {}) => {
    const existing = await github.getRepo(owner, repoName, token)
    if (!existing?.error) return validateExistingRepository(existing, owner, repoName, isPrivate)
    if (existing.status !== 404) throw new Error(describeGitHubError('GitHub repository lookup failed', existing))

    // Keep the options object exactly { autoInit: false } unless a specific
    // requester token was resolved — existing callers/tests rely on the shape.
    const createOptions = { autoInit: false }
    if (token) createOptions.token = token
    const created = await github.createRepo(repoName, isPrivate, description, createOptions)
    if (!created?.error && created?.html_url) return validateExistingRepository(created, owner, repoName, isPrivate)

    // A prior approval attempt may have created the repository before a later push step failed.
    // Re-check after a conflict so retries can safely continue against that exact owner's repo.
    if (created?.status === 422) {
        const afterConflict = await github.getRepo(owner, repoName, token)
        if (!afterConflict?.error && afterConflict?.html_url) {
            return validateExistingRepository(afterConflict, owner, repoName, isPrivate)
        }
    }
    throw new Error(describeGitHubError('GitHub repository creation failed', created))
}

const lifecycle = async (options = {}) => {
    const userId = options.userId || 'shared'
    const requestedName = options.name || options.projectName || 'bera-project'
    const name = safeId(requestedName)
    const id = options.projectId || `${name}-${crypto.randomBytes(4).toString('hex')}`
    const userRoot = getUserWorkspace(userId)
    const dir = path.resolve(options.projectDir || path.join(userRoot, name))
    const record = updateRecord({
        id, name, userId, dir, type: options.type || 'node', description: options.description || '',
        status: 'started', stage: 'workspace', createdAt: now(), updatedAt: now(),
        github: null, deployment: null, checks: [], errors: []
    }, {})
    let deploymentScreenshot = null
    try {
        fs.mkdirSync(dir, { recursive: true })
        if (options.sourceDir && path.resolve(options.sourceDir) !== dir) copyDirectory(path.resolve(options.sourceDir), dir)
        else if (!fs.readdirSync(dir).length) scaffold(dir, name, options.type || 'node', options.description || '')
        updateRecord(record, { stage: 'inspect', status: 'running' })

        const project = inspectProject(dir)
        record.project = project
        updateRecord(record, { stage: 'install' })
        if (project.packageManager) {
            const install = await run(`${project.packageManager} install --no-audit --no-fund`, dir, options.installTimeout || 180000)
            record.checks.push({ name: 'install', ...install })
            if (!install.success) throw new Error(`Dependency installation failed: ${install.output}`)
        }
        if (project.hasPython && fs.existsSync(path.join(dir, 'main.py'))) {
            const py = await run('python3 -m py_compile main.py', dir, 30000)
            record.checks.push({ name: 'python-compile', ...py })
            if (!py.success) throw new Error(`Python validation failed: ${py.output}`)
        }
        if (project.buildCommand) {
            updateRecord(record, { stage: 'build' })
            const build = await run(project.buildCommand, dir, options.buildTimeout || 180000)
            record.checks.push({ name: 'build', ...build })
            if (!build.success) throw new Error(`Build failed: ${build.output}`)
        }
        if (project.scripts.test) {
            const test = await run(`${project.packageManager} test -- --runInBand`, dir, options.testTimeout || 120000)
            record.checks.push({ name: 'test', ...test })
            if (!test.success && options.requireTests) throw new Error(`Tests failed: ${test.output}`)
        }
        updateRecord(record, { stage: 'github' })
        // Bring-your-own credentials: publish under the requester's own
        // GitHub account when they have linked a token. The owner falls back
        // to the bot-wide token; a non-owner with no token of their own is
        // blocked here — honestly, and only here: the local build above has
        // already succeeded and the project stays saved on disk.
        let requesterIsOwner = false
        try { requesterIsOwner = Boolean(require('../../Auth').isAuthorized(userId)?.isOwner) } catch {}
        const requesterToken = github.getTokenFor(userId)
        if (!requesterToken) {
            throw new Error(requesterIsOwner
                ? 'GitHub token is not configured.'
                : 'Publishing needs your own GitHub account: set your GitHub token first with .setghtoken in a private chat with me, then ask me to publish again. Your project was built and saved locally — nothing was published.')
        }
        const owner = options.owner || await github.getOwner(requesterToken)
        if (!owner) throw new Error('GitHub account is not connected.')
        const repoName = safeId(options.repoName || name)
        let repo = options.repoUrl ? { html_url: options.repoUrl, clone_url: options.repoUrl } : null
        if (!repo) {
            repo = await getOrCreateRepository(owner, repoName, {
                // Public by default: BeraHost has no GitHub account connected
                // (GET /github/status → connected: false), so it can only clone
                // public repositories. Pass private: true explicitly to keep a
                // repo private (it then cannot deploy on BeraHost).
                isPrivate: options.private === true,
                description: options.description || `Project ${name} created by Bera AI`,
                token: requesterToken
            })
        }
        const pushed = await pushToGitHub(dir, owner, repo.name || repoName, options.branch || 'main', options.commitMessage, requesterToken)
        if (!pushed.success) throw new Error(`GitHub push failed: ${pushed.error}`)
        record.github = { owner, repo: repo.name || repoName, url: repo.html_url || `https://github.com/${owner}/${repo.name || repoName}`, branch: options.branch || 'main' }
        updateRecord(record, { stage: 'deployed' })

        if (options.deploy !== false) {
            const production = options.environment === 'production'
            const repoIsPrivate = typeof repo.private === 'boolean' ? repo.private : options.private === true
            if (production && !options.approveProduction) {
                record.deployment = { status: 'approval_required', production: true }
                updateRecord(record, { status: 'awaiting_approval', stage: 'deployment_approval' })
            } else {
                // Deploy under the requester's own BeraHost account when
                // they have linked a key. A non-owner without their own key
                // stops here — after the code is safely on GitHub — instead
                // of silently deploying on the owner's account and plan.
                const resolvedBh = await berahost.resolveKeyFor(userId)
                if (resolvedBh.error) throw new Error(`Your project is published to GitHub, but ${resolvedBh.error}`)
                if (!resolvedBh.key && !requesterIsOwner) {
                    throw new Error('Your project is published to GitHub, but deploying needs your own BeraHost account: set your BeraHost API key with .setbhkey in a private chat with me, then ask me to deploy again.')
                }
                const bhKey = resolvedBh.key || undefined
                const deployment = await berahost.createWebDeployment({
                    repoUrl: `https://github.com/${owner}/${repo.name || repoName}`,
                    branch: options.branch || 'main',
                    customName: name,
                    buildCommand: project.buildCommand || options.buildCommand || '',
                    startCommand: project.startCommand || options.startCommand || '',
                    envVars: options.envVars || {},
                    autoDeploy: Boolean(options.autoDeploy && production)
                }, bhKey)
                if (!deployment.success) {
                    const deploymentError = String(deployment.error || 'unknown error')
                    const privateCloneHint = repoIsPrivate && /404|not found|download failed/i.test(deploymentError)
                        ? ' The GitHub repository is private, and Bera’s BeraHost request does not configure a dedicated GitHub clone credential. This 404 is consistent with BeraHost lacking access. Bera kept the repository private; configure BeraHost’s supported private-repository access or explicitly approve making the source public.'
                        : ''
                    throw new Error(`BeraHost deployment failed: ${deploymentError}${privateCloneHint}`)
                }
                record.deployment = { id: deployment.id, status: deployment.status, url: extractDeploymentUrl(deployment.data) || extractDeploymentUrl(deployment) || null, production }
                updateRecord(record, { stage: 'deployment_poll' })
                const final = await berahost.pollWebDeployment(deployment.id, options.deployTimeout || 120000, 5000, bhKey)
                if (final.success) {
                    const d = final.deployment || {}
                    record.deployment = { ...record.deployment, ...d, id: deployment.id, url: extractDeploymentUrl(d) || record.deployment.url }
                }
                if (!/^running$/i.test(String(record.deployment.status || ''))) {
                    // Self-heal: a terminally failed deployment gets one
                    // diagnosis from its own BeraHost build log. When the
                    // cause is one the bot can fix itself (today: a
                    // hardcoded listen port), fix the project and redeploy
                    // once instead of just reporting the failure.
                    let failureLogLine = ''
                    let deploymentFailed = /fail|error|suspend|crash/i.test(String(record.deployment.status || ''))
                    if (!deploymentFailed && !options.selfHealAttempted) {
                        // The poll can end while BeraHost still shows the
                        // deployment as building/queued even though the
                        // process already died — the log tells the truth
                        // (this is how a dead SkyCast URL got handed out).
                        try {
                            const detail = await berahost.getWebDeployment(deployment.id, bhKey)
                            const log = String(detail?.deployment?.buildLog || detail?.buildLog || '')
                            if (/exited before opening its assigned port|Cannot find module|EADDRINUSE/i.test(log)) {
                                deploymentFailed = true
                                failureLogLine = deploymentLogErrorLine(log)
                            }
                        } catch { /* best-effort */ }
                    }
                    if (deploymentFailed && !options.selfHealAttempted) {
                        try {
                            const detail = await berahost.getWebDeployment(deployment.id, bhKey)
                            const log = String(detail?.deployment?.buildLog || detail?.buildLog || '')
                            failureLogLine = deploymentLogErrorLine(log) || failureLogLine
                            const diagnosis = diagnoseDeploymentFailure(log)
                            // 'redeploy' needs no project change — the retry
                            // itself is the fix. Other fixes must actually
                            // change a file before a redeploy is worthwhile.
                            const fixApplied = diagnosis?.fix === 'redeploy'
                                ? true
                                : (diagnosis?.fix ? fixDiagnosedProjectIssue(dir, diagnosis) : false)
                            if (fixApplied) {
                                const healed = await lifecycle({ ...options, selfHealAttempted: true })
                                if (healed.success) {
                                    healed.record.deployment = { ...healed.record.deployment, selfHealed: { cause: diagnosis.summary, failedDeploymentId: deployment.id } }
                                    return healed
                                }
                                if (healed.record?.deployment?.status) failureLogLine = deploymentLogErrorLine(String(healed.record.deployment.buildLog || '')) || failureLogLine
                            }
                        } catch { /* diagnosis is best-effort; the honest error below still applies */ }
                    }
                    // The fresh deployment did not reach "running": it failed
                    // on BeraHost's side, or their builder is stuck and the
                    // poll window elapsed (deployments have hung in
                    // "building" there). If an earlier deployment of this
                    // project is live (verified over HTTP), hand out its URL
                    // instead — it already serves the updated repository.
                    // With no live fallback, a failed deployment is an honest
                    // error; a still-building one keeps its URL as before.
                    const fallback = await findRunningDeploymentForProject(name, deployment.id, bhKey)
                    if (fallback) {
                        record.deployment = { ...fallback, production, replacedFailedDeployment: deployment.id }
                    } else if (deploymentFailed) {
                        const privateHint = repoIsPrivate ? ' The repository is private, and BeraHost cannot clone private repositories (it has no GitHub account connected) — this failure is consistent with that. Make the repository public to deploy it.' : ''
                        const logHint = failureLogLine ? ` BeraHost log: ${failureLogLine}` : ''
                        throw new Error(`BeraHost deployment failed (status: ${record.deployment.status}). The code was pushed to GitHub, but the site is not live.${privateHint}${logHint}`)
                    }
                }
                if (record.deployment.url) {
                    const shot = await takeScreenshot(record.deployment.url)
                    record.preview = shot.success
                        ? { captured: true, mimetype: shot.mimetype || 'image/png', size: shot.buffer?.length || 0 }
                        : { captured: false, error: shot.error }
                    if (shot.success && Buffer.isBuffer(shot.buffer)) {
                        deploymentScreenshot = { buffer: shot.buffer, mimetype: shot.mimetype || 'image/png' }
                    }
                }
                updateRecord(record, { status: record.deployment.status || 'deployed', stage: 'complete' })
            }
        } else updateRecord(record, { status: 'ready_for_deployment', stage: 'complete' })
        return { success: true, record, report: formatReport(record), screenshot: deploymentScreenshot }
    } catch (e) {
        record.errors.push({ stage: record.stage, error: e.message, at: now() })
        updateRecord(record, { status: 'failed', stage: 'failed' })
        return { success: false, record, error: e.message, report: formatReport(record) }
    }
}

const formatReport = record => [
    `Project: ${record.name}`,
    `Status: ${record.status}`,
    `Stage: ${record.stage}`,
    `Workspace: ${record.dir}`,
    record.github ? `GitHub: ${record.github.url}` : null,
    record.deployment?.url ? `BeraHost: ${record.deployment.url}` : record.deployment?.status === 'approval_required' ? 'BeraHost: production approval required' : null,
    record.errors?.length ? `Error: ${record.errors.at(-1).error}` : null
].filter(Boolean).join('\n')

const getProject = id => loadState().projects[id] || null
const listProjects = userId => Object.values(loadState().projects).filter(p => !userId || p.userId === userId)

module.exports = { lifecycle, getProject, listProjects, inspectProject, formatReport, getOrCreateRepository, extractDeploymentUrl, diagnoseDeploymentFailure, deploymentLogErrorLine, fixDiagnosedProjectIssue }
