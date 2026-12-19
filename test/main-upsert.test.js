'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { makeUpsertGate } = require('../src/whatsapp/upsert');

const NOW = 1_700_000_000_000;
const SELF_JID = '254700000001@s.whatsapp.net';
const CONTACT_JID = '254700000002@s.whatsapp.net';

function packet(id, { fromMe = false, age = 10, text = 'ping', jid = CONTACT_JID } = {}) {
  return {
    key: { id, fromMe, remoteJid: jid },
    messageTimestamp: NOW / 1000 - age,
    message: { deviceSentMessage: { destinationJid: jid, message: { conversation: text } } },
  };
}

test('routes fresh queued commands and skips old history and duplicate IDs across restart', () => {
  const store = new Map();
  const options = { store, now: () => NOW, isCommand: text => text === 'ping' };
  const receive = makeUpsertGate(options);
  const live = packet('live');
  assert.equal(receive('notify', live).command, true);
  assert.equal(receive('append', live), null);

  const afterRestart = makeUpsertGate(options);
  assert.equal(afterRestart('append', live), null);
  assert.equal(afterRestart('append', packet('owner', { fromMe: true, age: 500 })).text, 'ping');
  assert.equal(afterRestart('append', packet('new-incoming')).text, 'ping');
  assert.equal(afterRestart('append', packet('old-incoming', { age: 121 })), null);
  assert.equal(afterRestart('append', packet('old-owner', { fromMe: true, age: 1801 })), null);
  assert.equal(afterRestart('append', packet('old-chatter', { text: 'just catching up' })), null);
  assert.equal(afterRestart('history', packet('history')), null);
});

test('wrapped pings from append batches get a plain Pong through the regular router', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const database = new Map();
  class Collection {
    constructor(name, defaults = {}) {
      if (!database.has(name)) database.set(name, { ...defaults });
      this.name = name;
    }
    all() { return database.get(this.name); }
    get(key, fallback) { return this.all()[key] ?? fallback; }
    set(key, value) { this.all()[key] = value; return value; }
    entries() { return Object.entries(this.all()); }
    has(key) { return Object.hasOwn(this.all(), key); }
    update(key, update, fallback) { return this.set(key, update(this.get(key, fallback))); }
    delete(key) { delete this.all()[key]; }
  }
  const dbPath = require.resolve('../src/db');
  const originalLoad = Module._load;
  Module._load = function load(spec, parent, main) {
    if ((spec === '../db' || spec === './db' || spec.endsWith('/src/db'))
      && Module._resolveFilename(spec, parent, main) === dbPath) {
      return { Collection, flushAllSync() {} };
    }
    return originalLoad.call(this, spec, parent, main);
  };

  const sends = [];
  try {
    const { makeRouter, isCoreMenuCommand } = require('../src/core/router');
    const { parseCommand } = require('../src/plugins');
    const sock = {
      user: { id: SELF_JID },
      sendMessage: async (jid, content) => {
        sends.push({ jid, ...content });
        return { key: { id: `sent-${sends.length}`, remoteJid: jid, fromMe: true } };
      },
      sendPresenceUpdate: async () => {},
    };
    const router = makeRouter({ sock, aiClient: { runAgent: async () => assert.fail('Ping should not use AI') } });
    const receive = makeUpsertGate({
      store: new Map(), now: () => NOW,
      isCommand: text => isCoreMenuCommand(parseCommand(text).text),
    });
    const msg = packet('owner-ping', { fromMe: true, jid: SELF_JID, text: '.ping' });
    assert.equal(receive('append', msg).command, true);
    await router.handleIncoming(msg);
    assert(sends.some(sent => sent.jid === SELF_JID && /Pong!/i.test(sent.text)));

    const incoming = packet('contact-ping');
    assert.equal(receive('append', incoming).command, true);
    await router.handleIncoming(incoming);
    assert(sends.some(sent => sent.jid === CONTACT_JID && /Pong!/i.test(sent.text)));
    assert(sends.every(sent => !sent.buttons));
  } finally {
    Module._load = originalLoad;
  }
});
