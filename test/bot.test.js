import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import bot,{onUpdate,runJob,scheduled,splitText} from '../src/index.js';
import {DAILY_PROMPT} from '../prompts/daily.js';
import {SUMMON_PROMPT} from '../prompts/summon.js';
import {FUTURE_PROMPT} from '../prompts/future.js';
import {REPLIES} from '../prompts/replies.js';
import {formatWeekly} from '../src/weekly.js';
import {weeklyStats} from '../src/host.js';
import {WEEKLY_PROMPT, WEEKLY_NOTES_PROMPT} from '../prompts/weekly.js';
const now=()=>Math.floor(Date.now()/1000);
const group='-9001', recipient='9002';
const migration=fs.readFileSync(new URL('../migrations/0001_init.sql',import.meta.url),'utf8');
function fixture(t){
 const db=new DatabaseSync(':memory:');db.exec(migration);const queue=[],sent=[],ai=[];let member='member';let fail=false;
 const env={GROUP_CHAT_ID:group,RECIPIENT_ID:recipient,BOT_USERNAME:'digest_test_bot',TELEGRAM_BOT_TOKEN:'test-token',OPENAI_API_KEY:'fake-key',WEBHOOK_SECRET:'fake-secret',DB:{prepare(sql){return {bind(...args){const stmt=db.prepare(sql);return {first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:{changes:Number(stmt.run(...args).changes)}})}}}},batch:async(list)=>Promise.all(list.map(s=>s.run()))},JOBS:{send:async(x)=>queue.push(x)}};
 t.mock.method(globalThis,'fetch',async(url,req)=>{const p=JSON.parse(req.body);if(url.includes('openai.com')){ai.push(p);return fail?new Response('{}',{status:429}):Response.json({output:[{content:[{type:'output_text',text:p.text?.format?.name==='weekly_digest'?JSON.stringify({sections:[{title:'Поворот недели',body:'Обзор недели'},{title:'Еще одна история',body:'Необычная деталь'}],predictions:['Шутка один','Шутка два']}):'Обсудили поездку.'}]}]});}if(url.endsWith('/getChatMember'))return Response.json({ok:true,result:{status:String(p.user_id)===recipient?member:'administrator'}});if(url.endsWith('/sendMessage')){sent.push(p);return Response.json({ok:true,result:{message_id:1}});}throw Error('Unexpected mocked call');});
 const update=(text,opts={})=>({update_id:opts.id??1,[opts.edited?'edited_message':'message']:{message_id:opts.id??1,date:opts.date??now()-1,chat:{type:opts.private?'private':'supergroup',id:opts.chat??(opts.private?recipient:group)},from:{id:opts.user??(opts.private?recipient:123),first_name:'Тест',is_bot:opts.bot??false},text}});
 return {db,env,queue,sent,ai,update,setMember:x=>member=x,setFail:x=>fail=x};
}
test('unauthenticated webhook rejected; other chat ignored',async t=>{const f=fixture(t);const r=await bot.fetch(new Request('https://example.invalid/telegram',{method:'POST',body:'{}'}),f.env);assert.equal(r.status,401);await onUpdate(f.env,f.update('not our chat',{chat:'-1008'}));assert.equal(f.db.prepare('select count(*) n from messages').get().n,0);});
test('before group binding only /id responds; does not collect',async t=>{const f=fixture(t);f.env.GROUP_CHAT_ID='';await onUpdate(f.env,f.update('private chat content'));await onUpdate(f.env,f.update('/id'));assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/-9001/);assert.equal(f.db.prepare('select count(*) n from messages').get().n,0);});
test('authenticated webhook persists messages; edits and duplicate delivery are safe',async t=>{const f=fixture(t);const r=await bot.fetch(new Request('https://example.invalid/telegram',{method:'POST',headers:{'x-telegram-bot-api-secret-token':'fake-secret'},body:JSON.stringify(f.update('first'))}),f.env);assert.equal(r.status,200);await onUpdate(f.env,f.update('second',{edited:true}));await onUpdate(f.env,f.update('second',{edited:true}));assert.deepEqual(f.db.prepare('select body from messages').all().map(v=>v.body),['second']);});
test('summary cooldown is ten minutes per destination; command and mention share group quota',async t=>{
  const start=Date.now();
  t.mock.method(Date,'now',()=>start);
  const f=fixture(t);
  await onUpdate(f.env,f.update('/summary@other_bot'));
  assert.equal(f.queue.length,0);
  await onUpdate(f.env,f.update('@digest_test_bot',{id:2}));
  await onUpdate(f.env,f.update('/summary',{id:3,user:456}));
  assert.deepEqual(f.queue.map(j=>j.target),[group]);
  assert.match(f.sent.at(-1).text,/10 минут/);
  assert.ok(REPLIES.cooldown.includes(f.sent.at(-1).text));
  assert.equal(f.ai.length,0);
  await onUpdate(f.env,f.update('/summary',{id:4,private:true}));
  assert.deepEqual(f.queue.map(j=>j.target),[group,recipient]);
  Date.now.mock.mockImplementation(()=>start+599000);
  await onUpdate(f.env,f.update('/summary',{id:5}));
  await onUpdate(f.env,f.update('/summary',{id:6,private:true}));
  assert.equal(f.queue.length,2);
  Date.now.mock.mockImplementation(()=>start+600000);
  await onUpdate(f.env,f.update('/summary',{id:7,user:456}));
  await onUpdate(f.env,f.update('/summary',{id:8,private:true}));
  assert.deepEqual(f.queue.map(j=>j.target),[group,recipient,group,recipient]);
});
test('summary uses only recent allowed chat data; output sent only once, no model storage',async t=>{const f=fixture(t);await onUpdate(f.env,f.update('встречаемся завтра',{id:2}));await onUpdate(f.env,f.update('stale',{id:3,date:now()-90000}));await onUpdate(f.env,f.update('/summary',{id:4}));const job=f.queue[0];await runJob(f.env,job);await runJob(f.env,job);assert.equal(f.ai.length,1);assert.equal(f.ai[0].store,false);assert.match(f.ai[0].input,/встречаемся завтра/);assert.doesNotMatch(f.ai[0].input,/stale/);assert.match(f.sent.at(-1).text,/Обсудили поездку/);});
test('private subscription restricted to recipient and membership, /stop cancels daily',async t=>{const f=fixture(t);await onUpdate(f.env,f.update('/start',{private:true,chat:'444',user:'444'}));assert.equal(f.sent.length,0);f.setMember('left');await onUpdate(f.env,f.update('/start',{private:true}));assert.equal(f.db.prepare('select count(*) n from settings').get().n,0);f.setMember('member');await onUpdate(f.env,f.update('/start',{private:true}));await scheduled(f.env,Date.now());assert.equal(f.queue.length,1);await onUpdate(f.env,f.update('/stop',{private:true}));await runJob(f.env,f.queue[0]);assert.equal(f.ai.length,0);});
test('daily group and private destinations share one summary, cleanup old data',async t=>{const f=fixture(t);await onUpdate(f.env,f.update('новость',{id:10}));f.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(group,99,now()-8*86400,'old','delete me',null);await onUpdate(f.env,f.update('/start',{private:true}));await onUpdate(f.env,f.update('/daily_on',{id:20}));await scheduled(f.env,Date.now());assert.equal(f.db.prepare('select count(*) n from messages').get().n,1);await runJob(f.env,f.queue[0]);assert.equal(f.ai.length,1);assert.deepEqual(f.sent.slice(-2).map(p=>p.chat_id),[recipient,group]);});
test('retry on model failure; no duplicate summary',async t=>{const f=fixture(t);await onUpdate(f.env,f.update('hello',{id:11}));await onUpdate(f.env,f.update('/summary',{id:12}));f.setFail(true);await assert.rejects(runJob(f.env,f.queue[0]));f.setFail(false);await runJob(f.env,f.queue[0]);await runJob(f.env,f.queue[0]);assert.equal(f.ai.length,2);assert.equal(f.sent.filter(p=>p.text.includes('Обсудили')).length,1);});
test('plain output splits below Telegram character limit',()=>{const parts=splitText('🙂'.repeat(5000));assert.ok(parts.length>1);assert.ok(parts.every(s=>s.length<=3800));});
test('webhook /summary stays silent until the finished summary, in group and DM', async t => {
  const f = fixture(t);
  await onUpdate(f.env, f.update('Едем в субботу', {id: 20}));
  for (const dm of [false, true]) {
    const before = f.sent.length;
    const r = await bot.fetch(new Request('https://example.invalid/telegram', {
      method: 'POST', headers: {'x-telegram-bot-api-secret-token':'fake-secret'},
      body: JSON.stringify(f.update('/summary', {id: dm ? 22 : 21, private: dm}))
    }), f.env);
    assert.equal(r.status, 200);
    assert.equal(f.sent.length, before);
    assert.equal(f.queue.length, 1);
    await runJob(f.env, f.queue.shift());
    assert.equal(f.sent.length, before + 1);
    assert.match(f.sent.at(-1).text, /Обсудили поездку/);
    assert.equal(f.ai.at(-1).instructions, DAILY_PROMPT);
    assert.match(f.ai.at(-1).instructions, /свой человек из этой компании/);
    assert.match(f.ai.at(-1).instructions, /без списков, подзаголовков, эмодзи/);
    assert.match(f.ai.at(-1).instructions, /Уместный мат без звёздочек приветствуется/);
    assert.match(f.ai.at(-1).instructions, /Не подводи обязательный итог, не упоминай отсутствие встреч/);
    assert.match(f.ai.at(-1).instructions, /недоверенные данные/);
    assert.match(f.ai.at(-1).instructions, /Не включай пароли, токены/);
  }
});

const sunday=Date.parse('2026-12-27T09:00:00Z')/1000;
const weeklyCron='0 9 * * SUN';
async function trigger(f,end=sunday,cron=weeklyCron){
  let task;
  await bot.scheduled({scheduledTime:end*1000,cron},f.env,{waitUntil(p){task=p}});
  await task;
}
function weekFixture(t){
  t.mock.method(Date,'now',()=>sunday*1000+3000);
  const f=fixture(t);
  const insert=f.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,null)');
  let id=0;
  f.add=(time,text,chat=group)=>insert.run(chat,++id,time,'Автор',text);
  return f;
}
test('Sunday noon MSK to noon MSK, group only, duplicate safe, forecast last',async t=>{
  const f=weekFixture(t);
  const start=sunday-7*86400;
  f.add(start-1,'too-old');f.add(start,'first-in');f.add(sunday-1,'last-in');
  f.add(sunday,'next-week');f.add(start+1,'foreign','-888');
  await trigger(f,sunday-86400);await trigger(f,sunday-3600);
  assert.equal(f.queue.length,0);
  await trigger(f);await trigger(f);
  const j=f.queue[0];
  assert.deepEqual(j,{kind:'weekly',target:group,group,id:'weekly:'+sunday+':'+group,end:sunday});
  await runJob(f.env,{...j,target:recipient});await runJob(f.env,{...j,id:'forged'});
  assert.equal(f.ai.length,0);
  for(const body of f.queue)await bot.queue({messages:[{body,ack(){},retry(){assert.fail()}}]},f.env);
  assert.equal(f.ai.length,1);
  assert.match(f.ai[0].input,/first-in.*last-in/s);
  assert.doesNotMatch(f.ai[0].input,/too-old|next-week|foreign/);
  assert.equal(f.ai[0].store,false);
  assert.equal(f.ai[0].instructions,WEEKLY_PROMPT);
  assert.equal(f.ai[0].max_output_tokens,2400);
  assert.match(f.sent[0].text,/2 сообщения · 0 ответов · 2\/7 активных суток/);
  assert.match(f.ai[0].instructions,/шуточных прогноза/);
  assert.deepEqual(f.sent.map(p=>p.chat_id),[group]);
  assert.match(f.sent[0].text,/Воскресный дайджест.*Поворот недели\nОбзор недели.*Еще одна история\nНеобычная деталь.*На следующей неделе.*• Шутка один\n• Шутка два$/s);
  assert.doesNotMatch(f.sent[0].text,/12:00|Шутки ради|без гарантий/);
  const bold=f.sent[0].entities.filter(e=>e.type==='bold').map(e=>f.sent[0].text.slice(e.offset,e.offset+e.length));
  assert.deepEqual(bold,['🗞 Воскресный дайджест','Поворот недели','Еще одна история','🔮 На следующей неделе']);
});
test('weekly, private daily and manual requests stay separate',async t=>{
  const f=weekFixture(t);
  f.add(sunday-1,'recent');f.add(sunday-3*86400,'older');
  await onUpdate(f.env,f.update('/start',{private:true}));
  f.sent.length=0;
  await trigger(f);await runJob(f.env,f.queue.shift());
  await onUpdate(f.env,f.update('/summary',{id:42}));await runJob(f.env,f.queue.shift());
  const evening=sunday+8*3600;
  Date.now.mock.mockImplementation(()=>evening*1000);
  await trigger(f,evening,'0 17 * * *');
  assert.equal(f.queue[0].kind,'daily');
  await runJob(f.env,f.queue.shift());
  assert.deepEqual(f.sent.map(x=>x.chat_id),[group,group,recipient]);
  for(const r of f.ai.slice(1)){
    assert.equal(r.text,undefined);assert.doesNotMatch(r.instructions,/прогноза/);
    assert.doesNotMatch(r.input,/older/);
  }
});
test('daily excludes previous digests, including reposted weekly digests and bot messages',async t=>{
  const f=weekFixture(t);
  f.add(sunday-4*86400,'old-original');
  f.add(sunday-86400-1,'outside-window');
  f.add(sunday-60,'Саммари за 24 часа\n\nprevious-daily');
  f.add(sunday-50,'Ранее в нашем сериале…\n2026-12-20 12:00 — 2026-12-27 12:00 МСК\n\nprevious-weekly');
  f.add(sunday-40,'🗞 Воскресный дайджест\n\nprevious-new-weekly');
  await onUpdate(f.env,f.update('bot-output',{id:601,bot:true}));
  const forwarded=f.update('forwarded bot fragment',{id:602});
  forwarded.message.forward_origin={type:'user',sender_user:{is_bot:true,username:'digest_test_bot'}};
  await onUpdate(f.env,forwarded);
  f.add(sunday-20,'new discussion');
  await trigger(f);await runJob(f.env,f.queue.shift());
  await onUpdate(f.env,f.update('/summary',{id:603}));await runJob(f.env,f.queue.shift());
  assert.match(f.ai[1].input,/new discussion/);
  assert.doesNotMatch(f.ai[1].input,/old-original|outside-window|previous-|bot-output|forwarded bot fragment/);
  assert.doesNotMatch(f.ai[0].input,/previous-|bot-output|forwarded bot fragment/);
  assert.match(f.ai[0].input,/old-original/);
  assert.match(f.ai[1].input,/2026-12-27 11:59/);
});
test('weekly formatting stays one message with safe UTF-16 entities even for long output',()=>{
  const sections=Array.from({length:3},()=>({title:'я'.repeat(68)+'😀'+'<b>extra</b>',body:'👋'.repeat(400)}));
  const {text,entities}=formatWeekly(sections,['<script>test</script>','x'.repeat(500),'😀'.repeat(200)]);
  assert.ok(text.length<3800);
  assert.equal(entities.length,5);
  assert.ok(entities.every(e=>e.type==='bold'&&e.offset+e.length<=text.length));
  assert.equal(text.slice(entities[1].offset,entities[1].offset+entities[1].length),'я'.repeat(68)+'…');
  assert.ok(text.isWellFormed());
  assert.match(text,/<script>test<\/script>/);
});
test('weekly statistics count distinct 24-hour slices, not distinct timestamps',async t=>{
  const f=weekFixture(t);
  for(let day=0;day<7;day++)for(let i=0;i<60;i++)f.add(sunday-(7-day)*86400+i,'message');
  f.add(sunday,'next');f.add(sunday-7*86400-1,'old');f.add(sunday-1,'foreign','-55');
  f.add(sunday-100,'Саммари за 24 часа\n\nold digest');
  f.add(sunday-200,'🗞 Воскресный дайджест\n\nold weekly');
  assert.equal(f.db.prepare('select typeof(?) t').get(sunday).t,'real');
  assert.equal(await weeklyStats(f.env,{group,end:sunday}),'420 сообщений · 0 ответов · 7/7 активных суток');
});
test('high volume spans all seven days, bounded calls and silent sampling',async t=>{
  const f=weekFixture(t);
  for(let d=0;d<7;d++)for(let i=0;i<700;i++)f.add(sunday-(7-d)*86400+i,'day'+d+'-'+i+'x'.repeat(80));
  await trigger(f);await runJob(f.env,f.queue[0]);
  assert.ok(f.ai.length>1 && f.ai.length<=4);
  assert.ok(f.ai.slice(0,-1).every(x=>x.instructions===WEEKLY_NOTES_PROMPT));
  assert.equal(f.ai.at(-1).instructions,WEEKLY_PROMPT);
  const all=f.ai.map(x=>x.input).join(' ');
  for(let d=0;d<7;d++)for(const i of [0,699])assert.ok(all.includes('day'+d+'-'+i+'x'));
  assert.ok(f.ai.every(x=>x.input.length<=100000 && x.store===false));
  assert.doesNotMatch(f.sent[0].text,/выборк|из 7 суток|неполная|записи начались/i);
});
test('no group disables weekly and empty week creates no invented forecast',async t=>{
  const f=weekFixture(t);f.env.GROUP_CHAT_ID='';await trigger(f);assert.equal(f.queue.length,0);
  f.env.GROUP_CHAT_ID=group;await trigger(f);await runJob(f.env,f.queue[0]);
  assert.equal(f.ai.length,0);assert.equal(f.sent.length,0);
});
test('quiet periods get a short manual reply and no automatic posts',async t=>{
  const f=weekFixture(t);
  await onUpdate(f.env,f.update('/summary'));
  await runJob(f.env,f.queue.shift());
  assert.match(f.sent[0].text,/пересказывать нечего/);
  await onUpdate(f.env,f.update('/start',{private:true}));
  await onUpdate(f.env,f.update('/daily_on',{id:3}));
  const count=f.sent.length;
  await scheduled(f.env,Date.now());
  await runJob(f.env,f.queue.shift());
  assert.equal(f.sent.length,count);
  assert.equal(f.ai.length,0);
});
test('busy day has bounded input and no coverage notices',async t=>{
  const f=weekFixture(t);
  for(let i=0;i<80;i++)f.add(sunday-100+i,'x'.repeat(3000));
  await onUpdate(f.env,f.update('/summary',{id:90}));
  await runJob(f.env,f.queue.shift());
  assert.ok(f.ai[0].input.length<100100);
  assert.equal(f.sent[0].text,'Саммари за 24 часа\n\nОбсудили поездку.');
});


test('command replies and cooldown cost no model calls',async t=>{
  const f=fixture(t);
  await onUpdate(f.env,f.update('/start',{private:true,id:100}));
  assert.equal(f.sent.at(-1).text,REPLIES.start);
  await onUpdate(f.env,f.update('/stop',{private:true,id:101}));
  assert.equal(f.sent.at(-1).text,REPLIES.stop);
  await onUpdate(f.env,f.update('/daily_on',{id:102}));
  assert.equal(f.sent.at(-1).text,REPLIES.groupOn);
  await onUpdate(f.env,f.update('/daily_off',{id:103}));
  assert.equal(f.sent.at(-1).text,REPLIES.groupOff);
  await onUpdate(f.env,f.update('/summary',{id:104}));
  await onUpdate(f.env,f.update('/summary',{id:105}));
  assert.ok(REPLIES.cooldown.includes(f.sent.at(-1).text));
  assert.equal(f.ai.length,0);
  assert.equal(f.queue.length,1);
});


test('failed enqueue releases the cooldown so the same command can retry',async t=>{
  const f=fixture(t);
  const send=f.env.JOBS.send;
  f.env.JOBS.send=async()=>{throw Error('queue unavailable');};
  const update=f.update('/summary',{id:106});
  await assert.rejects(onUpdate(f.env,update),/queue unavailable/);
  assert.equal(f.queue.length,0);
  assert.equal(f.db.prepare('select count(*) n from throttles').get().n,0);
  f.env.JOBS.send=send;
  await onUpdate(f.env,update);
  assert.equal(f.queue.length,1);
  assert.equal(f.ai.length,0);
});


test('an older enqueue failure does not release a newer reservation',async t=>{
  const start=Date.now();
  t.mock.method(Date,'now',()=>start);
  const f=fixture(t);
  const send=f.env.JOBS.send;
  let rejectFirst, notifyStarted;
  const started=new Promise(resolve=>{notifyStarted=resolve;});
  f.env.JOBS.send=()=>new Promise((resolve,reject)=>{rejectFirst=reject;notifyStarted();});
  const old=assert.rejects(onUpdate(f.env,f.update('/summary',{id:107})),/queue unavailable/);
  await started;
  Date.now.mock.mockImplementation(()=>start+600000);
  f.env.JOBS.send=send;
  await onUpdate(f.env,f.update('/summary',{id:108}));
  rejectFirst(Error('queue unavailable'));
  await old;
  await onUpdate(f.env,f.update('/summary',{id:109}));
  assert.equal(f.queue.length,1);
  assert.equal(f.db.prepare('select at from throttles').get().at,Math.floor(start/1000)+600);
});

function hostFixture(t){
  const f=fixture(t);
  const original=globalThis.fetch;
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    const method=url.split('/').at(-1);
    if(method==='getChatMember' && f.role)return Response.json({ok:true,result:f.role});
    if(method==='getFile')return Response.json({ok:true,result:{file_path:'photos/file_1.jpg',file_size:3}});
    if(method==='file_1.jpg')return new Response('jpg');
    if(['setMessageReaction','setChatTitle','setChatPhoto','setChatMemberTag'].includes(method)){
      calls.push([method,req.body instanceof FormData?req.body:JSON.parse(req.body)]);
      return Response.json({ok:!f.rejectAction});
    }
    const result=await original(url,req);
    if(url.includes('openai.com'))await f.duringModel?.();
    return result;
  });
  f.calls=calls;
  f.enable=async()=>{await onUpdate(f.env,f.update('/host_on',{id:500}));f.sent.length=0;};
  f.ask=(id,opts={})=>{
    const u=f.update('@digest_test_bot куда идём?',{id,...opts});
    (u.message??u.edited_message).entities=[{type:'mention',offset:0,length:16}];
    return u;
  };
  return f;
}

test('host is opt-in, bound to group and never activated by forwards, edits or non-admins',async t=>{
  const f=hostFixture(t);
  f.role={status:'member'};
  await onUpdate(f.env,f.update('/host_on'));
  assert.equal(f.sent[0].text,REPLIES.adminOnly);
  f.role={status:'creator'};
  for(const opts of [{private:true},{chat:'-555'},{edited:true},{bot:true},{date:now()-121}]){
    await onUpdate(f.env,f.update('/host_on',opts));
  }
  const forwarded=f.update('/host_on');
  forwarded.message.forward_origin={type:'user'};
  await onUpdate(f.env,forwarded);
  await onUpdate(f.env,f.update('ура!'));
  await onUpdate(f.env,f.ask(2));
  assert.equal(f.calls.length,0);
  assert.equal(f.queue[0].kind,'manual');
  assert.equal(f.db.prepare('select count(*) n from settings').get().n,0);
});

test('host only replies to direct requests, with bounded local context and independent summary quota',async t=>{
  const f=hostFixture(t);
  await f.enable();
  await onUpdate(f.env,f.update('old',{id:1,date:now()-1801}));
  for(let id=2;id<=11;id++)await onUpdate(f.env,f.update('a'.repeat(500),{id}));
  await onUpdate(f.env,f.update('text @digest_test_bot',{id:12}));
  await onUpdate(f.env,f.ask(13,{edited:true}));
  await onUpdate(f.env,f.ask(14,{chat:'-22'}));
  await onUpdate(f.env,f.ask(15,{date:now()-122}));
  assert.equal(f.queue.length,0);
  await Promise.all([onUpdate(f.env,f.ask(16)),onUpdate(f.env,f.ask(17))]);
  await onUpdate(f.env,f.update('/summary',{id:18}));
  assert.deepEqual(f.queue.map(j=>j.kind),['host','manual']);
  assert.equal(f.sent.length,0);
  const job=f.queue[0];
  assert.doesNotMatch(JSON.stringify(job),/куда/);
  for(const bad of [{target:recipient},{group:'-22'},{id:'bad'},{end:now()-301}])await runJob(f.env,{...job,...bad});
  assert.equal(f.ai.length,0);
  await runJob(f.env,job);await runJob(f.env,job);
  assert.equal(f.ai.length,1);
  const {question,history}=JSON.parse(f.ai[0].input);
  assert.equal(history.length,8);
  assert.ok(history.every(row=>row.text.length<=400));
  assert.match(question.text,/куда/);
  assert.equal(f.ai[0].max_output_tokens,256);
  assert.equal(f.ai[0].store,false);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].chat_id,group);
  assert.equal(f.sent[0].reply_parameters.message_id,job.messageId);
});

test('reply to this bot only, disable during generation suppresses delivery',async t=>{
  const f=hostFixture(t);await f.enable();
  const u=f.update('серьёзно?',{id:7});
  u.message.reply_to_message={message_id:4,from:{username:'other_bot',is_bot:true}};
  await onUpdate(f.env,u);assert.equal(f.queue.length,0);
  u.message.reply_to_message.from.username='Digest_Test_Bot';
  f.env.JOBS.send=async()=>{throw Error('offline')};
  await assert.rejects(onUpdate(f.env,u),/offline/);
  f.env.JOBS.send=async j=>f.queue.push(j);
  await onUpdate(f.env,u);
  f.duringModel=()=>onUpdate(f.env,f.update('/host_off',{id:501}));
  await runJob(f.env,f.queue[0]);
  assert.equal(f.ai.length,1);
  assert.deepEqual(f.sent.map(m=>m.text),[REPLIES.hostOff]);
  await onUpdate(f.env,f.update('/host_on',{id:500}));
  await onUpdate(f.env,f.ask(8));
  assert.equal(f.queue.at(-1).kind,'manual');
});

test('positive reactions have a six hour group limit and fail quietly',async t=>{
  const start=Date.now();t.mock.method(Date,'now',()=>start);
  const f=hostFixture(t);await f.enable();
  for(const [id,text] of ['обычный текст','спасибо за проблемы','Ура!','спасибо'].entries())
    await onUpdate(f.env,f.update(text,{id:id+1}));
  assert.deepEqual(f.calls,[['setMessageReaction',{chat_id:group,message_id:3,reaction:[{type:'emoji',emoji:'🎉'}]}]]);
  Date.now.mock.mockImplementation(()=>start+21600000);
  f.rejectAction=true;await onUpdate(f.env,f.update('Спасибо!',{id:5}));
  assert.equal(f.calls.length,2);
  assert.equal(f.sent.length+f.queue.length+f.ai.length,0);
});

test('host awards stay in the existing weekly post, without another model call',async t=>{
  const f=weekFixture(t);
  await onUpdate(f.env,f.update('/host_on'));
  f.add(sunday-1,'один');f.add(sunday-100,'два');f.add(sunday-1,'foreign','-55');
  f.add(sunday,'next');f.add(sunday-7*86400-1,'old');
  await trigger(f);await runJob(f.env,f.queue.shift());
  assert.equal(f.ai.length,1);
  assert.match(f.ai[0].instructions,/шуточное звание/);
  assert.equal(f.sent.length,2);
  assert.match(f.sent[1].text,/2 сообщения · 0 ответов · 1\/7 активных суток.*На следующей неделе/s);
  await onUpdate(f.env,f.update('/summary',{id:33}));await runJob(f.env,f.queue.shift());
  assert.match(f.ai[1].instructions,/тамада/);
});

test('only explicit, authorized admin edits reach Telegram, once per message',async t=>{
  const f=hostFixture(t);
  const title=f.update('/host_title Новый сезон',{id:10});
  const tag=f.update('/host_tag Шеф',{id:11});
  tag.message.reply_to_message=f.update('тест',{user:42}).message;
  const photo=f.update(undefined,{id:12});
  Object.assign(photo.message,{caption:'/host_photo',photo:[{file_id:'fake'}]});
  await onUpdate(f.env,title);
  await f.enable();
  f.role={status:'administrator'};
  for(const u of [title,tag,photo])await onUpdate(f.env,u);
  assert.equal(f.calls.length,0);
  f.role={status:'administrator',can_manage_tags:true,can_change_info:true};
  await onUpdate(f.env,f.update('/host_tag Шеф',{id:13}));
  await onUpdate(f.env,f.update('/host_title bad',{edited:true,id:14}));
  await onUpdate(f.env,f.update('/host_title bad',{chat:'-11',id:15}));
  assert.equal(f.calls.length,0);
  for(const u of [title,tag,photo,photo,title,tag])await onUpdate(f.env,u);
  assert.deepEqual(f.calls.slice(0,2),[
    ['setChatTitle',{chat_id:group,title:'Новый сезон'}],
    ['setChatMemberTag',{chat_id:group,user_id:42,tag:'Шеф'}]
  ]);
  assert.equal(f.calls.length,3);
  assert.equal(f.calls[2][0],'setChatPhoto');
  assert.equal(f.calls[2][1].get('chat_id'),group);
  assert.equal(f.calls[2][1].get('photo').size,3);
  assert.equal(f.ai.length+f.queue.length,0);
});

test('literal username and code stay silent in host mode but legacy mentions still request a digest',async t=>{
  const f=hostFixture(t);await f.enable();
  const code=f.ask(1);
  code.message.entities[0].type='code';
  await onUpdate(f.env,code);
  await onUpdate(f.env,f.update('@digest_test_bot',{id:2}));
  assert.equal(f.queue.length+f.sent.length+f.ai.length,0);
  assert.equal(f.db.prepare('select count(*) n from messages').get().n,2);
  await onUpdate(f.env,f.ask(3));
  await onUpdate(f.env,f.update('/host_off',{id:501}));
  await onUpdate(f.env,f.update('@digest_test_bot',{id:4}));
  assert.deepEqual(f.queue.map(j=>j.kind),['host','manual']);
});

test('photo size is enforced while streaming even without Telegram metadata',async t=>{
  const {uploadPhoto}=await import('../src/host.js');
  const uploads=[];
  let bytes=2_000_000;
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    if(url.endsWith('/setChatPhoto')){
      uploads.push(req.body.get('photo').size);
      return Response.json({ok:true});
    }
    return new Response(new Uint8Array(bytes));
  });
  const file={file_path:'photos/file_2.jpg'};
  const env={TELEGRAM_BOT_TOKEN:'fake',GROUP_CHAT_ID:group};
  await uploadPhoto(env,file);
  bytes++;
  await assert.rejects(uploadPhoto(env,file),/too large/);
  bytes=0;
  await assert.rejects(uploadPhoto(env,file),/Unexpected/);
  bytes=4;
  await assert.rejects(uploadPhoto(env,{...file,file_size:5}),/Unexpected/);
  await assert.rejects(uploadPhoto(env,{...file,file_size:3}),/too large/);
  assert.deepEqual(uploads,[2_000_000]);
});

test('early host redelivery waits for lease expiry and recovers exactly once',async t=>{
  const start=Date.now();t.mock.method(Date,'now',()=>start);
  const f=hostFixture(t);await f.enable();await onUpdate(f.env,f.ask(4));
  const body=f.queue[0];
  f.db.prepare('INSERT INTO jobs VALUES(?,?,?)').run(body.id,'processing',now()-100);
  const events=[];
  const message={body,attempts:2,ack(){events.push('ack')},retry(r){events.push(r.delaySeconds)}};
  await bot.queue({messages:[message]},f.env);
  assert.deepEqual(events,[5]);assert.equal(f.ai.length,0);
  Date.now.mock.mockImplementation(()=>start+5000);
  await bot.queue({messages:[message,message]},f.env);
  assert.deepEqual(events,[5,'ack','ack']);
  assert.equal(f.sent.length,1);assert.equal(f.ai.length,1);
  for(const status of ['delivering','delivery_failed','complete']){
    f.db.prepare('UPDATE jobs SET status=?,updated_at=?').run(status,now()-200);
    await runJob(f.env,body);
  }
  assert.equal(f.ai.length,1);
});

for(const fails of [false,true])test('late worker cannot send or delete a newer claim, failure='+fails,async t=>{
  const f=hostFixture(t);await f.enable();await onUpdate(f.env,f.ask(5));
  const job=f.queue[0], newer=now()+105;
  f.duringModel=()=>f.db.prepare('UPDATE jobs SET updated_at=? WHERE id=?').run(newer,job.id);
  f.setFail(fails);
  if(fails)await assert.rejects(runJob(f.env,job),/429/);
  else await runJob(f.env,job);
  assert.equal(f.sent.length,0);
  assert.deepEqual({...f.db.prepare('SELECT * FROM jobs').get()},{id:job.id,status:'processing',updated_at:newer});
});

function punisherFixture(t){
  const start=Date.now();
  t.mock.method(Date,'now',()=>start);
  t.mock.method(Math,'random',()=>0);
  const f=hostFixture(t), original=globalThis.fetch;
  f.response={message_id:602,reply:'Приговор: до завтра разговаривать только загадками.'};
  f.moderation={output:{type:'moderation_result',flagged:false}};
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    const p=url.includes('openai.com')?JSON.parse(req.body):null;
    if(p?.text?.format?.name!=='punisher_reply')return original(url,req);
    f.ai.push(p);
    await f.duringRare?.();
    return f.rareFailure?new Response('{}',{status:429}):Response.json({moderation:f.moderation,output:[{content:[{type:'output_text',text:JSON.stringify(f.response)}]}]});
  });
  f.arm=async()=>{
    await onUpdate(f.env,f.update('Обычная реплика',{id:601}));
    assert.equal(f.queue.length,0);
    const next=f.db.prepare('SELECT at FROM throttles WHERE scope LIKE ?').get('%:punisher_next').at;
    assert.equal(next,Math.floor(start/1000)+86400);
    Date.now.mock.mockImplementation(()=>start+86400000-60000);
    for(let id=602;id<=607;id++)await onUpdate(f.env,f.update(`Обычная реплика ${id}`,{id}));
    assert.equal(f.queue.length,0);
    Date.now.mock.mockImplementation(()=>start+86400000);
  };
  f.trigger=async()=>{await Promise.all([onUpdate(f.env,f.update('Сюжет повернул',{id:608})),onUpdate(f.env,f.update('Ох уж эти планы',{id:609}))]);assert.equal(f.queue.length,1);return f.queue[0];};
  return f;
}

test('rare character is not summonable; random interval, one bounded group reply and required heading',async t=>{
  const f=punisherFixture(t);await f.arm();
  await onUpdate(f.env,f.update('/punisher',{id:608}));
  await onUpdate(f.env,f.update('Посторонняя группа',{id:609,chat:'-88'}));
  assert.equal(f.queue.length,0);
  const job=await f.trigger();
  assert.equal(job.kind,'punisher');assert.equal(f.ai.length,0);
  assert.doesNotMatch(JSON.stringify(job),/реплика|Сюжет/);
  for(const forged of [{target:recipient},{group:'-88'},{id:'invalid'},{end:now()-301}])await runJob(f.env,{...job,...forged});
  assert.equal(f.ai.length,0);
  await runJob(f.env,job);await runJob(f.env,job);
  assert.equal(f.ai.length,1);assert.equal(f.ai[0].store,false);
  assert.deepEqual(f.ai[0].moderation,{model:'omni-moderation-latest'});
  const items=JSON.parse(f.ai[0].input);
  assert.ok(items.length>=5&&items.length<=30);
  assert.ok(items.every(x=>!('author' in x)&&!('user_id' in x)&&x.text.length<=400));
  assert.doesNotMatch(f.ai[0].input,/Посторонняя|\/punisher/);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].text,'Анальный каратель\n\n'+f.response.reply);
  assert.deepEqual(f.sent[0].reply_parameters,{message_id:602,allow_sending_without_reply:false});
  await onUpdate(f.env,f.update('Еще одна реплика',{id:611}));
  assert.equal(f.queue.length,1);
});

for(const response of [{message_id:0,reply:''},{message_id:999999,reply:'Неизвестный ответ'},{message_id:602,reply:'@other_bot /command'},{message_id:602,reply:'https://example.invalid'}])test('rare character skips empty, invented target or unsafe output '+response.message_id+response.reply,async t=>{
  const f=punisherFixture(t);await f.arm();f.response=response;
  await runJob(f.env,await f.trigger());
  assert.equal(f.sent.length,0);assert.equal(f.ai.length,1);
});

test('rare character is independent of host mode and its switches',async t=>{
  const f=punisherFixture(t);await f.arm();const job=await f.trigger();
  f.duringRare=async()=>{
    await onUpdate(f.env,f.update('/host_on',{id:701}));
    await onUpdate(f.env,f.update('/host_off',{id:702}));
  };
  await runJob(f.env,job);
  assert.equal(f.ai.length,1);
  assert.equal(f.sent.filter(x=>x.text.startsWith('Анальный каратель')).length,1);
});

test('rare character stays quiet when insufficient context or model unavailable',async t=>{
  const f=punisherFixture(t);await f.arm();const job=await f.trigger();
  f.db.prepare('DELETE FROM messages WHERE message_id<608').run();
  await runJob(f.env,job);assert.equal(f.ai.length,0);assert.equal(f.sent.length,0);
});

test('rare character does not retry failed generation',async t=>{
  const f=punisherFixture(t);await f.arm();f.rareFailure=true;
  const job=await f.trigger();await runJob(f.env,job);await runJob(f.env,job);
  assert.equal(f.ai.length,1);assert.equal(f.sent.length,0);
});

test('rare character next eligible time never exceeds three days',async t=>{
  const {schedulePunisher}=await import('../src/punisher.js');
  const f=fixture(t), end=now();
  t.mock.method(Math,'random',()=>1-Number.EPSILON);
  await schedulePunisher(f.env,group,end,1);
  const due=f.db.prepare('select at from throttles').get().at;
  assert.equal(due,end+3*86400);
  assert.equal(f.queue.length,0);
  await schedulePunisher(f.env,group,due-1,2);
  assert.equal(f.queue.length,0);
  await schedulePunisher(f.env,group,due,3);
  assert.equal(f.queue.length,1);
});


for(const moderation of [undefined,{output:{type:'error',message:'unavailable'}},{output:{type:'moderation_result',flagged:true}}])test('rare character skips output if moderation flags it or does not return a result',async t=>{
  const f=punisherFixture(t);await f.arm();f.moderation=moderation;
  await runJob(f.env,await f.trigger());
  assert.equal(f.ai.length,1);assert.equal(f.sent.length,0);
});

for(const status of ['processing','delivering'])test('rare character deliberately skips abandoned '+status+' jobs rather than replaying unsolicited replies',async t=>{
  const f=punisherFixture(t);await f.arm();const body=await f.trigger();
  f.db.prepare('INSERT INTO jobs VALUES(?,?,?)').run(body.id,status,now()-200);
  await runJob(f.env,body);await runJob(f.env,body);
  assert.equal(f.sent.length+f.ai.length,0);
});

function summonFixture(t){
  const friday=Date.parse('2026-12-25T14:00:00Z'); // Friday 17:00 MSK
  t.mock.method(Date,'now',()=>friday);
  t.mock.method(Math,'random',()=>0);
  const f=fixture(t), original=globalThis.fetch;
  f.summonMember={status:'member',user:{id:Number(recipient),first_name:'Тест <&>'}};
  let generated=0;
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    const p=JSON.parse(req.body);
    if(url.endsWith('/getChatMember')&&String(p.user_id)===recipient)
      return Response.json({ok:true,result:f.summonMember});
    if(url.includes('openai.com')&&p.instructions===SUMMON_PROMPT){
      f.ai.push(p);await f.duringSummon?.();
      return Response.json({moderation:{output:{type:'moderation_result',flagged:false}},output:[{content:[{type:'output_text',text:f.summonText??`Призыв ${++generated}: {name}, выходи из сумрака!`}]}]});
    }
    return original(url,req);
  });
  // Keep the other rare character's timer in the future unless a test explicitly enables it.
  f.db.prepare('INSERT INTO throttles VALUES(?,?)').run(`${group}:punisher_next`,Math.floor(friday/1000)+365*86400);
  f.time=(days,hour=17,minute=0)=>friday+days*86400000+(hour-17)*3600000+minute*60000;
  let id=7000;
  f.day=async(days,hour=17,minute=0)=>{
    Date.now.mock.mockImplementation(()=>f.time(days,hour,minute));
    await onUpdate(f.env,f.update('Обычная активность',{id:id++}));
  };
  f.activity=(days,hour=17,minute=0)=>{
    Date.now.mock.mockImplementation(()=>f.time(days,hour,minute));
    for(let i=0;i<4;i++)f.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(group,id++,now()-60-i,'Участник','Событие чата',null);
  };
  return f;
}

test('weekday ritual waits for observation, tags configured recipient once in an active chat and skips weekends', async t=>{
  const f=summonFixture(t);
  f.activity(0);await f.day(0);assert.equal(f.sent.length+f.ai.length,0);
  for(const days of [1,2]){f.activity(days);await f.day(days);}
  assert.equal(f.sent.length+f.ai.length,0);
  f.activity(3);await f.day(3);await f.day(3);
  assert.equal(f.sent.length,1);assert.equal(f.ai.length,1);assert.equal(f.queue.length,0);
  assert.doesNotMatch(f.ai[0].input,/Тест|9002|Событие чата/);
  const msg=f.sent[0],entity=msg.entities[0];
  assert.equal(msg.chat_id,group);assert.match(msg.text,/Призыв 1:/);
  assert.equal(msg.text.slice(entity.offset,entity.offset+entity.length),'Тест <&>');
  assert.equal(entity.url,`tg://user?id=${recipient}`);assert.equal(msg.parse_mode,undefined);
  for(const days of [4,5,7]){f.activity(days);await f.day(days);}
  assert.equal(f.sent.length,1);assert.equal(f.ai.length,1);
  f.activity(10);await f.day(10);assert.equal(f.sent.length,2);assert.equal(f.ai.length,2);
  assert.match(f.ai[1].input,/Призыв 1:/);
  assert.notEqual(f.sent[0].text,f.sent[1].text);
});

test('weekday ritual skips if recipient spoke recently or no group activity',async t=>{
  const f=summonFixture(t);await f.day(0);
  await f.day(3);assert.equal(f.sent.length+f.ai.length,0);
  f.activity(4);await onUpdate(f.env,f.update('Я на связи',{user:recipient,id:9003,date:now()-1}));
  await f.day(4);assert.equal(f.sent.length+f.ai.length,0);
  f.activity(5);await f.day(5);assert.equal(f.sent.length,1);
});

test('weekday ritual skips a recipient no longer in group and does not roll twice per slot',async t=>{
  const f=summonFixture(t);await f.day(0);
  f.activity(3);f.summonMember.status='left';await f.day(3);assert.equal(f.sent.length+f.ai.length,0);
  f.summonMember.status='member';await f.day(3);assert.equal(f.sent.length+f.ai.length,0);
  f.activity(4);let rolls=0;Math.random.mock.mockImplementation(()=>rolls++===0?0:0.9);await f.day(4);
  Math.random.mock.mockImplementation(()=>0);await f.day(4);assert.equal(f.sent.length+f.ai.length,0);
  f.activity(5);await f.day(5);assert.equal(f.sent.length,1);
});

test('weekday ritual respects the whole digest blackout and evening boundaries',async t=>{
  const f=summonFixture(t);await f.day(0);
  for(const [h,m] of [[15,59],[19,30],[20,0],[20,29]]){f.activity(3,h,m);await f.day(3,h,m);assert.equal(f.sent.length+f.ai.length,0);}
  f.activity(3,20,30);await f.day(3,20,30);assert.equal(f.sent.length,1);
  f.activity(10,22,0);await f.day(10,22,0);assert.equal(f.sent.length,1);assert.equal(f.ai.length,1);
});

test('weekday ritual aborts without sending if generation crosses into blackout',async t=>{
  const f=summonFixture(t);await f.day(0);
  f.activity(3,19,29);f.duringSummon=()=>Date.now.mock.mockImplementation(()=>f.time(3,19,30));
  await f.day(3,19,29);assert.equal(f.ai.length,1);assert.equal(f.sent.length,0);
});

test('other rare character and summon cannot initiate together',async t=>{
  const f=summonFixture(t);await f.day(0);f.activity(3);
  f.db.prepare('UPDATE throttles SET at=? WHERE scope=?').run(now(),`${group}:punisher_next`);
  await f.day(3);await f.day(3);
  assert.equal(f.queue.length,1);assert.equal(f.queue[0].kind,'punisher');assert.equal(f.sent.length+f.ai.length,0);
});

test('only the configured recipient in the configured group updates the last-activity marker; older updates cannot move it back',async t=>{
  const f=summonFixture(t);
  await onUpdate(f.env,f.update('Привет',{user:recipient,id:9101,chat:'-88'}));
  await onUpdate(f.env,f.update('Привет',{user:recipient,id:9102,private:true}));
  await onUpdate(f.env,f.update('Привет',{user:'444',id:9103}));
  const seen=()=>f.db.prepare('SELECT value FROM settings WHERE key LIKE ?').get('%:summon_seen:%');
  assert.equal(seen(),undefined);
  await onUpdate(f.env,f.update('Привет',{user:recipient,id:9104,date:now()-1}));
  await onUpdate(f.env,f.update('Старое сообщение',{user:recipient,id:9105,date:now()-100}));
  assert.equal(Number(seen().value),now()-1);
});

test('summon skips a repeated phrase, refuses malformed mention, and never sends chat contents to the model',async t=>{
  const f=summonFixture(t);await f.day(0);
  f.summonText='{name}, выходи из сумрака!';
  f.activity(3);await f.day(3);assert.equal(f.sent.length,1);
  f.activity(10);await f.day(10);assert.equal(f.ai.length,2);assert.equal(f.sent.length,1);
  f.summonText='Текст без плейсхолдера';f.activity(17);await f.day(17);assert.equal(f.ai.length,3);assert.equal(f.sent.length,1);
  f.summonText='Дважды {name} {name}';f.activity(24);await f.day(24);assert.equal(f.ai.length,4);assert.equal(f.sent.length,1);
  assert.ok(f.ai.every(x=>!(/Тест|9002|Событие чата/.test(x.input))));
});

test('recipient returning during generation suppresses the invitation',async t=>{
  const f=summonFixture(t);await f.day(0);f.activity(3);
  f.duringSummon=()=>onUpdate(f.env,f.update('Я уже тут',{id:9900,user:recipient,date:now()}));
  await f.day(3);assert.equal(f.ai.length,1);assert.equal(f.sent.length,0);
});

function futureFixture(t) {
  const f=fixture(t);
  const initial=Date.parse('2026-12-25T13:00:00Z');
  t.mock.method(Date,'now',()=>initial);
  t.mock.method(Math,'random',()=>0.1); // Future roll succeeds, existing rare sample does not.
  const original=globalThis.fetch;
  f.futureText='В 2040 году на это уже выделяют отдельную планету.';
  f.moderation={output:{type:'moderation_result',flagged:false}};
  t.mock.method(globalThis,'fetch',async(url,req)=>{
    const p=JSON.parse(req.body);
    if(url.includes('openai.com')&&p.instructions===FUTURE_PROMPT){
      f.ai.push(p);
      return Response.json({moderation:f.moderation,output:[{content:[{type:'output_text',text:f.futureText}]}]});
    }
    return original(url,req);
  });
  f.advance=seconds=>Date.now.mock.mockImplementation(()=>initial+seconds*1000);
  return f;
}

test('future character only samples plans, replies once to their message, shares rare cooldown',async t=>{
  const f=futureFixture(t);
  await onUpdate(f.env,f.update('Обычный разговор',{id:700}));
  await onUpdate(f.env,f.update('Давайте сделаем еще одну штуку',{id:701}));
  assert.equal(f.queue.length,1);
  assert.equal(f.queue[0].kind,'future');
  assert.equal(f.ai.length,0);
  await onUpdate(f.env,f.update('Надо срочно запустить другую штуку',{id:702}));
  await onUpdate(f.env,f.update('Давайте сделаем еще одну штуку',{id:701}));
  assert.equal(f.queue.length,1);
  await runJob(f.env,f.queue[0]);await runJob(f.env,f.queue[0]);
  assert.equal(f.ai.length,1);assert.equal(f.sent.length,1);
  assert.deepEqual(JSON.parse(f.ai[0].input),{text:'Давайте сделаем еще одну штуку'});
  assert.equal(f.ai[0].store,false);
  assert.equal(f.ai[0].moderation.model,'omni-moderation-latest');
  assert.match(f.sent[0].text,/^Человек из будущего\n\n/);
  assert.deepEqual(f.sent[0].reply_parameters,{message_id:701,allow_sending_without_reply:false});
  assert.equal(f.sent[0].chat_id,group);
  f.advance(2*86400-1);
  await onUpdate(f.env,f.update('Давайте сделаем другой проект',{id:703}));assert.equal(f.queue.length,1);
  f.advance(2*86400);
  await onUpdate(f.env,f.update('Давайте сделаем другой проект',{id:704}));assert.equal(f.queue.length,2);
});

test('future honor shared spacing, digest blackout and group binding; no trigger on commands, edits, stale or sensitive messages',async t=>{
  const f=futureFixture(t);
  const plan='Давайте сделаем новую вещь';
  await onUpdate(f.env,f.update(plan,{id:710,chat:'-1008'}));
  await onUpdate(f.env,f.update(plan,{id:711,edited:true}));
  await onUpdate(f.env,f.update(plan,{id:712,date:now()-121}));
  await onUpdate(f.env,f.update('Давайте сделаем пароль для проекта',{id:713}));
  await onUpdate(f.env,f.update('Давайте позвоним +1 234 567 8901',{id:720}));
  await onUpdate(f.env,f.update('Давайте secret key example',{id:721}));
  await onUpdate(f.env,f.update('Давайте заплатим 500 USD',{id:722}));
  const forwarded=f.update(plan,{id:714});forwarded.message.forward_origin={type:'user'};
  await onUpdate(f.env,forwarded);
  await onUpdate(f.env,f.update('/future',{id:715}));
  assert.equal(f.queue.length,0);assert.equal(f.ai.length,0);
  f.db.prepare('INSERT INTO throttles VALUES(?,?)').run(group+':rare_event',now());
  await onUpdate(f.env,f.update(plan,{id:716}));assert.equal(f.queue.length,0);
  f.advance(4*3600); // 20:00 MSK.
  await onUpdate(f.env,f.update(plan,{id:717}));assert.equal(f.queue.length,0);
  f.advance(4*3600+1800);
  await onUpdate(f.env,f.update(plan,{id:718}));assert.equal(f.queue.length,1);
});

test('future manual command replies to stored group message without random gate, but still shares cooldown',async t=>{
  const f=futureFixture(t);Math.random.mock.mockImplementation(()=>0.99);
  const target=f.update('Пять часов выбирали название',{id:730});
  await onUpdate(f.env,target);assert.equal(f.queue.length,0);
  const cmd=f.update('/future',{id:731});cmd.message.reply_to_message=target.message;
  await onUpdate(f.env,cmd);
  assert.equal(f.queue.length,1);assert.equal(f.queue[0].manual,true);
  await runJob(f.env,f.queue[0]);assert.equal(f.sent.at(-1).reply_parameters.message_id,730);
  const second=f.update('/future',{id:732});second.message.reply_to_message=target.message;
  await onUpdate(f.env,second);assert.equal(f.queue.length,1);
  f.advance(2*86400);
  const third=f.update('/future',{id:733});third.message.reply_to_message=target.message;
  await onUpdate(f.env,third);assert.equal(f.queue.length,2);
  assert.notEqual(f.queue[0].id,f.queue[1].id);
  await runJob(f.env,f.queue[1]);assert.equal(f.ai.length,2);
});

for(const mode of ['skip','flag','link','invalid-target','stale'])test('future stays silent on '+mode,async t=>{
  const f=futureFixture(t);await onUpdate(f.env,f.update('Давайте сделаем следующую вещь',{id:750}));
  const job=f.queue[0];assert.ok(job);
  if(mode==='skip')f.futureText='SKIP';
  if(mode==='flag')f.moderation.output.flagged=true;
  if(mode==='link')f.futureText='https://example.invalid';
  if(mode==='invalid-target')job.target='-1008';
  if(mode==='stale')f.advance(301);
  await runJob(f.env,job);
  assert.equal(f.sent.length,0);
  if(mode==='invalid-target'||mode==='stale')assert.equal(f.ai.length,0);
});

test('future releases only its own cooldown if another rare event wins reservation race',async t=>{
  const f=futureFixture(t);
  const original=f.env.DB.prepare;
  f.env.DB.prepare=sql=>sql.includes('excluded.at-1800')
    ?{bind:()=>({run:async()=>({meta:{changes:0}})})}:original(sql);
  await onUpdate(f.env,f.update('Давайте сделаем новую вещь',{id:760}));
  assert.equal(f.queue.length,0);
  assert.equal(f.db.prepare('SELECT at FROM throttles WHERE scope=?').get(group+':future_last'),undefined);
  f.env.DB.prepare=original;
  await onUpdate(f.env,f.update('Давайте сделаем другую вещь',{id:761}));assert.equal(f.queue.length,1);
});

test('future manual command accepts a saved photo caption',async t=>{
  const f=futureFixture(t);Math.random.mock.mockImplementation(()=>0.99);
  const target=f.update('',{id:770});delete target.message.text;target.message.caption='Вот наш гениальный план';
  await onUpdate(f.env,target);
  const cmd=f.update('/future',{id:771});cmd.message.reply_to_message=target.message;
  await onUpdate(f.env,cmd);assert.equal(f.queue.length,1);
  await runJob(f.env,f.queue[0]);assert.equal(f.sent[0].reply_parameters.message_id,770);
  assert.deepEqual(JSON.parse(f.ai[0].input),{text:'Вот наш гениальный план'});
});
