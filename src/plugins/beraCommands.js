'use strict';
// Bera enhancements plugin (stages 2-5) in base plugin format.
// No sticker commands (removed at Bera direction).
const commandPrefix = require('./commandPrefix');
const scheduler = require('../bera/scheduler');
const chatbera = require('../bera/chatbera');
const berahost = require('../bera/berahost');
const layout = require('../utils/messageLayout');
const beraActions = require('../bera/actions');

const menuCommands = [
  'bera menu','alive','runtime','owner','prefix','setprefix',
  'tagall','hidetag','kick','promote','demote','mute','unmute','grouplink','revoke','groupinfo','members','admins','welcome','goodbye','antilink','antispam',
  'video','ytvideo','download','song','mp3','tiktok','instagram','facebook','twitter','lyrics','movie','search','google','wiki','weather','news','define','translate','calc','time','date',
  'joke','quote','fact','8ball','coinflip','dice','rps','truth','dare','compliment','insult',
  'chatbera','chatbera here','chatbera group','voice','voice auto','autostatusview','autostatuslike','language',
  'promo','promos','cancelpromo','broadcast','bossblast','announceall','gstatusall','confirm','remind','reminders','cancelreminder','cron',
  'berahost','deploy','projects','project','screenshot','analyze','agentos','setbhkey','setghtoken','backup','settings','mode','public','private','restart','shutdown','update','speed','ping2'
];
const NAMES = new Set(menuCommands.map(c => c.split(' ')[0]));
const card = (title, lines, icon='🤖') => layout.commandCard(title, lines, icon);
const isCommand = (input) => { const t = commandPrefix.parseCommand(input).text.trim().toLowerCase(); const first = t.split(/\s+/)[0]; return NAMES.has(first) || /^(chatbera|voice|promo|remind|berahost|screenshot)\b/.test(t); };
async function jget(url) { const r = await fetch(url, { headers: { 'user-agent': 'BeraAI/3.0' } }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }
const pick = a => a[Math.floor(Math.random()*a.length)];
const targetJid = (ctx, args) => ctx.mentions?.[0] || ctx.quotedParticipant || (args[0] && /^\d{7,}$/.test(args[0].replace(/\D/g,'')) ? `${args[0].replace(/\D/g,'')}@s.whatsapp.net` : null);

async function route(ctx, input) {
  const parsed = commandPrefix.parseCommand(input);
  const text = parsed.text.trim();
  if (!isCommand(input)) return { handled: false };
  if (commandPrefix.needsPrefix(parsed) && !/^(chatbera|voice|confirm)\b/i.test(text)) return { handled: true, text: `Try: \`${parsed.prefix}${text}\`` };
  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const arg = text.slice(rawCmd.length).trim();
  const ownerOnly = () => ctx.isOwner ? null : { handled: true, text: layout.accessDenied('owner') };
  const groupOnly = () => ctx.isGroup ? null : { handled: true, text: 'Use this in a group.' };
  try {
    switch (cmd) {
      case 'alive': case 'ping2': return { handled: true, text: card('𝐁𝐄𝐑𝐀 𝐀𝐈', ['✅ Online', `Uptime: ${Math.floor(process.uptime()/60)}m`, 'Bera Tech · Bruce Bera'], '🟢') };
      case 'runtime': case 'speed': return { handled: true, text: card('𝐑𝐔𝐍𝐓𝐈𝐌𝐄', [`Uptime: ${Math.floor(process.uptime())}s`, `Node: ${process.version}`, `RAM: ${Math.round(process.memoryUsage().rss/1048576)}MB`], '⚡') };
      case 'owner': return { handled: true, text: card('𝐎𝐖𝐍𝐄𝐑', ['Bruce Bera', 'Founder of Bera Tech', 'Software Developer | Full-Stack Engineer | AI Developer'], '👑') };
      case 'prefix': return { handled: true, text: `Prefix: *${commandPrefix.getPrefix() || 'none'}*` };
      case 'setprefix': { const d = ownerOnly(); if (d) return d; const r = commandPrefix.setPrefix(arg); return { handled: true, text: r.ok ? `✅ Prefix set to *${r.prefix || 'none'}*` : `❌ ${r.error}` }; }
      case 'bera': if (/^menu$/i.test(arg)) return { handled: true, text: card('𝐁𝐄𝐑𝐀 𝐀𝐈', ['Type *normal menu* for all commands.', 'Talk: *bera <message>*', 'Agent: *agent <task>*'], '🤖') }; return { handled: false };
      // Group admin
      case 'tagall': case 'hidetag': { const g = groupOnly(); if (g) return g; const meta = ctx.groupMeta || await ctx.sock.groupMetadata(ctx.chatId); const jids = meta.participants.map(p=>p.id); const body = cmd==='tagall' ? `${arg||'📢 Attention everyone'}\n${jids.map(j=>'@'+j.split('@')[0]).join(' ')}` : (arg||'📢'); await ctx.sock.sendMessage(ctx.chatId,{text:body,mentions:jids}); return { handled:true, text:null }; }
      case 'kick': case 'promote': case 'demote': { const g=groupOnly(); if(g) return g; const t=targetJid(ctx,args); if(!t) return {handled:true,text:`Usage: ${cmd} @user`}; await ctx.sock.groupParticipantsUpdate(ctx.chatId,[t],cmd==='kick'?'remove':cmd); return {handled:true,text:`✅ ${cmd} done for @${t.split('@')[0]}`}; }
      case 'mute': case 'unmute': { const g=groupOnly(); if(g) return g; await ctx.sock.groupSettingUpdate(ctx.chatId, cmd==='mute'?'announcement':'not_announcement'); return {handled:true,text:cmd==='mute'?'🔇 Group muted (admins only).':'🔊 Group unmuted.'}; }
      case 'grouplink': { const g=groupOnly(); if(g) return g; const code=await ctx.sock.groupInviteCode(ctx.chatId); return {handled:true,text:`🔗 https://chat.whatsapp.com/${code}`}; }
      case 'revoke': { const g=groupOnly(); if(g) return g; await ctx.sock.groupRevokeInvite(ctx.chatId); return {handled:true,text:'✅ Group link revoked.'}; }
      case 'groupinfo': case 'members': case 'admins': { const g=groupOnly(); if(g) return g; const meta=ctx.groupMeta||await ctx.sock.groupMetadata(ctx.chatId); const admins=meta.participants.filter(p=>p.admin); return {handled:true,text:card('𝐆𝐑𝐎𝐔𝐏',[meta.subject||'Group',`Members: ${meta.participants.length}`,`Admins: ${admins.length}`,...admins.slice(0,15).map(a=>'• @'+a.id.split('@')[0])],'👥')}; }
      case 'welcome': case 'goodbye': case 'antilink': case 'antispam': return { handled:true, text:`${cmd} is managed in group settings — use *group menu* for toggles.` };
      // Media / search / info (network, graceful)
      case 'weather': { if(!arg) return {handled:true,text:'Usage: weather <city>'}; const d=await jget(`https://wttr.in/${encodeURIComponent(arg)}?format=j1`); const c=d.current_condition?.[0]; return {handled:true,text:card('𝐖𝐄𝐀𝐓𝐇𝐄𝐑',[arg,`${c?.weatherDesc?.[0]?.value||''} ${c?.temp_C||''}°C`,`Feels ${c?.FeelsLikeC||''}°C · Humidity ${c?.humidity||''}%`],'🌦️')}; }
      case 'wiki': case 'search': case 'google': { if(!arg) return {handled:true,text:`Usage: ${cmd} <query>`}; const d=await jget(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(arg)}`); return {handled:true,text:card('𝐒𝐄𝐀𝐑𝐂𝐇',[d.title||arg,(d.extract||'No summary found.').slice(0,900)],'🔎')}; }
      case 'define': { if(!arg) return {handled:true,text:'Usage: define <word>'}; const d=await jget(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(arg)}`); const m=d[0]?.meanings?.[0]?.definitions?.[0]?.definition; return {handled:true,text:m?`📖 *${arg}*\n${m}`:'No definition found.'}; }
      case 'translate': { const m=arg.match(/^(\w{2})\s+([\s\S]+)$/); if(!m) return {handled:true,text:'Usage: translate <lang> <text>  e.g. translate sw hello'}; const d=await jget(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(m[2])}&langpair=auto|${m[1]}`); return {handled:true,text:`🌐 ${d.responseData?.translatedText||'Translation failed.'}`}; }
      case 'news': { const d=await jget('https://api.rss2json.com/v1/api.json?rss_url=https://feeds.bbci.co.uk/news/world/rss.xml'); const items=(d.items||[]).slice(0,5); return {handled:true,text:card('𝐍𝐄𝐖𝐒',items.map(i=>'• '+i.title),'📰')}; }
      case 'calc': { if(!arg||!/^[0-9+\-*/(). %^]+$/.test(arg)) return {handled:true,text:'Usage: calc 2+2*3'}; const v=Function(`"use strict";return(${arg.replace(/\^/g,'**')})`)(); return {handled:true,text:`🧮 ${arg} = *${v}*`}; }
      case 'time': case 'date': return { handled:true, text:`🕒 ${new Date().toLocaleString('en-GB',{timeZone:'Africa/Nairobi'})} EAT` };
      case 'lyrics': case 'movie': case 'video': case 'ytvideo': case 'download': case 'song': case 'mp3': case 'tiktok': case 'instagram': case 'facebook': case 'twitter':
        return { handled:true, text:`Use *play ${arg||'<song>'}* for audio. For ${cmd}, ask: *bera download ${arg||cmd}* — agent will fetch it or say honestly if the source blocks it.` };
      // Fun
      case 'joke': { try{const d=await jget('https://official-joke-api.appspot.com/random_joke');return{handled:true,text:`😂 ${d.setup}\n${d.punchline}`};}catch{return{handled:true,text:'😂 Why do programmers prefer dark mode? Because light attracts bugs.'};} }
      case 'quote': return { handled:true, text:'💬 “Build real technology, own the infrastructure.” — Bera Tech' };
      case 'fact': return { handled:true, text:pick(['🧠 Honey never spoils.','🧠 Octopuses have three hearts.','🧠 Bananas are berries, strawberries are not.']) };
      case '8ball': return { handled:true, text:`🎱 ${pick(['Yes.','No.','Ask again later.','Very likely.','Unlikely.'])}` };
      case 'coinflip': return { handled:true, text:`🪙 ${Math.random()<0.5?'Heads':'Tails'}` };
      case 'dice': return { handled:true, text:`🎲 ${1+Math.floor(Math.random()*6)}` };
      case 'rps': { const opts=['rock','paper','scissors']; const mine=pick(opts); return {handled:true,text:`✊ You: ${arg||'?'} · Bera: ${mine}`}; }
      case 'truth': return { handled:true, text:pick(['What is your biggest goal this year?','What skill do you want to learn?']) };
      case 'dare': return { handled:true, text:pick(['Send a voice note saying hello.','Share your favourite song.']) };
      case 'compliment': return { handled:true, text:'🌟 You are doing better than you think. Keep building.' };
      case 'insult': return { handled:true, text:'😄 I roast code, not people. Your last bug though… legendary.' };
      // ChatBera / voice / status
      case 'chatbera': { const d=ownerOnly(); if(d) return d; const a=arg.toLowerCase();
        if(a.startsWith('group')) { const on=/\bon\b/.test(a); chatbera.setGroupEnabled(on); return {handled:true,text:`👥 ChatBera group replies *${on?'ON':'OFF'}*`}; }
        if(a.startsWith('here')) { const on=!/\boff\b/.test(a); chatbera.setChatEnabled(ctx.chatId,on); return {handled:true,text:`💬 ChatBera in this chat *${on?'ON':'OFF'}*`}; }
        if(a==='on'||a==='off') { chatbera.setChatEnabled(ctx.chatId,a==='on'); return {handled:true,text:`💬 ChatBera here *${a.toUpperCase()}*`}; }
        const s=chatbera.get(); return {handled:true,text:card('𝐂𝐇𝐀𝐓𝐁𝐄𝐑𝐀',[`This chat: ${s.enabled[ctx.chatId]?'ON':'OFF'}`,`Groups: ${s.groupEnabled?'ON':'OFF'}`,'chatbera here · chatbera group on/off'],'💬')}; }
      case 'voice': { const a=arg.toLowerCase();
        if(a.startsWith('auto')) { const on=/\bon\b/.test(a); if(ctx.isGroup){ const d=ownerOnly(); if(d) return d; chatbera.setVoiceChat(ctx.chatId,on); return {handled:true,text:`🔊 Group voice replies *${on?'ON':'OFF'}* — replies to anyone when ChatBera is on here.`}; } chatbera.setVoiceReply(ctx.senderJid,on); return {handled:true,text:`🔊 Voice replies for you *${on?'ON':'OFF'}*`}; }
        if(!arg) return {handled:true,text:'🔊 voice auto on/off · voice <text>'};
        try{ const buf=await chatbera.ttsBuffer(arg); await ctx.sock.sendMessage(ctx.chatId,{audio:buf,mimetype:'audio/mpeg',ptt:true}); return {handled:true,text:null}; }catch(e){ return {handled:true,text:`❌ Voice failed: ${e.message}`}; } }
      case 'autostatusview': { const d=ownerOnly(); if(d) return d; const on=!/off/i.test(arg); const s=chatbera.setStatus(on,null); return {handled:true,text:`👁️ Auto status view *${s.statusView?'ON':'OFF'}*`}; }
      case 'autostatuslike': { const d=ownerOnly(); if(d) return d; const on=/\bon\b/i.test(arg); const s=chatbera.setStatus(null,on); return {handled:true,text:`❤️ Auto status like *${s.statusLike?'ON':'OFF'}*`}; }
      case 'language': return { handled:true, text:'🌐 Reply language mirrors you: English / Kiswahili. Set with: language en|sw|auto (stored per user by agent).' };
      // Promo / broadcast / reminders
      case 'promo': { const d=ownerOnly(); if(d) return d; const p=scheduler.parsePromoInstruction(arg); if(!p.caption||!p.delayMs) return {handled:true,text:'Usage: promo <caption> in 10 mins  (quote a poster image to attach it)'}; const token=scheduler.createPending('promo',{caption:p.caption,delayMs:p.delayMs,groups:'all'},ctx.senderJid); return {handled:true,text:card('𝐏𝐑𝐎𝐌𝐎 𝐏𝐑𝐄𝐕𝐈𝐄𝐖',[p.caption,`To: all groups · in ${p.label}`,`Confirm within 2 mins: confirm ${token}`],'📣')}; }
      case 'confirm': { const d=ownerOnly(); if(d) return d; const item=scheduler.takePending(arg.trim(),ctx.senderJid); if(!item) return {handled:true,text:'❌ Confirmation expired or not found. Create it again and confirm immediately.'}; if(item.kind==='promo'){ const p=scheduler.schedulePromo({...item.payload,ownerJid:ctx.senderJid}); return {handled:true,text:`✅ Promo scheduled (${p.id}) for ${new Date(p.dueAt).toLocaleString('en-GB',{timeZone:'Africa/Nairobi'})} EAT.`}; } if(item.kind==='broadcast'){ const r=await scheduler.broadcast(ctx.sock,item.payload); return {handled:true,text:`📣 Broadcast done. Sent ${r.sent}/${r.total}, failed ${r.failed}.`}; } if(item.kind==='sendto'){ const r=await beraActions.sendTo(ctx.sock,item.payload.target,item.payload.text); return {handled:true,text:r.ok?`✅ Sent to ${r.to}.`:`❌ ${r.error||'Send failed.'}`}; } return {handled:true,text:'Unknown pending item.'}; }
      case 'promos': { const d=ownerOnly(); if(d) return d; const l=scheduler.listPromos().filter(p=>p.status==='scheduled'); return {handled:true,text:l.length?card('𝐏𝐑𝐎𝐌𝐎𝐒',l.map(p=>`${p.id} · ${new Date(p.dueAt).toLocaleString('en-GB',{timeZone:'Africa/Nairobi'})} · ${p.caption.slice(0,60)}`),'📣'):'No scheduled promos.'}; }
      case 'cancelpromo': { const d=ownerOnly(); if(d) return d; return {handled:true,text:scheduler.cancelPromo(arg.trim())?'✅ Promo cancelled.':'❌ Promo not found.'}; }
      case 'broadcast': { const d=ownerOnly(); if(d) return d; if(!arg) return {handled:true,text:'Usage: broadcast <text>  (drafts a preview; confirm to send)'}; const token=scheduler.createPending('broadcast',{caption:arg,groups:'all'},ctx.senderJid); return {handled:true,text:card('𝐁𝐑𝐎𝐀𝐃𝐂𝐀𝐒𝐓 𝐏𝐑𝐄𝐕𝐈𝐄𝐖',[arg,`Confirm within 2 mins: confirm ${token}`],'📣')}; }
      case 'bossblast': case 'announceall': case 'gstatusall': { const d=ownerOnly(); if(d) return d; if(!arg) return {handled:true,text:`Usage: ${cmd} <exact caption>`}; const r=await scheduler.broadcast(ctx.sock,{caption:arg,groups:'all'}); return {handled:true,text:`📣 Sent ${r.sent}/${r.total} groups, failed ${r.failed}.`}; }
      case 'remind': { const d=scheduler.parseDelay(arg); const txt=arg.replace(/\bin\s+\d+\s*(min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/i,'').trim(); if(!txt||!d) return {handled:true,text:'Usage: remind <text> in 10 mins'}; const r=scheduler.createReminder({text:txt,delayMs:d.delayMs,chatId:ctx.chatId,ownerJid:ctx.senderJid}); return {handled:true,text:`⏰ Reminder set (${r.id}) in ${d.label}.`}; }
      case 'cron': { const m=arg.match(/^daily\s+(\d{1,2}):(\d{2})\s+([\s\S]+)$/i); if(!m) return {handled:true,text:'Usage: cron daily 08:00 <text>'}; const due=new Date(); due.setHours(Number(m[1]),Number(m[2]),0,0); if(due<new Date()) due.setDate(due.getDate()+1); const r=scheduler.createReminder({text:m[3],dueAt:due.getTime(),chatId:ctx.chatId,ownerJid:ctx.senderJid,repeat:'daily'}); return {handled:true,text:`⏰ Daily cron set (${r.id}) ${m[1]}:${m[2]}.`}; }
      case 'reminders': { const l=scheduler.listReminders(ctx.senderJid).filter(r=>r.status==='scheduled'); return {handled:true,text:l.length?card('𝐑𝐄𝐌𝐈𝐍𝐃𝐄𝐑𝐒',l.map(r=>`${r.id} · ${new Date(r.dueAt).toLocaleString('en-GB',{timeZone:'Africa/Nairobi'})} · ${r.text.slice(0,60)}`),'⏰'):'No reminders.'}; }
      case 'cancelreminder': return { handled:true, text:scheduler.cancelReminder(arg.trim())?'✅ Reminder cancelled.':'❌ Reminder not found.' };
      // BeraHost / Agent OS / screenshot
      case 'berahost': { const d=ownerOnly(); if(d) return d; const r=await berahost.listDeployments(); return {handled:true,text:r.ok?card('𝐁𝐄𝐑𝐀𝐇𝐎𝐒𝐓',[JSON.stringify(r.data).slice(0,900)],'🚀'):`❌ ${r.error||('BeraHost HTTP '+r.status)}`}; }
      case 'deploy': { const d=ownerOnly(); if(d) return d; const url=(arg.match(/https?:\/\/\S+/)||[])[0]; if(!url) return {handled:true,text:'Usage: deploy <public github repo url>'}; const r=await berahost.deployRepo({repoUrl:url}); return {handled:true,text:r.ok?`🚀 Deploy accepted by BeraHost (status ${r.status}). Not live until BeraHost reports RUNNING.`:`❌ ${r.error||('BeraHost HTTP '+r.status)}`}; }
      case 'projects': case 'project': case 'agentos': return { handled:true, text:'🛠️ Agent OS: ask *bera build <project>* — agent plans, builds, remembers the project, and deploys only when you say deploy it.' };
      case 'screenshot': case 'analyze': { if(!arg) return {handled:true,text:`Usage: ${cmd} <url>`}; const shot=await berahost.fetchScreenshot(arg.split(/\s+/)[0]); if(!shot.ok) return {handled:true,text:`❌ ${shot.error}`}; await ctx.sock.sendMessage(ctx.chatId,{image:shot.buffer,caption:`📸 ${arg.split(/\s+/)[0]}`}); if(cmd==='analyze'){ const v=await berahost.analyzeImage(shot.buffer); return {handled:true,text:v.ok?`🔎 ${v.text.slice(0,1500)}`:`📸 Screenshot sent. ${v.error}`}; } return {handled:true,text:null}; }
      case 'setbhkey': case 'setghtoken': return { handled:true, text:'🔐 Never paste keys in chat. Set BERAHOST_API_KEY / GITHUB_TOKEN in server .env.' };
      case 'backup': { const d=ownerOnly(); if(d) return d; const b=await beraActions.makeBackup(); await ctx.sock.sendMessage(ctx.chatId,{document:b.buffer,mimetype:'application/zip',fileName:b.fileName,caption:`💾 Bera backup · ${b.files} data files · sessions/secrets excluded`}); return {handled:true,text:null}; }
      case 'settings': { const st=beraActions.getSettings(); return {handled:true,text:card('𝐒𝐄𝐓𝐓𝐈𝐍𝐆𝐒',Object.entries(st).map(([k,v])=>`${k}: ${v?'ON':'OFF'}`),'⚙️')}; }
      case 'mode': case 'public': case 'private': return { handled:true, text:'⚙️ Use *owner menu* / *owner status* for mode. Toggles: autoread, autotyping, autobio, anticall, antiviewonce.' };
      case 'restart': case 'shutdown': case 'update': { const d=ownerOnly(); if(d) return d; return {handled:true,text:`Use *owner ${cmd}* controls so the supervisor handles it safely.`}; }
      default: return { handled:false };
    }
  } catch (e) { return { handled:true, text:`❌ ${e.message}` }; }
}
module.exports = { route, isCommand, menuCommands };
