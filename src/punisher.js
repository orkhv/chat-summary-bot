import {reserveRareEvent} from './rare.js';
import {PUNISHER_PROMPT} from '../prompts/punisher.js';

const DAY = 86400;
const WINDOW = 90 * 60;
const MAX_CANDIDATES = 30;
export const PUNISHER_TTL = 300;
const empty = () => ({empty:true});

// The first sampled message starts a 24–72 hour wait before considering a joke. There is no
// callable command or extra cron; ordinary chat activity drives rare checks.
export async function schedulePunisher(env, group, end, messageId) {
  const scope = `${group}:punisher_next`;
  const next = end + DAY + Math.floor(Math.random() * (2 * DAY + 1));
  const initial = await env.DB.prepare('INSERT OR IGNORE INTO throttles(scope,at) VALUES(?,?)').bind(scope,next).run();
  if(initial.meta?.changes) return false;
  const claim = await env.DB.prepare('UPDATE throttles SET at=? WHERE scope=? AND at<=?').bind(next,scope,end).run();
  if(!claim.meta?.changes) return false;
  if(!await reserveRareEvent(env,group,end))return true;
  // Fail closed after a queue error: never create a second surprise if delivery was uncertain.
  try {
    await env.JOBS.send({kind:'punisher',id:`punisher:${group}:${end}`,group,target:group,end,messageId});
  } catch { console.warn('Rare character unavailable'); }
  return true;
}

const candidatesFormat = {type:'json_schema',name:'punisher_reply',strict:true,schema:{
  type:'object',additionalProperties:false,required:['message_id','reply'],
  properties:{message_id:{type:'integer'},reply:{type:'string'}}
}};

export async function punisherReply(env,job,summarize) {
  const {results} = await env.DB.prepare(`
    SELECT message_id,body,reply_to FROM messages
    WHERE chat_id=? AND message_id<=? AND sent_at BETWEEN ? AND ?
    ORDER BY sent_at DESC,message_id DESC LIMIT ?
  `).bind(job.group,job.messageId,job.end-WINDOW,job.end,MAX_CANDIDATES).all();
  // No participant names or IDs are sent: only recent message IDs and text.
  // Ignore obvious commands, mentions, links, credentials and oversized text.
  const candidates = results.reverse().filter(row=>{
    const text=row.body.trim();
    return text.length>=6&&text.length<=400&&!/^\//.test(text)&&
      !/@|https?:|www\.|\b(?:sk-|token|password)|парол|секрет|код доступа/iu.test(text);
  }).map(row=>({id:row.message_id,text:row.body,reply_to:row.reply_to}));
  if(candidates.length<5)return empty();
  let result;
  try {
    result=JSON.parse(await summarize(env,JSON.stringify(candidates),PUNISHER_PROMPT,candidatesFormat,512,true));
  } catch { return empty(); } // No retries or visible errors for an optional joke.
  if(!Number.isSafeInteger(result?.message_id)||!candidates.some(m=>m.id===result.message_id)||typeof result.reply!=='string')return empty();
  const reply=result.reply.trim();
  if(!reply||Array.from(reply).length>300||/@|https?:|www\.|^\//iu.test(reply))return empty();
  return {messageId:result.message_id,text:`Анальный каратель\n\n${reply}`};
}
