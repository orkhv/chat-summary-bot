import {reserveRareEvent} from './rare.js';
import {SUMMON_PROMPT} from '../prompts/summon.js';

const DAY=86400;
const SILENCE=12*3600;
const WEEK=7*DAY;
const seenKey=(group,recipient)=>`${group}:summon_seen:${recipient}`;
const read=async(env,key)=>Number((await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first())?.value)||0;

// Track only the configured recipient's last message time, never usernames or full profiles.
export async function recordRecipientActivity(env,group,recipient,date){
  await env.DB.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE CAST(settings.value AS INTEGER)<CAST(excluded.value AS INTEGER)`)
    .bind(seenKey(group,recipient),String(date)).run();
}

function summonDay(time){
  const local=new Date((time+10800)*1000);
  const minutes=local.getUTCHours()*60+local.getUTCMinutes();
  if(local.getUTCDay()===0||local.getUTCDay()===6||minutes<960||minutes>=1320||
    (minutes>=1170&&minutes<1230))return '';
  return local.toISOString().slice(0,10);
}

export async function maybeSummon(env,group,recipient,current,tg,summarize){
  if(!group||!recipient||!/^[0-9]+$/.test(recipient)||!Number.isSafeInteger(current))return;
  const date=summonDay(current);
  if(!date)return;
  const sinceKey=`${group}:summon_observed:${recipient}`;
  await env.DB.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').bind(sinceKey,String(current)).run();
  // Wait until we have observed the chat for at least 12 hours.
  const since=await read(env,sinceKey);
  if(!since||since>current-SILENCE||(await read(env,seenKey(group,recipient)))>current-SILENCE)return;
  const scope=`${group}:summon_sent`;
  const lastSummon=await env.DB.prepare('SELECT at FROM throttles WHERE scope=?').bind(scope).first();
  if(lastSummon && lastSummon.at>current-WEEK)return;
  // Only ping if there is actually a conversation that evening.
  const active=await env.DB.prepare(`SELECT count(*) n FROM
    (SELECT 1 FROM messages WHERE chat_id=? AND sent_at>? AND sent_at<=? LIMIT 4)`)
    .bind(group,current-SILENCE,current).first();
  if(active.n<4)return;
  const recentRare=await env.DB.prepare('SELECT at FROM throttles WHERE scope=?').bind(`${group}:rare_event`).first();
  if(recentRare&&recentRare.at>current-1800)return;
  // One random decision per weekday, even if a member lookup fails. A missed joke is harmless.
  const rolled=await env.DB.prepare('INSERT OR IGNORE INTO throttles(scope,at) VALUES(?,?)')
    .bind(`${group}:summon_roll:${date}`,current).run();
  if(!rolled.meta?.changes||Math.random()>=0.2)return;
  const member=await tg(env,'getChatMember',{chat_id:group,user_id:recipient});
  if(String(member.user?.id)!==recipient||(!['creator','administrator','member'].includes(member.status)&&
    !(member.status==='restricted'&&member.is_member===true)))return;
  if((await read(env,seenKey(group,recipient)))>current-SILENCE)return;
  // Atomically confirm silence while reserving the week. Keep the reservation
  // even on uncertain delivery or failed generation to avoid repeated pings.
  const claimed=await env.DB.prepare(`INSERT INTO throttles(scope,at)
    SELECT ?,? WHERE COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key=?),0)<=?
    ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE throttles.at<=excluded.at-?`)
    .bind(scope,current,seenKey(group,recipient),current-SILENCE,WEEK).run();
  if(!claimed.meta?.changes)return;
  if(!await reserveRareEvent(env,group,current))return;
  const name=Array.from(String(member.user.first_name||'').replace(/[\r\n]/g,' ').trim()).slice(0,40).join('')||'Брат';
  const historyKey=`${group}:summon_history`;
  let previous=[];
  try {
    const parsed=JSON.parse((await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(historyKey).first())?.value||'[]');
    if(Array.isArray(parsed))previous=parsed.filter(s=>typeof s==='string'&&s.length<=300).slice(-5);
  } catch { /* Invalid history isn't a reason to interrupt the chat. */ }
  let template;
  try {
    template=(await summarize(env,JSON.stringify({previous}),SUMMON_PROMPT,undefined,256,true)).trim();
  } catch { return; }
  if(!template||Array.from(template).length>300||template.split('{name}').length!==2||
    /@|https?:|www\.|^\//iu.test(template)||previous.includes(template))return;
  await env.DB.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .bind(historyKey,JSON.stringify([...previous,template].slice(-5))).run();
  // Recheck immediately before the external send. Telegram delivery cannot be
  // in the same transaction as D1; prefer skipping a stale surprise.
  if(summonDay(Math.floor(Date.now()/1000))!==date || (await read(env,seenKey(group,recipient)))>current-SILENCE)return;
  const offset=template.indexOf('{name}');
  // A real mention without publishing any recipient ID in the source code.
  // Telegram offsets are UTF-16, so JS string lengths match the entity fields.
  await tg(env,'sendMessage',{chat_id:group,text:template.replace('{name}',()=>name),
    entities:[{type:'text_link',offset,length:name.length,url:`tg://user?id=${recipient}`}],
    link_preview_options:{is_disabled:true}});
}
