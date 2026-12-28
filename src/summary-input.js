// A digest copied or forwarded into the chat is not a new account of its events.
// Filter before LIMIT / weekly sampling; keep the original message rows intact.
const DIGEST_HEADINGS = ['Саммари за 24 часа', 'Ранее в нашем сериале…', 'Ранее в нашем сериале...', '🗞 Воскресный дайджест', 'Воскресный дайджест'];
export const excludeDigests = DIGEST_HEADINGS.map(title => `body NOT LIKE '${title}' || char(10) || '%'`).join(' AND ');

export function forwardedOwnBot(message, username) {
  const sender=message.forward_origin?.sender_user;
  return !!username && sender?.is_bot===true && sender.username?.toLowerCase()===username;
}
