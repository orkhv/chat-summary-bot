import {reserveRareEvent} from './rare.js';
import {FUTURE_PROMPT} from '../prompts/future.js';

const DAY=86400;
const COOLDOWN=2*DAY;
export const FUTURE_TTL=300;
const empty=()=>({empty:true});
const plan=/(?:^|[^\p{L}\p{N}_])(?:давай(?:те)?|надо срочно|надо бы|нужно будет|планиру(?:ю|ем)|собира(?:юсь|емся)|с понедельника|сдела(?:ю|ем)|запусти(?:м|ть)|добави(?:м|ть)|куплю|купим|за пять минут|за 5 минут|это на пять минут|это на 5 минут)(?=$|[^\p{L}\p{N}_])/iu;

// Rare jokes are optional: conservatively skip likely secrets, codes, phone
// numbers, financial details and other identifiable data before any model call.
const sensitive=/@|https?:|www\.|\d{4,}|(?:\d[\s()+.-]*){6,}|\b[a-z0-9_-]{20,}\b|\b(?:sk-|token|password|passphrase|secret|api[-_ ]?key|private[-_ ]?key|otp|pin|iban|cvv|cvc|passport|address|phone|credential|recovery phrase)\b|парол|секрет|код доступа|код подтверждения|пин-код|реквизит|паспорт|номер\s+(?:карт|телефон|сч[её]т)|адрес|кошел[её]к|[\d]\s*(?:₽|\$|€|руб|usd|usdt|eur|доллар|евро)/iu;

export function futureCandidate(text,manual=false){
  if(typeof text!=='string')return false;
  text=text.trim();
  return text.length>=8&&text.length<=400&&!text.startsWith('/')&&!sensitive.test(text)
    &&(manual||plan.test(text));
}

function nearDigest(time){
  const local=new Date((time+10800)*1000);
  const minutes=local.getUTCHours()*60+local.getUTCMinutes();
  return (minutes>=1170&&minutes<1230)||(local.getUTCDay()===0&&minutes>=690&&minutes<750);
}

async function candidate(env,group,messageId,end,manual){
  const row=await env.DB.prepare('SELECT body FROM messages WHERE chat_id=? AND message_id=? AND sent_at BETWEEN ? AND ?')
    .bind(group,messageId,end-(manual?7*DAY:120),end).first();
  return futureCandidate(row?.body,manual)?row.body:null;
}

export async function scheduleFuture(env,group,end,messageId,manual=false){
  if(!group||!Number.isSafeInteger(end)||!Number.isSafeInteger(messageId)||messageId<=0)return false;
  if(!manual&&nearDigest(end))return false;
  if(!await candidate(env,group,messageId,end,manual))return false;
  // A shared interval prevents two characters from replying at once. Reserve
  // the character's own cooldown atomically, even under concurrent webhooks.
  const scope=group+':future_last';
  const claim=await env.DB.prepare('INSERT INTO throttles(scope,at) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM throttles WHERE scope=? AND at>?) ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE throttles.at<=excluded.at-?')
    .bind(scope,end,group+':rare_event',end-1800,COOLDOWN).run();
  if(!claim.meta?.changes)return false;
  if(!await reserveRareEvent(env,group,end)){
    // Another rare event won the race. Release only this reservation.
    await env.DB.prepare('DELETE FROM throttles WHERE scope=? AND at=?').bind(scope,end).run();
    return false;
  }
  // This is an optional surprise: don't replay after uncertain queue delivery.
  try{
    await env.JOBS.send({kind:'future',id:'future:'+group+':'+messageId+':'+end,group,target:group,end,messageId,manual});
    return true;
  }catch{console.warn('Future character unavailable');return false;}
}

export async function futureReply(env,job,summarize){
  const body=await candidate(env,job.group,job.messageId,job.end,job.manual);
  if(!body)return empty();
  let reply;
  try{
    reply=(await summarize(env,JSON.stringify({text:body}),FUTURE_PROMPT,undefined,256,true)).trim();
  }catch{return empty();}
  if(!reply||reply==='SKIP'||Array.from(reply).length>300||/@|https?:|www\.|^\//iu.test(reply))return empty();
  return {text:'Человек из будущего\n\n'+reply};
}
