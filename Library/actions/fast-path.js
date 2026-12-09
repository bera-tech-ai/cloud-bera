'use strict'

// ── Fast path for conversational "Agent, ..." turns ─────────────────────────
// Live evidence 2026-12-09: "Agent, niambie hadithi fupi…" fell through to
// the full agent loop — a 31k-char tool system prompt on the 'hard' route
// (Hydrogen 503 → Nemotron :free ~30s) — and took ~1 minute for a story.
// Simple conversational turns need no tools: they answer via the everyday
// chat route (Flash-Lite, ~5s measured). The agent loop stays for genuine
// multi-step/tool/build tasks, and deterministic pre-dispatch actions
// (search, member lookup, voice mode, …) still run first inside
// beraai.generateFastReply.

const FAST_INTENTS = new Map([
    ['chat', 'chat'],
    ['casual', 'chat'],
    ['explain', 'chat'],
    ['essay', 'chat'],
    ['fun_story', 'chat'],
    // A code question ("write a function that…") is conversational too;
    // 'hard' (Hydrogen → GPT-OSS-120B) measured ~3-7s vs Flint :free
    // ~35s/empty on the coding route. Builds still use the agent loop.
    ['code_gen', 'hard']
])

// Text that clearly wants action/tools even if the intent router said
// chat — never fast-path these.
const ACTION_TEXT = /\b(build|deploy|publish|install|download|send|forward|pin|unpin|react|kick|remove|delete|ban|mute|remind|schedule|search|find|look up|run|execute|start|stop|restart|update|fix|edit|write (?:a |the )?file|save|upload|clone|push|commit)\b/i

const classifyFastPath = (text, intent) => {
    const kind = FAST_INTENTS.get(String(intent || ''))
    if (!kind) return { fast: false, kind: null }
    const t = String(text || '').trim()
    if (!t) return { fast: false, kind: null }
    // Long pasted content / multi-part tasks belong to the agent loop.
    if (t.length > 1200) return { fast: false, kind: null }
    if (intent === 'chat' && ACTION_TEXT.test(t)) return { fast: false, kind: null }
    return { fast: true, kind }
}

module.exports = { classifyFastPath, FAST_INTENTS }
