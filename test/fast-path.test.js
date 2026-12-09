'use strict'
// Fast conversational path + language mirroring (2026-12-09 slow-reply fix).
const test = require('node:test')
const assert = require('node:assert')

const { classifyFastPath } = require('../Library/actions/fast-path')
const { detectIntent } = require('../Library/router')
const { detectMessageLanguage, resolveReplyLanguage } = require('../Library/actions/language-routing')

test('Swahili story request is fast-path chat', () => {
    const text = 'niambie hadithi fupi kuhusu simba na sungura.'
    assert.equal(detectIntent(text), 'chat')
    assert.deepEqual(classifyFastPath(text, detectIntent(text)), { fast: true, kind: 'chat' })
})

test('English chat and code questions are fast-path', () => {
    assert.deepEqual(classifyFastPath('explain why the sky is blue', 'chat'), { fast: true, kind: 'chat' })
    const code = 'write a JavaScript function that checks if a number is prime'
    assert.equal(detectIntent(code), 'code_gen')
    assert.deepEqual(classifyFastPath(code, detectIntent(code)), { fast: true, kind: 'hard' })
})

test('tool/build/action turns stay on the agent loop', () => {
    assert.equal(classifyFastPath('build me a stopwatch app', detectIntent('build me a stopwatch app')).fast, false)
    assert.equal(classifyFastPath('kick @user', 'kick_user').fast, false)
    assert.equal(classifyFastPath('search for the movie Dune', 'chat').fast, false)
    assert.equal(classifyFastPath('send hello to baba', 'chat').fast, false)
    assert.equal(classifyFastPath('x'.repeat(2000), 'chat').fast, false)
})

test('language mirroring: Swahili in, Swahili out; English in, English out', () => {
    assert.equal(detectMessageLanguage('niambie hadithi fupi kuhusu simba na sungura.'), 'sw')
    assert.equal(resolveReplyLanguage('niambie hadithi fupi kuhusu simba na sungura.'), 'sw')
    assert.equal(resolveReplyLanguage('explain why the sky is blue'), 'en')
    assert.equal(resolveReplyLanguage('habari yako rafiki'), 'sw')
})

test('Sheng input resolves to mix, never Sheng out; stored preference wins', () => {
    assert.equal(resolveReplyLanguage('niaje mkuu rada'), 'mixed')
    assert.equal(resolveReplyLanguage('niambie hadithi', 'en'), 'en')
    assert.equal(resolveReplyLanguage('explain this', 'sw'), 'sw')
    assert.equal(resolveReplyLanguage('explain this', 'sheng'), 'mixed')
})
