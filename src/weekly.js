import {PERSONALITY} from '../prompts/host.js';
import {excludeDigests} from './summary-input.js';
import {weeklyStats} from './host.js';
import {WEEKLY_PROMPT, WEEKLY_NOTES_PROMPT} from '../prompts/weekly.js';
const DAY = 86400;
export const WEEKLY = '0 9 * * SUN';
const msk = sec => new Date((sec+10800)*1000).toISOString().slice(0,16).replace('T',' ');
export function weeklyJob(group,end) {
  // Unix epoch was Thursday. Only accept Sunday 09:00 UTC slots.
  if(!group || end % (7*DAY) !== 3*DAY+9*3600) return null;
  return {id:'weekly:'+end+':'+group,kind:'weekly',group,target:group,end};
}

// One noon-to-noon slice. Sample across the day if the chat is unusually busy.
async function sliceDay(env,group,start) {
  const {results: rows}=await env.DB.prepare(`
    WITH ranked AS (
      SELECT message_id, row_number() OVER (ORDER BY sent_at,message_id) AS rn,
             count(*) OVER () AS total
      FROM messages WHERE chat_id=? AND sent_at>=? AND sent_at<? AND ${excludeDigests}
    )
    SELECT m.message_id,m.sent_at,m.author,m.body,m.reply_to,r.total
    FROM ranked r JOIN messages m ON m.chat_id=? AND m.message_id=r.message_id
    WHERE r.total<=600 OR r.rn=1 OR
      ((r.rn-1)*599)/(r.total-1) > ((r.rn-2)*599)/(r.total-1)
    ORDER BY r.rn`).bind(group,start,start+DAY,group).all();
  if(!rows.length)return null;
  const lines=rows.map(r=>JSON.stringify([r.message_id,msk(r.sent_at),r.author,r.body,r.reply_to]));
  let selected=lines;
  while(selected.length>1 && selected.join('\n').length>32000) {
    const count=Math.ceil(selected.length/2);
    selected=Array.from({length:count},(_,i)=>lines[Math.round(i*(lines.length-1)/Math.max(1,count-1))]);
  }
  return {text:selected.join('\n')};
}

export async function weeklySummary(env,job,summarize,host=false) {
  const start=job.end-7*DAY, days=[];
  for(let t=start;t<job.end;t+=DAY){
    const day=await sliceDay(env,job.group,t);
    if(day){ days.push(day.text); }
  }
  if(!days.length)return {text:'',empty:true};
  const schema='Данные чата в формате [id, дата и время МСК, автор, текст, ответ на id].\n';
  let input=schema+days.join('\n');
  if(input.length>100000){
    // At most three intermediate calls plus one final call per attempt.
    const chunks=[];
    for(let i=0;i<days.length;i+=3)chunks.push(days.slice(i,i+3).join('\n'));
    const parts=await Promise.all(chunks.map(chunk=>summarize(env,schema+chunk,WEEKLY_NOTES_PROMPT)));
    input='Заметки по частям недели в хронологическом порядке.\n'+parts.join('\n');
  }
  const format={type:'json_schema',name:'weekly_digest',strict:true,schema:{
    type:'object',additionalProperties:false,required:['sections','predictions'],
    properties:{sections:{type:'array',minItems:1,maxItems:3,items:{type:'object',additionalProperties:false,required:['title','body'],properties:{title:{type:'string'},body:{type:'string'}}}},predictions:{type:'array',items:{type:'string'},minItems:2,maxItems:3}}
  }};
  const instructions=host ? WEEKLY_PROMPT+'\n'+PERSONALITY+
    '\nЕсли есть за что, вплети в один из сюжетов одно шуточное звание за конкретный добрый или смешной поступок. Не выдумывай достижения.' : WEEKLY_PROMPT;
  const {sections,predictions}=JSON.parse(await summarize(env,input,instructions,format));
  const nonempty=s=>typeof s==='string' && !!s.trim();
  if(!Array.isArray(sections) || sections.length<1 || sections.length>3 ||
    sections.some(s=>!nonempty(s?.title)||!nonempty(s?.body)) ||
    !Array.isArray(predictions) || ![2,3].includes(predictions.length) ||
    predictions.some(p=>!nonempty(p)))throw new Error('Invalid weekly digest');
  const stats=host ? await weeklyStats(env,job) : '';
  return formatWeekly(sections,predictions,stats);
}

// Fixed Telegram entities, not model-generated HTML/Markdown. Limit every field
// so one post fits Telegram even when the model ignores its length instructions.
export function formatWeekly(sections,predictions,stats='') {
  const clean=(value,max)=>{
    const line=value.trim().replace(/\s+/gu,' ');
    // Slice in UTF-16 units with no dangling surrogate, matching entity offsets.
    if(line.length<=max)return line;
    return line.slice(0,max-1).replace(/[\uD800-\uDBFF]$/u,'')+'…';
  };
  let text='', entities=[];
  const append=(value,type)=>{
    if(type)entities.push({type,offset:text.length,length:value.length});
    text+=value;
  };
  append('🗞 Воскресный дайджест','bold');
  if(stats)append('\n'+stats);
  for(const section of sections){
    append('\n\n');append(clean(section.title,70),'bold');
    append('\n'+clean(section.body,550));
  }
  append('\n\n');append('🔮 На следующей неделе','bold');
  for(const prediction of predictions)append('\n• '+clean(prediction,180));
  return {text,entities,empty:false};
}
