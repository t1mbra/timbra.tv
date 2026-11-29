const profanity = /^(?:бл(?:я|е)(?:д(?:ь|и|ей|ям|ями|ях)|ть|т[ьъ]?)?|(?:за|на|по|про|до|вы|у|при|под|от|раз|пере|с)?(?:[её]б(?:ать|ан[\p{L}]*|ал[\p{L}]*|[еуё]т|у|[еуё]шь|[иу]сь|ля|ло|ли)|ху[йеяию][\p{L}]*|пизд[\p{L}]*))$/u;
const telegramNames = /^\/(?:s\/)?([a-z][a-z\d_]{3,31})(?:\/\d+){0,2}\/?$/i;
const specialPaths = new Set(['share', 'login', 'proxy', 'socks', 'addstickers', 'addemoji', 'joinchat', 'setlanguage', 'boost', 'contact', 'm']);

export function containsProfanity(text) {
  return (text?.toLowerCase().match(/[\p{L}]+/gu) ?? []).some((word) => profanity.test(word));
}

export function normalizePhrase(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function matchesBlocklist(text, list) {
  if (!list?.length || !text) return false;
  const normalized = ' ' + normalizePhrase(text) + ' ';
  return list.some((phrase) => normalized.includes(' ' + phrase + ' '));
}

function linkUrls(message) {
  const text = message.text ?? message.caption ?? '';
  const entities = message.entities ?? message.caption_entities ?? [];
  return entities.flatMap(({ type, offset, length, url }) => type === 'text_link' ? [url] :
    type === 'url' ? [text.slice(offset, offset + length)] : []).filter(Boolean);
}

export function hasInviteLink(message) {
  return linkUrls(message).some((raw) => /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)[\w-]+(?:[/?#]|$)/i.test(raw) || /^tg:\/\/join\?invite=[\w-]+(?:&|$)/i.test(raw));
}

export function telegramHandles(message) {
  const names = new Set();
  for (const raw of linkUrls(message)) {
    const url = URL.parse(raw.startsWith('http://') || raw.startsWith('https://') ? raw : 'https://' + raw);
    if (!url || !['t.me', 'telegram.me'].includes(url.hostname.toLowerCase())) continue;
    const name = telegramNames.exec(url.pathname)?.[1].toLowerCase();
    if (name && !specialPaths.has(name)) names.add(name);
  }
  return [...names];
}
