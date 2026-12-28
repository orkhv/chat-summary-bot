import {excludeDigests} from './summary-input.js';
import {HOST_PROMPT} from '../prompts/host.js';

export function reaction(text) {
  if (/^(спасибо|благодарю|спасибки)[! .❤️]*$/iu.test(text)) return '❤';
  if (/^(ура+|получилось|мы сделали это)[! .🎉]*$/iu.test(text)) return '🎉';
  return '';
}

export function addressed(message, username) {
  if (!username || !message.text || message.text.trimStart().startsWith('/')) return false;
  const author = message.reply_to_message?.from;
  if (author?.is_bot && author.username?.toLowerCase() === username) return true;
  return message.entities?.some(({type, offset, length}) =>
    type === 'mention' && message.text.slice(offset, offset + length).toLowerCase() === '@' + username
  ) ?? false;
}

export async function hostReply(env, job, summarize) {
  // Queue only the message ID. Never quote a forwarded reply from outside the group.
  const {results} = await env.DB.prepare(`
    SELECT message_id,author,body FROM messages
    WHERE chat_id=? AND message_id<=? AND sent_at BETWEEN ? AND ?
    ORDER BY message_id DESC LIMIT 9
  `).bind(job.group, job.messageId, job.end - 1800, job.end).all();
  if (results[0]?.message_id !== job.messageId) return {empty:true};
  const [question, ...history] = results.map(row => ({author:row.author, text:row.body.slice(0,400)}));
  const input = JSON.stringify({history:history.reverse(), question});
  const reply = await summarize(env, input, HOST_PROMPT, undefined, 256);
  return {text:Array.from(reply).slice(0,400).join('')};
}

export async function weeklyStats(env, job) {
  const {total, replies, days} = await env.DB.prepare(`
    SELECT count(*) total, count(reply_to) replies,
           count(DISTINCT CAST((sent_at-?)/86400 AS INTEGER)) days
    FROM messages WHERE chat_id=? AND sent_at>=? AND sent_at<? AND ${excludeDigests}
  `).bind(job.end - 7*86400, job.group, job.end - 7*86400, job.end).first();
  const plural=(n,one,few,many)=>n%100>=11&&n%100<=14?many:n%10===1?one:n%10>=2&&n%10<=4?few:many;
  return `${total} ${plural(total,'сообщение','сообщения','сообщений')} · ${replies} ${plural(replies,'ответ','ответа','ответов')} · ${days}/7 активных суток`;
}

// Telegram requires a new upload for setChatPhoto, even for an existing Telegram photo.
export async function uploadPhoto(env, file) {
  const limit=2_000_000;
  const expected=file.file_size;
  if (!/^photos\/[\w-]+\.jpg$/.test(file.file_path) || (expected!==undefined &&
      (!Number.isSafeInteger(expected) || expected<=0 || expected>limit)))
    throw new Error('Unsupported chat photo');
  const token=env.TELEGRAM_BOT_TOKEN;
  const response=await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`,
    {redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok || !response.body)throw new Error('Photo download failed');
  // Telegram may omit file_size. Bound the stream even if metadata is wrong.
  const reader=response.body.getReader(), chunks=[];
  let size=0;
  while(true){
    const {done,value}=await reader.read();
    if(done)break;
    size+=value.byteLength;
    if(size>(expected??limit)){
      await reader.cancel();
      throw new Error('Photo too large');
    }
    chunks.push(value);
  }
  if(!size || (expected!==undefined && size!==expected))throw new Error('Unexpected photo size');
  const photo=new Blob(chunks,{type:'image/jpeg'});
  const body=new FormData();
  body.set('chat_id',String(env.GROUP_CHAT_ID));
  body.set('photo',photo,'chat.jpg');
  const result=await fetch(`https://api.telegram.org/bot${token}/setChatPhoto`,
    {method:'POST',body,redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!result.ok || !(await result.json()).ok)throw new Error('Chat photo update failed');
}
