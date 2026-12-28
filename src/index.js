import {recordRecipientActivity, maybeSummon} from './summon.js';
import {futureCandidate, scheduleFuture, futureReply, FUTURE_TTL} from './future.js';
import {schedulePunisher, punisherReply, PUNISHER_TTL} from './punisher.js';
import {addressed, hostReply, reaction, uploadPhoto} from './host.js';
import {PERSONALITY} from '../prompts/host.js';
import {WEEKLY, weeklyJob, weeklySummary} from './weekly.js';
import {excludeDigests, forwardedOwnBot} from './summary-input.js';
import {DAILY_PROMPT} from '../prompts/daily.js';
import {REPLIES, pickReply} from '../prompts/replies.js';
const DAY = 86400;
// Allow the 90-second model request to finish before retrying an abandoned host job.
const HOST_LEASE = 105;
const SUMMARY_COOLDOWN = 10 * 60;
const RETAIN = 7 * DAY;
const MAX_ROWS = 2000;
const MAX_INPUT_CHARS = 100000;
const now = () => Math.floor(Date.now() / 1000);
const val = (x) => String(x ?? '');
const groupId = env => /^-\d+$/.test(val(env.GROUP_CHAT_ID)) ? val(env.GROUP_CHAT_ID) : '';
const recipientId = env => /^\d+$/.test(val(env.RECIPIENT_ID)) ? val(env.RECIPIENT_ID) : '';
const username = env => val(env.BOT_USERNAME).replace(/^@/, '').toLowerCase();
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
async function setting(env, key) { return (await q(env, 'SELECT value FROM settings WHERE key=?', key).first())?.value; }
async function setSetting(env, key, value) { await q(env, 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value).run(); }
const changes = result => Number(result.meta?.changes || 0);
const key = (env, name) => `${groupId(env)}:${name}`;
// The sign stores the mode, the magnitude orders concurrent switches by Telegram message ID.
const hostEnabled = async env => Number(await setting(env,key(env,'host'))) > 0;
async function switchHost(env,m,enabled) {
  if(!freshMessage(m))return;
  const chat=groupId(env);
  if(!await admin(env,m)){await send(env,chat,REPLIES.adminOnly);return;}
  const result=await q(env,`
    INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE abs(settings.value)<abs(excluded.value)
  `,key(env,'host'),String(enabled?m.message_id:-m.message_id)).run();
  if(changes(result))await send(env,chat,enabled?REPLIES.hostOn:REPLIES.hostOff);
}
async function reserve(env,scope,time,seconds) {
  const result=await q(env,'INSERT INTO throttles(scope,at) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE throttles.at <= excluded.at-?',scope,time,seconds).run();
  return changes(result)>0;
}
async function tg(env, method, params) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(params), signal:AbortSignal.timeout(15000)});
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(`Telegram ${method}: HTTP ${res.status}`);
  return data.result;
}
function splitText(text, max=3800) {
  const out=[]; let part='';
  for (const paragraph of text.split('\n')) {
    for (const line of [...paragraph.matchAll(/.{1,1900}/gu)].map(x=>x[0]).concat(paragraph===''?['']:[])) {
      if (part.length + line.length + 1 > max) { out.push(part); part=''; }
      part += (part ? '\n' : '')+line;
    }
  }
  if(part) out.push(part); return out;
}
async function send(env, chat, text) {
  for (const part of splitText(text)) await tg(env,'sendMessage',{chat_id:chat,text:part,link_preview_options:{is_disabled:true}});
}
function command(text, env) {
  const m = text.match(/^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s|$)/i);
  if (!m || (m[2] && m[2].toLowerCase() !== username(env))) return '';
  return m[1].toLowerCase();
}
function mentioned(text, env) {
  const u = username(env); if (!u) return false;
  return (text.match(/@[A-Za-z0-9_]+/g)||[]).some(t=>t.slice(1).toLowerCase()===u);
}
function safeAuthor(m) {
  return (m.from ? [m.from.first_name,m.from.last_name].filter(Boolean).join(' ') : m.sender_chat?.title || 'Участник').slice(0,100) || 'Участник';
}
async function store(env,m) {
  const body=(m.text || m.caption || '').trim().slice(0,4096);
  if (forwardedOwnBot(m,username(env)) || !body || !Number.isInteger(m.message_id) || !Number.isInteger(m.date) || m.date < now()-RETAIN) return;
  await q(env, 'INSERT INTO messages(chat_id,message_id,sent_at,author,body,reply_to) VALUES(?,?,?,?,?,?) ON CONFLICT(chat_id,message_id) DO UPDATE SET body=excluded.body,author=excluded.author,reply_to=excluded.reply_to', groupId(env),m.message_id,m.date,safeAuthor(m),body,m.reply_to_message?.message_id??null).run();
}
async function enqueue(env,job,scope,cooldown) {
  const end=now();
  if(!await reserve(env,scope,end,cooldown)){
    if(job.kind==='manual')await send(env,job.target,pickReply(REPLIES.cooldown));
    return;
  }
  try {
    await env.JOBS.send({...job,end,group:groupId(env)});
  } catch (err) {
    // Release only this request's reservation, never a later request's.
    await q(env,'DELETE FROM throttles WHERE scope=? AND at=?',scope,end).run();
    throw err;
  }
}
async function admin(env,m,right) {
  try { const r=await tg(env,'getChatMember',{chat_id:groupId(env),user_id:m.from?.id}); return r.status==='creator'||(r.status==='administrator'&&(!right||r[right]===true)); } catch { return false; }
}
async function recipientMember(env) {
  try { const r=await tg(env,'getChatMember',{chat_id:groupId(env),user_id:recipientId(env)}); return ['creator','administrator','member'].includes(r.status) || (r.status==='restricted' && r.is_member===true); } catch { return false; }
}
function queueRequest(env,update,chat) {
  return enqueue(env,{id:`request:${update.update_id}`,target:chat,kind:'manual'},`summary:${chat}`,SUMMARY_COOLDOWN);
}
function freshMessage(m){
  return !m.sender_chat && !m.forward_origin && Number.isSafeInteger(m.message_id) && m.message_id>0 &&
    Number.isInteger(m.date) && m.date>=now()-120 && m.date<=now();
}
async function decorate(env,m,cmd,text) {
  const chat=groupId(env), tag=cmd==='host_tag';
  if(!freshMessage(m) || !await hostEnabled(env))return;
  if(!await admin(env,m,tag?'can_manage_tags':'can_change_info')){
    await send(env,chat,REPLIES.adminOnly);return;
  }
  const value=text.replace(/^\S+\s*/,'').trim();
  const reply=m.reply_to_message;
  const photo=m.photo?.at(-1);
  if(tag && (!reply?.from || reply.from.is_bot || reply.sender_chat || val(reply.chat?.id)!==chat ||
      !/^[\p{L}\p{N} -]{0,16}$/u.test(value))){
    await send(env,chat,'Ответь участнику командой /host_tag и званием до 16 букв. Без звания — снять.');return;
  }
  if(cmd==='host_title' && (!value || Array.from(value).length>128 || /[\r\n]/.test(value))){
    await send(env,chat,'После /host_title напиши название до 128 символов.');return;
  }
  if(cmd==='host_photo' && (!photo || value)){
    await send(env,chat,'Пришли фото с подписью /host_photo.');return;
  }
  // Do not replay a potentially successful edit on webhook redelivery.
  if(!await reserve(env,key(env,'decorate:'+m.message_id),now(),DAY))return;
  try {
    if(tag)await tg(env,'setChatMemberTag',{chat_id:chat,user_id:reply.from.id,tag:value});
    else if(cmd==='host_title')await tg(env,'setChatTitle',{chat_id:chat,title:value});
    else await uploadPhoto(env,await tg(env,'getFile',{file_id:photo.file_id}));
  } catch {
    await send(env,chat,'Не удалось подтвердить изменение. Проверь права бота и настройки группы.');
  }
}
async function onHostMessage(env,m,direct,emoji) {
  await store(env,m);
  if(!freshMessage(m))return;
  if(direct){
    const group=groupId(env);
    await enqueue(env,{kind:'host',id:`host:${group}:${m.message_id}`,target:group,messageId:m.message_id},key(env,'host_reply'),300);
  } else if(emoji && await reserve(env,key(env,'reaction'),now(),6*3600)){
    try {
      await tg(env,'setMessageReaction',{chat_id:groupId(env),message_id:m.message_id,reaction:[{type:'emoji',emoji}]});
    } catch { console.warn('Host reaction unavailable'); }
  }
}
async function onUpdate(env,update) {
  const m=update.message || update.edited_message;
  if (!m?.chat || !m.from || m.from.is_bot) return;
  const chat=val(m.chat.id), text=val(m.text).trim(), cmd=command(text,env), edited=!!update.edited_message;
  if (m.chat.type==='private') {
    if(chat!==recipientId(env) || val(m.from.id)!==recipientId(env) || edited) return;
    if(!groupId(env)) { if(cmd==='start'||cmd==='summary') await send(env,chat,REPLIES.notConnected); return; }
    if((cmd==='start'||cmd==='summary')&&!await recipientMember(env)){await send(env,chat,REPLIES.notMember);return;}
    if(cmd==='start') {await setSetting(env,key(env,'dm_daily'),'1'); await send(env,chat,REPLIES.start);}
    else if(cmd==='stop') {await setSetting(env,key(env,'dm_daily'),'0'); await send(env,chat,REPLIES.stop);}
    else if(cmd==='summary') await queueRequest(env,update,chat);
    return;
  }
  if(!['group','supergroup'].includes(m.chat.type))return;
  if(!groupId(env)) { if(!edited && cmd==='id') await send(env,chat,`ID этого чата: ${chat}. Передай его администратору бота.`); return; }
  if(chat!==groupId(env))return;
  const recipient=recipientId(env);
  if(!edited && !m.sender_chat && recipient && val(m.from.id)===recipient && Number.isInteger(m.date) &&
      m.date<=now() && m.date>=now()-RETAIN){
    await recordRecipientActivity(env,chat,recipient,m.date);
  }
  if(!edited && cmd==='id') {await send(env,chat,`ID этого чата: ${chat}`);return;}
  if(!edited && (cmd==='daily_on'||cmd==='daily_off')) {
    if(!await admin(env,m)){await send(env,chat,REPLIES.adminOnly);return;}
    await setSetting(env,key(env,'group_daily'),cmd==='daily_on'?'1':'0');
    await send(env,chat,cmd==='daily_on'?REPLIES.groupOn:REPLIES.groupOff);return;
  }
  if(!edited && (cmd==='host_on'||cmd==='host_off')){
    await switchHost(env,m,cmd==='host_on');return;
  }
  if(!edited && (cmd==='host_tag'||cmd==='host_title'||cmd==='host_photo')){
    await decorate(env,m,cmd,text);return;
  }
  if(command(val(m.caption).trim(),env)==='host_photo'){
    if(!edited)await decorate(env,m,'host_photo',m.caption.trim());
    return;
  }
  if(!edited && cmd==='summary')return queueRequest(env,update,chat);
  if(!edited && cmd==='future'){
    if(!freshMessage(m))return;
    const reply=m.reply_to_message;
    if(!reply?.from||reply.from.is_bot||reply.sender_chat||reply.forward_origin||val(reply.chat?.id)!==chat||
        !Number.isSafeInteger(reply.message_id)||reply.message_id<=0||!futureCandidate(reply.text||reply.caption,true)){
      await send(env,chat,'Ответь /future на реплику, которую пора проверить временем.');return;
    }
    if(!await scheduleFuture(env,chat,now(),reply.message_id,true))
      await send(env,chat,'Машина времени пока не заводится. Дай ей остыть.');
    return;
  }
  if(!edited && text){
    const direct=addressed(m,username(env)), emoji=reaction(text), literal=mentioned(text,env);
    if(direct || emoji || literal){
      if(await hostEnabled(env)){
        if(direct || emoji)return onHostMessage(env,m,direct,emoji);
      } else if(literal){
        // Only the legacy digest accepts a username without a Telegram mention entity.
        return queueRequest(env,update,chat);
      }
    }
  }
  if(!text.startsWith('/'))await store(env,m);
  // Rare events only react to fresh ordinary text; their shared interval
  // prevents multiple unsolicited replies to the same conversation.
  if(!edited && text && !text.startsWith('/') && freshMessage(m) && !addressed(m,username(env)) &&
      !mentioned(text,env) && !reaction(text)){
    if(Math.random()<1/16){
      if(await schedulePunisher(env,chat,now(),m.message_id))return;
      try { await maybeSummon(env,chat,recipient,now(),tg,summarize); }
      catch { console.warn('Weekday summon unavailable'); }
    }
    if(futureCandidate(text)&&Math.random()<0.25){
      try{await scheduleFuture(env,chat,now(),m.message_id);}
      catch{console.warn('Future character unavailable');}
    }
  }
}
async function summarize(env, input, instructions=DAILY_PROMPT, format, maxTokens=1600, moderateOutput=false) {
  const r=await fetch('https://api.openai.com/v1/responses',{method:'POST',headers:{authorization:`Bearer ${env.OPENAI_API_KEY}`,'content-type':'application/json'},body:JSON.stringify({model:env.OPENAI_MODEL||'gpt-6-luna',instructions,input,text:format?{format}:undefined,moderation:moderateOutput?{model:'omni-moderation-latest'}:undefined,store:false,max_output_tokens:maxTokens}),signal:AbortSignal.timeout(90000)});
  if(!r.ok)throw new Error(`OpenAI HTTP ${r.status}`);
  const j=await r.json();
  if(moderateOutput && (j.moderation?.output?.type!=='moderation_result'||j.moderation.output.flagged!==false))throw new Error('Output not cleared');
  const text=(j.output||[]).flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('\n').trim();
  if(!text)throw new Error('Empty model response');return text;
}
async function createSummary(env,job) {
  const result=await q(env,`SELECT message_id,sent_at,author,body,reply_to FROM messages WHERE chat_id=? AND sent_at > ? AND sent_at <= ? AND ${excludeDigests} ORDER BY sent_at DESC,message_id DESC LIMIT ?`,job.group,job.end-DAY,job.end,MAX_ROWS).all();
  const rows=result.results||[];
  if(!rows.length)return {text:pickReply(REPLIES.noMessages),empty:true};
  // Fit the most recent text in a bounded context; keep implementation details out of Telegram.
  let input=[], chars=0;
  for(const row of rows.slice(0,MAX_ROWS)) {
    const line=JSON.stringify({id:row.message_id,time:new Date((row.sent_at+10800)*1000).toISOString().slice(0,16).replace('T',' '),author:row.author,reply_to:row.reply_to,text:row.body});
    if(chars+line.length+1>MAX_INPUT_CHARS)break;
    input.push(line);chars+=line.length+1;
  }
  const instructions=await hostEnabled(env)?DAILY_PROMPT+'\n'+PERSONALITY:DAILY_PROMPT;
  const text=await summarize(env,`Сообщения за последние 24 часа, дата и время МСК. Только новые события этого окна.\n${input.reverse().join('\n')}`,instructions);
  return {text:`Саммари за 24 часа\n\n${text.slice(0,6500)}`,empty:false};
}
async function targets(env,job) {
  if(job.group!==groupId(env)||!groupId(env))return [];
  if(job.kind==='host'){
    return job.target===job.group && Number.isSafeInteger(job.messageId) && job.messageId>0 &&
      job.id===`host:${job.group}:${job.messageId}` && job.end>=now()-300 && await hostEnabled(env) ? [job.group] : [];
  }
  if(job.kind==='punisher'){
    return job.target===job.group && Number.isSafeInteger(job.messageId) && job.messageId>0 &&
      job.id===`punisher:${job.group}:${job.end}` && job.end>=now()-PUNISHER_TTL ? [job.group] : [];
  }
  if(job.kind==='future'){
    return job.target===job.group && Number.isSafeInteger(job.messageId) && job.messageId>0 &&
      typeof job.manual==='boolean' && job.id===`future:${job.group}:${job.messageId}:${job.end}` && job.end>=now()-FUTURE_TTL ? [job.group] : [];
  }
  if(job.kind==='weekly'){
    const expected=weeklyJob(groupId(env),job.end);
    return expected && job.id===expected.id && job.target===expected.target ? [expected.target] : [];
  }
  if(job.kind==='manual')return job.target===groupId(env)||(job.target===recipientId(env)&&await recipientMember(env))?[job.target]:[];
  if(job.kind!=='daily')return [];
  const out=[];
  if(await setting(env,key(env,'dm_daily'))==='1' && recipientId(env) && await recipientMember(env))out.push(recipientId(env));
  if(await setting(env,key(env,'group_daily'))==='1')out.push(groupId(env));
  return out;
}
async function runJob(env,job){
  if(!job || typeof job.id!=='string' || !Number.isInteger(job.end) || job.end<now()-DAY || job.end>now()+60)return;
  const dests=await targets(env,job);if(!dests.length)return;
  const started=now();
  const claimed=await q(env,`
    INSERT INTO jobs(id,status,updated_at) VALUES(?,'processing',?)
    ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at
    WHERE ?='host' AND jobs.status='processing' AND jobs.updated_at<=excluded.updated_at-?
  `,job.id,started,job.kind,HOST_LEASE).run();
  if(!changes(claimed)){
    // Optional rare jokes have no promised delivery: skip abandoned claims rather
    // than replay paid generation or send a potentially duplicate unsolicited reply.
    if(job.kind!=='host')return;
    const active=await q(env,"SELECT updated_at FROM jobs WHERE id=? AND status='processing'",job.id).first();
    if(active)return {delaySeconds:Math.max(1,active.updated_at+HOST_LEASE-now())};
    return;
  }
  // The claim timestamp fences late workers after another attempt takes over.
  let summary;
  try {
    summary=job.kind==='host' ? await hostReply(env,job,summarize)
      : job.kind==='punisher' ? await punisherReply(env,job,summarize)
      : job.kind==='future' ? await futureReply(env,job,summarize)
      : job.kind==='weekly' ? await weeklySummary(env,job,summarize,await hostEnabled(env))
      : await createSummary(env,job);
  } catch(err) {
    await q(env,"DELETE FROM jobs WHERE id=? AND status='processing' AND updated_at=?",job.id,started).run();
    throw err;
  }
  // Never reclaim a delivery whose outcome is uncertain.
  const delivery=await q(env,`
    UPDATE jobs SET status='delivering',updated_at=?
    WHERE id=? AND status='processing' AND updated_at=?
  `,now(),job.id,started).run();
  if(!changes(delivery))return;
  const current=await targets(env,job);let failed=false;
  for(const dest of dests.filter(d=>current.includes(d))){
    if(summary.empty && job.kind!=='manual')continue;
    try{
      if(job.kind==='host'||job.kind==='punisher'||job.kind==='future')await tg(env,'sendMessage',{chat_id:dest,text:summary.text,reply_parameters:{message_id:job.kind==='punisher'?summary.messageId:job.messageId,allow_sending_without_reply:false},link_preview_options:{is_disabled:true}});
      else if(job.kind==='weekly')await tg(env,'sendMessage',{chat_id:dest,text:summary.text,entities:summary.entities,link_preview_options:{is_disabled:true}});
      else await send(env,dest,summary.text);
    }catch{failed=true;console.warn('Summary delivery failed');}
  }
  await q(env,'UPDATE jobs SET status=?,updated_at=? WHERE id=?',failed?'delivery_failed':'complete',now(),job.id).run();
}
async function scheduled(env,scheduledTime,cron='0 17 * * *'){
  if(cron===WEEKLY){
    const job=weeklyJob(groupId(env),Math.floor(scheduledTime/60000)*60);
    if(job)await env.JOBS.send(job);
    return;
  }
  if(cron!=='0 17 * * *')return;
  const end=Math.floor(scheduledTime/1000);const cutoff=now()-RETAIN;
  await env.DB.batch([q(env,'DELETE FROM messages WHERE sent_at <?',cutoff),q(env,'DELETE FROM jobs WHERE updated_at <?',cutoff),q(env,'DELETE FROM throttles WHERE at <?',cutoff)]);
  if(!groupId(env))return;
  if(await setting(env,key(env,'dm_daily'))!=='1'&&await setting(env,key(env,'group_daily'))!=='1')return;
  await env.JOBS.send({id:`daily:${end}:${groupId(env)}`,kind:'daily',group:groupId(env),end});
}
export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(request.method!=='POST'||url.pathname!=='/telegram')return new Response('Not found',{status:404});
    if(!env.WEBHOOK_SECRET||request.headers.get('x-telegram-bot-api-secret-token')!==env.WEBHOOK_SECRET)return new Response('Unauthorized',{status:401});
    if(!env.TELEGRAM_BOT_TOKEN||!env.OPENAI_API_KEY)return new Response('Not configured',{status:503});
    try{await onUpdate(env,await request.json());return new Response('OK');}catch{console.warn('Webhook processing failed');return new Response('Retry',{status:500});}
  },
  async scheduled(event,env,ctx){ctx.waitUntil(scheduled(env,event.scheduledTime,event.cron));},
  async queue(batch,env){
    for(const message of batch.messages){
      try {
        const retry=await runJob(env,message.body);
        if(retry)message.retry(retry);
        else message.ack();
      } catch {
        console.warn('Summary generation failed');
        if(message.attempts<3){message.retry({delaySeconds:15});continue;}
        const j=message.body;
        if(j?.kind==='manual'&&[groupId(env),recipientId(env)].includes(j.target)){
          try{await send(env,j.target,REPLIES.failed);}catch{}
        }
        message.ack();
      }
    }
  }
};
export {command,mentioned,splitText,onUpdate,runJob,scheduled};
