import { normalizePhrase } from './filters.js';

export const defaultCensorWords = [
  'блять', 'блядь', 'бля', 'ебать', 'ебаный', 'ебаная', 'заебал', 'заебала',
  'нахуй', 'пошел нахуй', 'пошла нахуй', 'хуй', 'хуевый', 'хуево', 'похуй',
  'пизда', 'пиздец', 'пиздеть', 'распиздяй', 'долбоеб',
];
const normalized = (text) => normalizePhrase(text.replace(/[ёЁ]/g, 'е'));
const dictionary = defaultCensorWords.map(normalized);
const quotedOrExplained = /[«»"“”„‘’`]|(?:^|\s)(?:цитата|цитирую|дословно|написал[аи]?|ответил[аи]?|слово|ругательство)(?=\s|$)/u;
const addressedInsult = /(?:^|\s)(?:ты|вы|твой|твоя|ваш|ваша)\s+(?:(?:просто|реально|конченый|полный|полная|тупой|тупая|совсем|такой|такая)\s+){0,3}(?:мудак|мразь|идиот\p{L}*|дебил\p{L}*|дурак|дура|тварь|тупица|ничтожество|урод\p{L}*|ублюд\p{L}*|говно|падаль)(?=\s|$)/u;
const hostilePhrase = /(?:^|\s)(?:закрой (?:рот|пасть)|завали (?:рот|пасть)|иди (?:к черту|подальше|в жопу|на хер)|пош(?:ел|ла|ли) (?:к черту|в жопу|на хер)|сдохни|чтоб ты сдох(?:ла)?)(?=\s|$)/u;
const coarsePhrase = /(?:^|\s)(?:какого хрена|какого черта|какого хера|к чертовой матери|на кой хрен|что за хрень)(?=\s|$)/u;
const quoteTypes = new Set(['blockquote', 'expandable_blockquote', 'code', 'pre']);
const maskedSwearing = /(?:^|[^\p{L}\p{N}])(?:бл[*•_]+(?:ть|дь|я)|п[*•_]+здец|х[*•_]+й|нах[\s*•_]+уй|долбо[*•_]+б|нах[*•_]+й)(?=$|[^\p{L}\p{N}])/iu;

export function assessLanguage(message, customMatch) {
  const text = message.text ?? message.caption;
  if (!text?.trim()) return;
  const phrase = normalized(text);
  const padded = ' ' + phrase + ' ';
  const match = dictionary.find((word) => padded.includes(' ' + word + ' '));
  const hasContext = message.forward_origin || message.quote?.text ||
    message.entities?.some(({ type }) => quoteTypes.has(type)) ||
    message.caption_entities?.some(({ type }) => quoteTypes.has(type)) ||
    quotedOrExplained.test(text) || quotedOrExplained.test(phrase) ||
    /(?:^|\s)(?:не|нельзя|без|запрещено|запрещено писать)\s+(?:ругайся|ругаться|ругаемся|матерись|материться|писать|говори|говорить|используй|использовать)(?=\s|$)/u.test(phrase);
  if (match || customMatch) {
    if (hasContext) return { review: true, reason: 'Слово из словаря или списка в цитате, пересылке или объяснении' };
    if (match) return { review: false, reason: 'Явное ругательство из словаря: ' + match };
    return customMatch === 'blocked'
      ? { review: false, reason: 'Совпадение с твоим списком запрещенных слов и фраз' }
      : { review: true, reason: 'Совпадение с твоим списком слов и фраз в режиме напоминания' };
  }
  if (maskedSwearing.test(text)) return { review: true, reason: 'Похоже на замаскированное ругательство' };
  if (coarsePhrase.test(phrase)) return { review: true, reason: 'Грубое выражение, нужен контекст' };
  if (addressedInsult.test(phrase) || hostilePhrase.test(phrase)) {
    return { review: true, reason: 'Возможное оскорбление или грубое обращение' };
  }
}

export function recordCensorCase(message, assessment, updateId, now) {
  const from = message.sender_chat ?? message.from;
  const name = from?.title || [from?.first_name, from?.last_name].filter(Boolean).join(' ') || 'Автор скрыт';
  const date = new Date((message.edit_date ?? message.date) * 1000);
  return {
    id: String(updateId), messageId: message.message_id,
    author: name + (from?.username ? ' (@' + from.username + ')' : '') + (from?.id ? ' · ID ' + from.id : ''),
    at: Number.isFinite(date.getTime()) ? date.toISOString() : new Date(now()).toISOString(),
    userId: message.from?.is_bot || message.sender_chat ? undefined : message.from?.id,
    text: message.text ?? message.caption ?? '[Медиа без подписи]', reason: assessment.reason,
    status: 'review',
  };
}

export function describeCensorCase(entry, heading) {
  return `${heading}\n\nАвтор: ${entry.author}\nКогда: ${entry.at.replace('T', ' ').slice(0, 19)} UTC\nПричина: ${entry.reason}`;
}
