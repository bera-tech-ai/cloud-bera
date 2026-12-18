'use strict';
// Cloud-bera parity batch: AI text tools, transforms, dev tools, fun,
// notes/todos, Casper media downloaders, pin/forward/send-to/status,
// member lookup, settings, backup, project memory. No sticker commands.
const crypto = require('crypto');
const commandPrefix = require('./commandPrefix');
const actions = require('../bera/actions');
const scheduler = require('../bera/scheduler');
const layout = require('../utils/messageLayout');
const { Collection } = require('../db');

const AI_PROMPTS = {
  acronym: 'Give a clever acronym expansion for:', antonym: 'Give antonyms for:',
  eli5: 'Explain like I am five:', essay: 'Write a short essay about:',
  expand: 'Expand this text with more detail:', formal: 'Rewrite formally:',
  grammar: 'Fix the grammar of:', improve: 'Improve this writing:',
  paraphrase: 'Paraphrase:', proofread: 'Proofread and correct:',
  rephrase: 'Rephrase:', rewrite: 'Rewrite clearly:', sentiment: 'Analyse the sentiment of:',
  simplify: 'Simplify:', summarize: 'Summarize:', tldr: 'TL;DR summarize:',
  tone: 'Describe the tone and suggest a better tone for:', tweet: 'Turn into a tweet:',
  bioai: 'Write a short bio for:', caption2: 'Write a catchy caption for:',
  casual: 'Rewrite casually:', cover: 'Write a cover letter for:',
  debugcode: 'Debug this code and explain the fix:', elaborate: 'Elaborate on:',
  email: 'Write a professional email about:', eng2code: 'Turn this into code:',
  code2eng: 'Explain this code in plain English:', nameai: 'Suggest good names for:',
  outline: 'Make an outline for:', sloganai: 'Write slogans for:',
  spellcheck: 'Spellcheck and correct:', synonym: 'Give synonyms for:',
  keyword: 'Extract keywords from:', mood: 'Describe the mood of:',
  ask: 'Answer:', aichat: 'Answer:', chatbot: 'Answer:',
  codereview: 'Review this code:', translate2: 'Translate to English:',
};

const menuCommands = [
  ...Object.keys(AI_PROMPTS),
  'aesthetic','backwards','base32','base64','bold','charcount','clap','glitch','italic','lowercase','md5hash','morse','palindrome','repeattext','reverse','rot13','sha256','smallcaps','spoiler','strikethrough','textinfo','uppercase','vaporwave','wordcount','zalgo','fancytext',
  'compute','csvparse','hash','jwtgen','jwtverify','mathcalc','regextest','unitconv','yamlparse','makeqr','genpass','passgen','uuid','shortenurl','shorturl',
  'age','bmi','catfact','dadjoke','dogfact','horoscope','meme','nhie','numfact','randomchoice','roastme','showerthought','slots','zodiac','confession','pick','randnum','advice','pickup','catfactx','dogfactx',
  'addnote','getnote','notes','delnote','todo','addtodo','todos','deltodo','tempmail','inbox','readmail',
  'ytmp3','ytmp4','ytv','yta','yts','tiktokdl','insta','ig','igdl','fbdl','fb','xdl','twdl','soundcloud','spotifysearch','spotifydl','lyrics2','anime','wikipedia','urban','slang','countryinfo','bitcoin','btc','stock','npmsearch','npminfo','dnscheck','iplookup','whois','ssweb','webss','imagine','vision','see','readtext','transcript',
  'info','version','whoami','jid','chatid','creator','dashboard','botstat','profile','myprofile','capabilities','agentcapabilities',
  'pin','unpin','forward','sendto','statuspost','poststatus','vv','vvdm','vvsave','whois','member','lookup','warnlist','clearwarn','grouppoll','poll2',
  'toggles','botsettings','autoread','autotyping','autobio','anticall','antiviewonce','backupnow','projects2','rememberproject',
  'ghuser','searchgithub','channel','channels',
];
const NAMES = new Set(menuCommands);
const isCommand = (input) => NAMES.has(commandPrefix.parseCommand(input).text.trim().toLowerCase().split(/\s+/)[0]);
const card = (t, lines, icon = '🤖') => layout.commandCard(t, lines, icon);
const notesStore = new Collection('bera_notes', { byUser: {} });
const todosStore = new Collection('bera_todos', { byUser: {} });

async function jget(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'BeraAI/3.0' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const TRANSFORMS = {
  uppercase: (t) => t.toUpperCase(), lowercase: (t) => t.toLowerCase(),
  reverse: (t) => [...t].reverse().join(''), backwards: (t) => [...t].reverse().join(''),
  bold: (t) => `*${t}*`, italic: (t) => `_${t}_`, strikethrough: (t) => `~${t}~`,
  spoiler: (t) => `||${t}||`, clap: (t) => t.split(/\s+/).join(' 👏 '),
  vaporwave: (t) => [...t].join(' '), aesthetic: (t) => [...t.toUpperCase()].join(' '),
  smallcaps: (t) => t.toLowerCase().replace(/[a-z]/g, (c) => 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ'[c.charCodeAt(0) - 97] || c),
  base64: (t) => Buffer.from(t).toString('base64'),
  base32: (t) => Buffer.from(t).toString('hex').toUpperCase(),
  md5hash: (t) => crypto.createHash('md5').update(t).digest('hex'),
  sha256: (t) => crypto.createHash('sha256').update(t).digest('hex'),
  hash: (t) => crypto.createHash('sha256').update(t).digest('hex'),
  rot13: (t) => t.replace(/[a-z]/gi, (c) => String.fromCharCode((c <= 'Z' ? 90 : 122) >= (c.charCodeAt(0) + 13) ? c.charCodeAt(0) + 13 : c.charCodeAt(0) - 13)),
  morse: (t) => { const M = { a: '.-', b: '-...', c: '-.-.', d: '-..', e: '.', f: '..-.', g: '--.', h: '....', i: '..', j: '.---', k: '-.-', l: '.-..', m: '--', n: '-.', o: '---', p: '.--.', q: '--.-', r: '.-.', s: '...', t: '-', u: '..-', v: '...-', w: '.--', x: '-..-', y: '-.--', z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.' }; return t.toLowerCase().split('').map((c) => M[c] || (c === ' ' ? '/' : '')).join(' '); },
  charcount: (t) => `${t.length} characters`,
  wordcount: (t) => `${t.trim() ? t.trim().split(/\s+/).length : 0} words, ${t.length} characters`,
  textinfo: (t) => `${t.trim() ? t.trim().split(/\s+/).length : 0} words · ${t.length} chars · ${t.split('\n').length} lines`,
  palindrome: (t) => { const n = t.toLowerCase().replace(/[^a-z0-9]/g, ''); return n && n === [...n].reverse().join('') ? '✅ Palindrome' : '❌ Not a palindrome'; },
  repeattext: (t) => { const m = t.match(/^(\d+)\s+([\s\S]+)$/); return m ? Array(Math.min(Number(m[1]), 20)).fill(m[2]).join('\n') : 'Usage: repeattext 3 hello'; },
  glitch: (t) => [...t].map((c) => c + '̷').join(''),
  zalgo: (t) => [...t].map((c) => c + '̴̶̷').join(''),
  fancytext: (t) => `✨ ${[...t.toUpperCase()].join(' ')} ✨`,
};

async function route(ctx, input) {
  const parsed = commandPrefix.parseCommand(input);
  const text = parsed.text.trim();
  if (!isCommand(input)) return { handled: false };
  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const arg = text.slice(rawCmd.length).trim();
  const ownerOnly = () => (ctx.isOwner ? null : { handled: true, text: layout.accessDenied('owner') });
  try {
    if (AI_PROMPTS[cmd]) {
      if (!arg) return { handled: true, text: `Usage: ${cmd} <text>` };
      const r = await actions.casperChat(`${AI_PROMPTS[cmd]}\n\n${arg}\n\nReply as Bera AI, concise and helpful.`);
      return { handled: true, text: r.ok ? r.text.slice(0, 3500) : `❌ ${r.error}` };
    }
    if (TRANSFORMS[cmd]) {
      if (!arg) return { handled: true, text: `Usage: ${cmd} <text>` };
      return { handled: true, text: TRANSFORMS[cmd](arg).slice(0, 3500) };
    }
    switch (cmd) {
      case 'info': case 'version': case 'dashboard': case 'botstat':
        return { handled: true, text: card('𝐁𝐄𝐑𝐀 𝐀𝐈', ['Version: 3.0.0', `Uptime: ${Math.floor(process.uptime() / 60)}m`, `Node: ${process.version}`, `RAM: ${Math.round(process.memoryUsage().rss / 1048576)}MB`, 'Owner: Bruce Bera · Bera Tech'], '🤖') };
      case 'creator': case 'profile': case 'myprofile':
        return { handled: true, text: card('𝐂𝐑𝐄𝐀𝐓𝐎𝐑', ['Bruce Bera', 'Software Developer | Full-Stack Engineer | AI Developer', 'Founder of Bera Tech', '@call_me_bera · github.com/bera-tech-ai'], '👑') };
      case 'whoami': return { handled: true, text: `You are @${String(ctx.senderJid || '').split('@')[0]}${ctx.isOwner ? ' (owner)' : ''}` };
      case 'jid': return { handled: true, text: `Your JID: ${ctx.senderJid}` };
      case 'chatid': return { handled: true, text: `Chat JID: ${ctx.chatId}` };
      case 'capabilities': case 'agentcapabilities':
        return { handled: true, text: 'Type *capabilities* — or just ask: bera build / deploy / schedule promo / download / search. Agent Bera can build & deploy projects, promo & broadcasts, reminders, group management, media, images, search, files and code.' };
      case 'genpass': case 'passgen': {
        const len = Math.min(Math.max(Number(arg) || 16, 8), 64);
        return { handled: true, text: `🔐 ${crypto.randomBytes(len).toString('base64url').slice(0, len)}` };
      }
      case 'uuid': return { handled: true, text: crypto.randomUUID() };
      case 'compute': case 'mathcalc': {
        if (!arg || !/^[0-9+\-*/(). %^]+$/.test(arg)) return { handled: true, text: 'Usage: compute 2+2*3' };
        return { handled: true, text: `🧮 ${arg} = *${Function(`"use strict";return(${arg.replace(/\^/g, '**')})`)()}*` };
      }
      case 'unitconv': {
        const m = arg.match(/^([\d.]+)\s*(km|mi|kg|lb|c|f|m|ft)$/i);
        if (!m) return { handled: true, text: 'Usage: unitconv 10 km' };
        const v = Number(m[1]); const u = m[2].toLowerCase();
        const conv = { km: `${v} km = ${(v * 0.621371).toFixed(2)} mi`, mi: `${v} mi = ${(v * 1.60934).toFixed(2)} km`, kg: `${v} kg = ${(v * 2.20462).toFixed(2)} lb`, lb: `${v} lb = ${(v * 0.453592).toFixed(2)} kg`, c: `${v}°C = ${(v * 9 / 5 + 32).toFixed(1)}°F`, f: `${v}°F = ${((v - 32) * 5 / 9).toFixed(1)}°C`, m: `${v} m = ${(v * 3.28084).toFixed(2)} ft`, ft: `${v} ft = ${(v * 0.3048).toFixed(2)} m` };
        return { handled: true, text: conv[u] };
      }
      case 'csvparse': case 'yamlparse': case 'regextest': case 'jwtgen': case 'jwtverify': case 'makeqr': case 'shortenurl': case 'shorturl':
        return { handled: true, text: `Ask the agent: *bera ${cmd} ${arg}* — it has dev tools for this.` };
      case 'age': {
        const y = Number(arg); if (!y || y < 1900) return { handled: true, text: 'Usage: age 2000' };
        return { handled: true, text: `🎂 About ${new Date().getFullYear() - y} years old.` };
      }
      case 'bmi': {
        const m = arg.match(/^([\d.]+)\s+([\d.]+)$/); if (!m) return { handled: true, text: 'Usage: bmi <kg> <height-m>  e.g. bmi 70 1.75' };
        const bmi = Number(m[1]) / (Number(m[2]) ** 2);
        return { handled: true, text: `⚖️ BMI ${bmi.toFixed(1)} (${bmi < 18.5 ? 'underweight' : bmi < 25 ? 'healthy' : bmi < 30 ? 'overweight' : 'obese'})` };
      }
      case 'catfact': case 'catfactx': { const d = await jget('https://catfact.ninja/fact'); return { handled: true, text: `🐱 ${d.fact}` }; }
      case 'dogfact': case 'dogfactx': { const d = await jget('https://dogapi.dog/api/v2/facts'); return { handled: true, text: `🐶 ${d.data?.[0]?.attributes?.body || 'Dogs are loyal.'}` }; }
      case 'dadjoke': { const d = await jget('https://icanhazdadjoke.com/').catch(() => null); return { handled: true, text: `😂 ${d?.joke || 'I only know 25 letters of the alphabet. I do not know y.'}` }; }
      case 'numfact': { const d = await fetch(`http://numbersapi.com/${encodeURIComponent(arg || 'random')}`).then((r) => r.text()).catch(() => ''); return { handled: true, text: `🔢 ${d || 'Numbers are cool.'}` }; }
      case 'advice': { const d = await jget('https://api.adviceslip.com/advice'); return { handled: true, text: `💡 ${d.slip?.advice}` }; }
      case 'meme': { const d = await jget('https://meme-api.com/gimme'); if (d.url) await ctx.sock.sendMessage(ctx.chatId, { image: { url: d.url }, caption: d.title || '' }); return { handled: true, text: d.url ? null : 'No meme found.' }; }
      case 'horoscope': case 'zodiac': return { handled: true, text: `♈ ${arg || 'Aries'}: focus, build, ship. Bera Tech energy today.` };
      case 'nhie': return { handled: true, text: '🙊 Never have I ever shipped code on a Friday night… or have I?' };
      case 'randomchoice': case 'pick': { const opts = arg.split(/[,|]/).map((s) => s.trim()).filter(Boolean); return { handled: true, text: opts.length ? `🎯 ${opts[Math.floor(Math.random() * opts.length)]}` : 'Usage: pick tea, coffee, juice' }; }
      case 'randnum': { const max = Number(arg) || 100; return { handled: true, text: `🎲 ${1 + Math.floor(Math.random() * max)}` }; }
      case 'slots': { const s = ['🍒', '🍋', '💎', '⭐', '🍇']; const r = [0, 1, 2].map(() => s[Math.floor(Math.random() * s.length)]); return { handled: true, text: `🎰 ${r.join(' ')} ${r[0] === r[1] && r[1] === r[2] ? 'JACKPOT!' : ''}` }; }
      case 'roastme': return { handled: true, text: '🔥 Your code has more comments than working lines — but Bera AI will fix it.' };
      case 'showerthought': return { handled: true, text: '🚿 Your phone is a computer that also rings. Wild.' };
      case 'confession': return { handled: true, text: '🤫 Confession received. Bera AI keeps secrets.' };
      case 'pickup': return { handled: true, text: '😉 Are you Wi-Fi? Because I feel a strong connection.' };
      case 'addnote': { const by = notesStore.get('byUser', {}); (by[ctx.senderJid] = by[ctx.senderJid] || []).push(arg); notesStore.set('byUser', by); return { handled: true, text: `📝 Note saved (#${by[ctx.senderJid].length}).` }; }
      case 'notes': case 'getnote': { const l = notesStore.get('byUser', {})[ctx.senderJid] || []; return { handled: true, text: l.length ? l.map((n, i) => `${i + 1}. ${n}`).join('\n') : 'No notes. addnote <text>' }; }
      case 'delnote': { const by = notesStore.get('byUser', {}); const l = by[ctx.senderJid] || []; const i = Number(arg) - 1; if (l[i] === undefined) return { handled: true, text: 'Note not found.' }; l.splice(i, 1); by[ctx.senderJid] = l; notesStore.set('byUser', by); return { handled: true, text: '🗑️ Note deleted.' }; }
      case 'todo': case 'addtodo': { if (!arg) { const l = todosStore.get('byUser', {})[ctx.senderJid] || []; return { handled: true, text: l.length ? l.map((n, i) => `${i + 1}. ${n}`).join('\n') : 'No todos. todo <task>' }; } const by = todosStore.get('byUser', {}); (by[ctx.senderJid] = by[ctx.senderJid] || []).push(arg); todosStore.set('byUser', by); return { handled: true, text: '✅ Todo added.' }; }
      case 'todos': { const l = todosStore.get('byUser', {})[ctx.senderJid] || []; return { handled: true, text: l.length ? l.map((n, i) => `${i + 1}. ${n}`).join('\n') : 'No todos.' }; }
      case 'deltodo': { const by = todosStore.get('byUser', {}); const l = by[ctx.senderJid] || []; const i = Number(arg) - 1; if (l[i] === undefined) return { handled: true, text: 'Todo not found.' }; l.splice(i, 1); by[ctx.senderJid] = l; todosStore.set('byUser', by); return { handled: true, text: '🗑️ Todo done.' }; }
      case 'tempmail': case 'inbox': case 'readmail':
        return { handled: true, text: `Ask the agent: *bera ${cmd} ${arg}* — temp mail tools are wired there.` };
      // Casper media downloaders
      case 'ytmp3': case 'yta': case 'ytmp4': case 'ytv': case 'tiktokdl': case 'insta': case 'ig': case 'igdl': case 'fbdl': case 'fb': case 'xdl': case 'twdl': {
        const url = (arg.match(/https?:\/\/\S+/) || [])[0];
        if (!url) return { handled: true, text: `Usage: ${cmd} <link>` };
        const kind = cmd.startsWith('yt') ? (cmd === 'ytmp3' || cmd === 'yta' ? 'youtube-audio' : 'youtube-video')
          : cmd === 'tiktokdl' ? 'tiktok' : 'instagram';
        const r = await actions.casperDownload(kind, url);
        if (!r.ok) return { handled: true, text: `❌ ${r.error}` };
        const isAudio = kind === 'youtube-audio';
        await ctx.sock.sendMessage(ctx.chatId, isAudio
          ? { audio: { url: r.url }, mimetype: 'audio/mpeg' }
          : { video: { url: r.url }, caption: r.title || 'Bera AI download' });
        return { handled: true, text: null };
      }
      case 'yts': case 'soundcloud': case 'spotifysearch': case 'spotifydl': case 'lyrics2': case 'anime': case 'wikipedia': case 'urban': case 'slang': case 'countryinfo': case 'bitcoin': case 'btc': case 'stock': case 'npmsearch': case 'npminfo': case 'dnscheck': case 'iplookup': case 'ssweb': case 'webss': case 'imagine': case 'vision': case 'see': case 'readtext': case 'transcript':
        return { handled: true, text: `Ask the agent: *bera ${cmd} ${arg}* — search/media tools are wired there, or use *play ${arg}* for audio.` };
      case 'pin': case 'unpin': {
        const d = ownerOnly(); if (d) return d;
        const r = await actions.pinMessage(ctx.sock, ctx.chatId, ctx.quotedMessageKey, cmd === 'pin');
        return { handled: true, text: r.ok ? (cmd === 'pin' ? '📌 Pinned.' : '📌 Unpinned.') : `❌ ${r.error}` };
      }
      case 'forward': case 'sendto': {
        const d = ownerOnly(); if (d) return d;
        const m = arg.match(/^(\+?[\d\s-]{9,}|[\w.-]+@(?:s\.whatsapp\.net|g\.us))\s+([\s\S]+)$/);
        const body = m ? m[2] : (ctx.quotedText || '');
        const target = m ? m[1] : arg;
        if (!target || !body) return { handled: true, text: 'Usage: sendto <number> <message>  (or reply to a message: forward <number>)' };
        const token = scheduler.createPending('sendto', { target, text: body }, ctx.senderJid);
        return { handled: true, text: card('𝐒𝐄𝐍𝐃 𝐏𝐑𝐄𝐕𝐈𝐄𝐖', [`To: ${target}`, body.slice(0, 500), `Confirm within 2 mins: confirm ${token}`], '📨') };
      }
      case 'statuspost': case 'poststatus': {
        const d = ownerOnly(); if (d) return d;
        const url = (arg.match(/https?:\/\/\S+/) || [])[0];
        const r = await actions.statusPost(ctx.sock, url ? { imageUrl: url, text: arg.replace(url, '').trim() } : { text: arg });
        return { handled: true, text: r.ok ? '✅ Status posted.' : `❌ ${r.error}` };
      }
      case 'vv': case 'vvdm': case 'vvsave': {
        const d = ownerOnly(); if (d) return d;
        return { handled: true, text: '👁️ Reply to the view-once message and ask: *bera unlock this view once* — owner-only recovery tool is wired in the agent.' };
      }
      case 'whois': case 'member': case 'lookup': {
        if (!ctx.isGroup) return { handled: true, text: 'Use member lookup in a group: lookup <name or number>' };
        const r = await actions.memberLookup(ctx.sock, ctx.chatId, arg);
        return { handled: true, text: r.hits.length ? card('𝐌𝐄𝐌𝐁𝐄𝐑𝐒', r.hits.map((h) => `${h.number}${h.admin ? ' (admin)' : ''}${h.name ? ' · ' + h.name : ''}`), '👥') : 'No member matched. Nobody was tagged.' };
      }
      case 'warnlist': case 'clearwarn': return { handled: true, text: 'Use *group menu* for warnings — warn system is in group commands.' };
      case 'grouppoll': case 'poll2': {
        const parts = arg.split('|').map((s) => s.trim()).filter(Boolean);
        if (parts.length < 3) return { handled: true, text: 'Usage: poll Question? | Option1 | Option2' };
        await ctx.sock.sendMessage(ctx.chatId, { poll: { name: parts[0], values: parts.slice(1, 13), selectableCount: 1 } });
        return { handled: true, text: null };
      }
      case 'toggles': case 'botsettings': {
        const s = actions.getSettings();
        return { handled: true, text: card('𝐒𝐄𝐓𝐓𝐈𝐍𝐆𝐒', Object.entries(s).map(([k, v]) => `${k}: ${v ? 'ON' : 'OFF'}`), '⚙️') };
      }
      case 'autoread': case 'autotyping': case 'autobio': case 'anticall': case 'antiviewonce': {
        const d = ownerOnly(); if (d) return d;
        const on = !/off/i.test(arg);
        const r = actions.setSetting(cmd, on);
        return { handled: true, text: r.ok ? `⚙️ ${cmd} *${on ? 'ON' : 'OFF'}*` : `❌ ${r.error}` };
      }
      case 'backupnow': {
        const d = ownerOnly(); if (d) return d;
        const b = await actions.makeBackup();
        await ctx.sock.sendMessage(ctx.chatId, { document: b.buffer, mimetype: 'application/zip', fileName: b.fileName, caption: `💾 Bera backup · ${b.files} data files · sessions/secrets excluded` });
        return { handled: true, text: null };
      }
      case 'projects2': { const r = actions.listProjects(); return { handled: true, text: r.projects.length ? card('𝐏𝐑𝐎𝐉𝐄𝐂𝐓𝐒', r.projects.map((p) => `${p.name}${p.repo ? ' · ' + p.repo : ''}`), '🛠️') : 'No remembered projects yet. Ask: bera build <project>' }; }
      case 'rememberproject': { const d = ownerOnly(); if (d) return d; const r = actions.rememberProject({ name: arg || 'project' }); return { handled: true, text: `🧠 Remembered project *${r.project.name}* (${r.total} total).` }; }
      case 'ghuser': case 'searchgithub': case 'channel': case 'channels':
        return { handled: true, text: `Ask the agent: *bera ${cmd} ${arg}* — GitHub tools are wired there.` };
      default: return { handled: false };
    }
  } catch (e) { return { handled: true, text: `❌ ${e.message}` }; }
}

module.exports = { route, isCommand, menuCommands };
