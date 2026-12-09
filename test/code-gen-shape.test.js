'use strict'
// Regression: live 2026-12-09 the coding handler rendered literal
// "undefined" — Handler read r.code while codeGen returned callAI's
// { success, text } shape. Both fields must exist; rendering must
// never produce "undefined".
const test = require('node:test')
const assert = require('node:assert')

const brain = require('../Library/actions/brain')
const agent = require('../Library/actions/agent')

test('codeGen success provides .code and .text; reply renders the code', async () => {
    brain.chat = async () => ({ success: true, text: '```js\nconst isPrime = n => n > 1\n```\nChecks primality.', model: 'gemini/gemini-4-hydrogen', provider: 'gemini' })
    const r = await agent.codeGen('a JavaScript function that checks if a number is prime', 'javascript')
    assert.equal(r.success, true)
    assert.match(r.code, /isPrime/)
    assert.equal(r.text, r.code)
    const reply = agent.formatCodeGenReply('prime check', r)
    assert.match(reply, /isPrime/)
    assert.doesNotMatch(reply, /undefined/)
})

test('codeGen failure renders honest error, never undefined', async () => {
    brain.chat = async () => ({ success: false, error: 'AI unavailable' })
    const r = await agent.codeGen('anything', 'javascript')
    assert.equal(r.success, false)
    assert.ok(r.error)
    const reply = agent.formatCodeGenReply('anything', r)
    assert.match(reply, /AI unavailable/)
    assert.doesNotMatch(reply, /undefined/)
    assert.doesNotMatch(agent.formatCodeGenReply('x', null), /undefined/)
    assert.doesNotMatch(agent.formatCodeGenReply('x', { success: true }), /undefined/)
})
