const historyLimit = 40;

export function durationSeconds(value) {
  const match = /^(\d{1,6})(m|h|d|w)$/.exec(value);
  if (!match) return;
  const seconds = Number(match[1]) * ({ m: 60, h: 3600, d: 86400, w: 604800 }[match[2]]);
  return seconds >= 60 && seconds <= 365 * 86400 ? seconds : undefined;
}

export async function recordEvent(state, chatId, now, text, rule) {
  try {
    const chat = state.get(chatId);
    await state.save(chatId, { ...chat, journal: [...(chat.journal ?? []).slice(1 - historyLimit), { at: now(), text, ...(rule && { rule }) }] });
  } catch (error) {
    console.warn('Не удалось записать событие модерации: ' + error.message);
  }
}

export function messageLink(group, messageId) {
  const path = group.username || (/^-100\d+$/.test(String(group.id)) ? 'c/' + String(group.id).slice(4) : '');
  return path ? `https://t.me/${path}/${messageId}` : '';
}

export function formatJournal(events) {
  if (!events?.length) return 'Журнал модерации пока пуст.';
  return 'Последние события · UTC\n\n' + events.slice(-10).reverse().map(({ at, text }) =>
    `${new Date(at).toISOString().slice(5, 16).replace('T', ' ')} · ${text}`).join('\n');
}

export async function runModerationAction(action, reply, success, failure) {
  try {
    if (await action() === false) return reply(failure);
  } catch (error) {
    console.warn('Команда модерации отклонена: ' + error.message);
    if (error.code === 429) return reply('Telegram ограничил частоту запросов. Попробуй чуть позже.');
    return reply(failure);
  }
  return reply(success);
}
