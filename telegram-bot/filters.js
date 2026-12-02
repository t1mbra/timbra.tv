const profanity = /^(?:бл(?:я|е)(?:д(?:ь|и|ей|ям|ями|ях)|ть|т[ьъ]?)?|(?:за|на|по|про|до|вы|у|при|под|от|раз|пере|с)?(?:[её]б(?:ать|ан[\p{L}]*|ал[\p{L}]*|[еуё]т|у|[еуё]шь|[иу]сь|ля|ло|ли)|ху[йеяию][\p{L}]*|пизд[\p{L}]*))$/u;
const telegramNames = /^\/(?:s\/)?([a-z][a-z\d_]{3,31})(?:\/\d+){0,2}\/?$/i;
const specialPaths = new Set(['share', 'login', 'proxy', 'socks', 'addstickers', 'addemoji', 'joinchat', 'setlanguage', 'boost', 'contact', 'm']);

function containsProfanity(text) {
  return (text?.toLowerCase().match(/[\p{L}]+/gu) ?? []).some((word) => profanity.test(word));
}

export function normalizePhrase(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function matchesBlocklist(text, list) {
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

function hasInviteLink(message) {
  return linkUrls(message).some((raw) => /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)[\w-]+(?:[/?#]|$)/i.test(raw) || /^tg:\/\/join\?invite=[\w-]+(?:&|$)/i.test(raw));
}

function telegramHandles(message) {
  const names = new Set();
  for (const raw of linkUrls(message)) {
    const url = URL.parse(raw.startsWith('http://') || raw.startsWith('https://') ? raw : 'https://' + raw);
    if (!url || !['t.me', 'telegram.me'].includes(url.hostname.toLowerCase())) continue;
    const name = telegramNames.exec(url.pathname)?.[1].toLowerCase();
    if (name && !specialPaths.has(name)) names.add(name);
  }
  return [...names];
}

export function createContentFilter(api, now) {
  const channelCache = new Map();

  async function outsideChannel(message, group, chat, diagnostic) {
    for (const name of telegramHandles(message)) {
      if (name === group.username?.toLowerCase() || chat.allowedChannels?.includes(name)) {
        if (diagnostic) diagnostic.exception = 'Ссылка ведет в этот чат или на канал из исключений.';
        continue;
      }
      let cached = channelCache.get(name);
      if (!cached || cached.expires <= now()) {
        try {
          const target = await api('getChat', { chat_id: '@' + name });
          cached = { target, expires: now() + 300_000 };
          if (channelCache.size >= 128) channelCache.clear();
          channelCache.set(name, cached);
        } catch (error) {
          if (diagnostic) diagnostic.unverified = true;
          if (error.code !== 400) console.warn('Не удалось проверить канал: ' + error.message);
          continue;
        }
      }
      if (cached.target.type === 'channel' && cached.target.id !== group.linked_chat_id) return true;
      if (diagnostic && cached.target.id === group.linked_chat_id) diagnostic.exception = 'Ссылка ведет на привязанный канал группы.';
    }
    return false;
  }

  return async function evaluateContent(message, group, chat, { edited, report, diagnostic, skipProfanity } = {}) {
    const forwarded = message.forward_origin;
    const channel = forwarded?.type === 'channel' && forwarded.chat;
    const linked = Boolean(channel && group.linked_chat_id && channel.id === group.linked_chat_id);
    const allowed = Boolean(channel && chat.allowedChannels?.includes(channel.username?.toLowerCase()));
    const locked = forwarded && (chat.locks?.forward || forwarded.type === 'channel' && chat.locks?.forwardchannel);
    if (locked && !linked && !allowed) return 'forward';
    if (diagnostic && locked && (linked || allowed)) diagnostic.exception = linked
      ? 'Пересылка из привязанного канала группы разрешена.'
      : 'Канал, откуда переслан пост, есть в списке исключений.';
    if (chat.inviteLinks && hasInviteLink(message)) return 'invite';
    if (chat.channelLinks && await outsideChannel(message, group, chat, diagnostic)) return 'channel';
    if (report) return;
    const content = message.text ?? message.caption;
    const blocked = !chat.blockPaused && matchesBlocklist(content, chat.blocklist);
    if (blocked && chat.blockDelete) return 'blocked';
    if (!edited && blocked) return 'phrase';
    if (!edited && !skipProfanity && chat.profanity && containsProfanity(content)) return 'profanity';
  };
}
