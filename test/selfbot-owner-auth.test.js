'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const handlerSrc = fs.readFileSync(path.join(__dirname, '..', 'Handler', 'index.js'), 'utf8')

const extractFn = (name) => {
    const match = handlerSrc.match(new RegExp(`const ${name} = [\\s\\S]*?\\n}`))
    assert.ok(match, `${name} helper must exist in Handler/index.js`)
    return new Function(`${match[0]}; return ${name}`)()
}

test('message timestamps from Baileys Long-like values are normalized', () => {
    const toMsgTs = extractFn('toMsgTs')
    assert.equal(toMsgTs(1770000000), 1770000000)
    assert.equal(toMsgTs('1770000000'), 1770000000)
    assert.equal(toMsgTs({ toNumber: () => 1770000000 }), 1770000000)
    assert.equal(toMsgTs({}), 0)
})

test('own-account messages stay owner-authorized after LID remapping on restart', () => {
    const isOwnAccountMessage = extractFn('isOwnAccountMessage')
    assert.equal(isOwnAccountMessage({}, { fromMe: true }), true)
    assert.equal(isOwnAccountMessage(
        { user: { id: '254116763755@s.whatsapp.net' } },
        { fromMe: false, sender: '123456@lid', senderAlt: '254116763755@s.whatsapp.net' }
    ), true)
    assert.equal(isOwnAccountMessage(
        { user: { id: '254116763755@s.whatsapp.net' } },
        { fromMe: false, sender: '254700000000@s.whatsapp.net' }
    ), false)
})

test('Handler grants owner auth to own-account messages and keeps inbound diagnostics opt-in', () => {
    assert.match(handlerSrc, /if \(!isOwner && isOwnAccountMessage\(conn, m\)\)/)
    assert.match(handlerSrc, /isOwner: isOwnerVoice/)
    assert.match(handlerSrc, /BERA_DEBUG_INBOUND/)
})
