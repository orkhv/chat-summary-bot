import {REPLIES, pickReply} from '../prompts/replies.js';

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

export async function maybeSummon(env,group,recipient,end,current,tg){
  if(!group||!recipient||!/^[0-9]+$/.test(recipient)||!Number.isSafeInteger(end)||
    end>current+60||end<current-900)return;
  const local=new Date((end+10800)*1000);
  if(local.getUTCDay()===0||local.getUTCDay()===6||local.getUTCHours()!==20||local.getUTCMinutes()!==0)return;
  const sinceKey=`${group}:summon_observed:${recipient}`;
  await env.DB.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').bind(sinceKey,String(end)).run();
  // Wait until we have observed the chat for at least 12 hours.
  const since=await read(env,sinceKey);
  if(!since||since>end-SILENCE||(await read(env,seenKey(group,recipient)))>end-SILENCE)return;
  const scope=`${group}:summon_sent`;
  const previous=await env.DB.prepare('SELECT at FROM throttles WHERE scope=?').bind(scope).first();
  if(previous && previous.at>current-WEEK)return;
  // Only ping if there is actually a conversation that evening.
  const active=await env.DB.prepare(`SELECT count(*) n FROM
    (SELECT 1 FROM messages WHERE chat_id=? AND sent_at>? AND sent_at<=? LIMIT 4)`)
    .bind(group,end-SILENCE,end).first();
  if(active.n<4)return;
  // One random decision per scheduled slot, even if the cron event is replayed.
  const rolled=await env.DB.prepare('INSERT OR IGNORE INTO throttles(scope,at) VALUES(?,?)')
    .bind(`${group}:summon_roll:${end}`,end).run();
  if(!rolled.meta?.changes||Math.random()>=0.2)return;
  const member=await tg(env,'getChatMember',{chat_id:group,user_id:recipient});
  if(String(member.user?.id)!==recipient||(!['creator','administrator','member'].includes(member.status)&&
    !(member.status==='restricted'&&member.is_member===true)))return;
  if((await read(env,seenKey(group,recipient)))>end-SILENCE)return;
  const claimed=await env.DB.prepare(`INSERT INTO throttles(scope,at) VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE throttles.at<=excluded.at-?`)
    .bind(scope,current,WEEK).run();
  if(!claimed.meta?.changes)return;
  const name=Array.from(String(member.user.first_name||'').replace(/[\r\n]/g,' ').trim()).slice(0,40).join('')||'Брат';
  const template=pickReply(REPLIES.summon);
  const offset=template.indexOf('{name}');
  // A real mention without publishing any recipient ID in the source code.
  // Telegram offsets are UTF-16, so JS string lengths match the entity fields.
  await tg(env,'sendMessage',{chat_id:group,text:template.replace('{name}',()=>name),
    entities:[{type:'text_link',offset,length:name.length,url:`tg://user?id=${recipient}`}],
    link_preview_options:{is_disabled:true}});
}
