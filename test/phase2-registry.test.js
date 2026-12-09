'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
    buildCommandMap, RegistryCollisionError, loadCollisionAliases,
    resolveImportedRoute, generateHelp, listCommands,
} = require('../Library/lib/command-registry')

const handlerA = async () => {}
handlerA.commands = ['ping', 'pong']
const handlerB = async () => {}
handlerB.commands = ['ping', 'other']

test('strict build fails loudly on a Bera-vs-Bera collision', () => {
    assert.throws(
        () => buildCommandMap([handlerA, handlerB], { strict: true }),
        (error) => error instanceof RegistryCollisionError && /ping/.test(error.message),
    )
})

test('the same handler re-registering a name is not a collision', () => {
    const { map, collisions } = buildCommandMap([handlerA, handlerA], { strict: true })
    assert.equal(collisions.length, 0)
    assert.equal(map.get('ping'), handlerA)
})

test('non-strict build keeps the first handler and reports every collision', () => {
    const { map, collisions } = buildCommandMap([handlerA, handlerB], { strict: false })
    assert.equal(map.get('ping'), handlerA)
    assert.equal(collisions.length, 1)
    assert.equal(collisions[0].name, 'ping')
})

test('collision-alias doc parses and resolves via alias or .beraextra', () => {
    const markdown = fs.readFileSync(path.join(__dirname, '..', 'bera-command-collision-aliases.md'), 'utf8')
    assert.match(markdown, /resolved-via-registry/)
    const aliases = loadCollisionAliases(markdown)
    assert.ok(aliases.size >= 90, `expected >=90 entries, got ${aliases.size}`)
    assert.equal(aliases.get('enhance').route, '.autofix')
    assert.equal(aliases.get('upscale').route, '.beraextra Media-Modifier/Upscale.js')
    assert.equal(resolveImportedRoute('enhance', { alias: ['autofix'] }, aliases), '.autofix')
    assert.equal(
        resolveImportedRoute('upscale', { name: 'upscale', sourceFile: 'Media-Modifier/Upscale.js' }, aliases),
        '.beraextra Media-Modifier/Upscale.js',
    )
})

test('declared shadowed duplicates resolve first-wins with no collision', () => {
    const winner = async () => {}
    winner.__source = 'Commands/group.js'
    winner.commands = ['tagall', 'kick']
    const loser = async () => {}
    loser.__source = 'Plugins/grouptools.js'
    loser.commands = ['tagall', 'unique']
    const declared = { tagall: { winner: 'Commands/group.js', shadowed: ['Plugins/grouptools.js'] } }
    // strict mode must pass: the duplicate is declared, behaviour unchanged
    const { map, collisions, shadowed } = buildCommandMap([winner, loser], { strict: true, shadowed: declared })
    assert.equal(collisions.length, 0)
    assert.equal(map.get('tagall'), winner)
    assert.equal(map.get('unique'), loser)
    assert.deepEqual(shadowed, [{ name: 'tagall', winner: 'Commands/group.js', shadowed: 'Plugins/grouptools.js' }])
})

test('undeclared or changed duplicates still collide (declaration cannot rot)', () => {
    const winner = async () => {}
    winner.__source = 'Commands/group.js'
    winner.commands = ['tagall']
    const newcomer = async () => {}
    newcomer.__source = 'Plugins/newthing.js'
    newcomer.commands = ['tagall']
    const declared = { tagall: { winner: 'Commands/group.js', shadowed: ['Plugins/grouptools.js'] } }
    const { collisions } = buildCommandMap([winner, newcomer], { strict: false, shadowed: declared })
    assert.equal(collisions.length, 1)
    assert.throws(
        () => buildCommandMap([winner, newcomer], { strict: true, shadowed: declared }),
        RegistryCollisionError,
    )
    // winner changed (load order flipped) is also a real collision
    const flipped = buildCommandMap([newcomer, winner], { strict: false, shadowed: declared })
    assert.equal(flipped.collisions.length, 1)
})

test('shadowed-commands.json is well-formed', () => {
    const declared = require('../Library/lib/shadowed-commands.json')
    const names = Object.keys(declared)
    assert.ok(names.length >= 100, `expected >=100 declared duplicates, got ${names.length}`)
    for (const [name, decl] of Object.entries(declared)) {
        assert.ok(decl.winner, `${name} missing winner`)
        assert.ok(Array.isArray(decl.shadowed) && decl.shadowed.length, `${name} missing shadowed`)
        assert.ok(!decl.shadowed.includes(decl.winner), `${name} winner also shadowed`)
    }
})

test('help is generated from the effective registry', () => {
    const { map } = buildCommandMap([handlerA], { strict: false })
    const help = generateHelp(map, { prefix: '.' })
    assert.match(help, /\.ping/)
    assert.match(help, /\.pong/)
    assert.match(help, /Commands \(2\)/)
    assert.equal(listCommands(map).length, 1)
    assert.deepEqual(listCommands(map)[0].aliases, ['pong'])
})
