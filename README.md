# Chat Summary Bot

Telegram-бот для дружеской группы. Пересказывает разговоры, вспоминает шутки и напоминает, о чём договорились.

- `/summary` — обзор за сутки в группе или в личке назначенного участника. Повторить можно через 10 минут.
- В 20:00 МСК — ежедневный дайджест по подписке. В личке работают `/start` и `/stop`, в группе для администраторов — `/daily_on` и `/daily_off`.
- По воскресеньям в 12:00 МСК — «Ранее в нашем сериале» с шуточным прогнозом. Если за период никто не писал, бот пропускает рассылку.

Промпты: [ежедневный](prompts/daily.js) и [воскресный](prompts/weekly.js). [Реплики бота](prompts/replies.js).

## Quiet host (opt-in)

A group admin can use `/host_on` and `/host_off` in the configured group. Set
`BOT_USERNAME` to the bot's Telegram username for direct replies. The default is off.
Existing subscriptions, the seven-day history window and the ten-minute
`/summary` cooldown stay in place.

- With the host on, mention the bot in text or reply to its message for a short
  answer. Only Telegram mention entities count. Plain username text, including
  code snippets, stays silent. Use `/summary` for the digest. The group gets one host request per
  five minutes. Extra requests are silently skipped. Each attempt uses up to
  eight preceding messages from the last 30 minutes plus the question, each
  clipped to 400 characters, with a 256-token output budget. Context is group-wide.
- A few standalone Russian thanks and celebrations can earn a reaction at most
  once every six hours. Ordinary conversation makes no host model calls.
- Digests adopt the host's voice. Sunday's existing post includes counts for
  stored messages, replies and active noon-to-noon periods, plus an optional
  playful award. No additional scheduled posts or model calls are needed.

Group changes require explicit admin commands while the host is on. Both the
sender and the bot need the corresponding Telegram permission. Model output
cannot perform these actions.

| Command | Action | Permission |
| --- | --- | --- |
| `/host_tag Шеф` as a reply | Tag a regular member. Omit the tag to clear it. Use up to 16 letters, digits, spaces or hyphens. | Manage tags |
| `/host_title Новый сезон` | Replace the group title | Change group info |
| Photo with caption `/host_photo` | Replace the group photo with a Telegram JPEG up to 2 MB | Change group info |

Turning the host off stops new host interactions. It does not undo previously
applied Telegram changes. Restore those with the corresponding commands or
Telegram's own controls.

Отдельный персонаж [Анальный каратель](prompts/punisher.js) не зависит от режима тамады. При активности чата иногда отвечает на абсурдную реплику после случайной паузы в 1–3 дня; команды вызова нет.
По будням между 16:00 и 22:00 МСК (кроме 19:30–20:30) бот иногда проводит шуточный ритуал призыва назначенного участника, если тот давно молчит, не чаще раза в неделю. Событие запускается активностью чата, а [новая реплика](prompts/summon.js) генерируется только после срабатывания, без передачи переписки или имени.
