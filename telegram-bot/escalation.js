const permissions = Object.fromEntries([
  'can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos',
  'can_send_videos', 'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls',
  'can_send_other_messages', 'can_add_web_page_previews',
].map(key => [key, false]));

export async function confirmViolation({ state, api, chatId, entry, now }) {
  if (!entry.userId) return '';
  const chat = state.get(chatId);
  const previous = chat.censorViolations?.[entry.userId] ?? { count: 0, ids: [] };
  if (previous.ids.includes(entry.messageId)) return '';
  const count = previous.count + 1;
  await state.save(chatId, { ...chat, censorViolations: { ...chat.censorViolations,
    [entry.userId]: { count, ids: [...previous.ids.slice(-99), entry.messageId] },
  } });
  if (count === 1) return 'Нарушение 1 · предупреждение.';
  const seconds = count === 2 ? 600 : 86400;
  let result = 'Нарушение ' + count + ' · мут на ' + (count === 2 ? '10 минут' : '24 часа') + '.';
  try {
    const member = await api('getChatMember', { chat_id: chatId, user_id: entry.userId });
    if (['creator', 'administrator', 'left', 'kicked'].includes(member.status)) return result.replace(/мут на .*\./, 'мут не применен: участник недоступен или администратор.');
    const until = Math.floor(now() / 1000) + seconds;
    if (member.status === 'restricted' && (member.until_date === 0 || member.until_date >= until)) return 'Нарушение ' + count + ' · уже действует более длительное ограничение.';
    if (await api('restrictChatMember', { chat_id: chatId, user_id: entry.userId, until_date: until, permissions, use_independent_chat_permissions: true }) === false) throw new Error();
  } catch { result = 'Нарушение ' + count + ' · Telegram не подтвердил мут. Проверь право Ban Users.'; }
  if (count >= 4) result += '\nПовторные нарушения. Решение о бане за тобой: /ban ' + entry.userId;
  return result;
}
