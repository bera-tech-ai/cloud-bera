'use strict'

// Regression (2026-12-16 crash loop): the client bot came online, sent an
// image, then aborted with "munmap_chunk(): invalid pointer" every restart.
// Cause: TWO sharp/libvips copies in one process — staticmaps' sharp 0.33.2
// loaded at startup via the distance command, and the sharp 0.32.6 npm
// auto-installed for Baileys' peer dep, loaded when Baileys made the image
// thumbnail. Reproduced locally: require distance + sharp thumbnail = abort.
// Fix: one pinned sharp for the whole tree (direct dep + overrides), canvas
// optional (already lazy-loaded with a graceful error), and staticmaps
// lazy-loaded inside .distance instead of at command-load time.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))

test('exactly one sharp version in the lockfile tree', () => {
    const sharps = Object.entries(lock.packages)
        .filter(([p]) => p.endsWith('node_modules/sharp'))
        .map(([p, meta]) => [p, meta.version])
    assert.equal(sharps.length, 1, `expected 1 sharp, got ${JSON.stringify(sharps)}`)
    assert.equal(sharps[0][0], 'node_modules/sharp')
    assert.equal(sharps[0][1], pkg.dependencies.sharp)
})

test('sharp is pinned direct and forced tree-wide via overrides', () => {
    assert.match(pkg.dependencies.sharp, /^\d+\.\d+\.\d+$/)
    assert.equal(pkg.overrides?.sharp, '$sharp')
})

test('canvas is optional, not a hard dependency', () => {
    assert.equal(pkg.dependencies.canvas, undefined)
    assert.ok(pkg.optionalDependencies?.canvas)
})

test('distance command does not load staticmaps/sharp at require time', () => {
    const src = fs.readFileSync(
        path.join(root, 'Library/xadon-pack/src/commands/tools/distance.js'), 'utf8')
    const topLevel = src.split('module.exports')[0]
    // The lazy loader may mention require('staticmaps'), but it must be
    // inside loadStaticMaps(), not executed on module load.
    assert.match(topLevel, /function loadStaticMaps\(\)/)
    assert.doesNotMatch(topLevel, /^let StaticMaps = null; try \{ StaticMaps = require/m)
    assert.doesNotMatch(topLevel, /^const .*require\('staticmaps'\)/m)
})
