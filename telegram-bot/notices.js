export const noticeDefinitions = {
  censor: { title: 'Контекстный фильтр', text: 'Сообщение удалено за явную грубую лексику. Можешь переформулировать без ругани 🐐', deleted: true },
  blocked: { title: 'Запрещенное слово или фраза', text: 'Сообщение удалено из-за запрещенного слова или фразы. Можешь отправить его снова без них.', deleted: true },
  channel: { title: 'Ссылка на сторонний канал', text: 'Сообщение удалено из-за ссылки на сторонний канал. Можешь отправить текст еще раз без ссылки.', deleted: true },
  forward: { title: 'Пересылка', text: 'Пересылка удалена: в чате ограничены пересылки.', deleted: true },
  invite: { title: 'Приглашение в другой чат', text: 'Сообщение удалено из-за приглашения в другой чат.', deleted: true },
  flood: { title: 'Слишком много сообщений', text: 'Сообщение удалено из-за лимита частоты. Подожди немного и попробуй снова.', deleted: true, silent: true },
  phrase: { title: 'Запрещенные слова и фразы', text: 'В чате действует фильтр фраз. Можешь переформулировать сообщение?' },
  profanity: { title: 'Мат', text: 'У нас общаются без мата 🐐 Можешь переформулировать сообщение?' },
};

export const noticeMaxLength = 400;

export function noticeText(chat, key) {
  const definition = noticeDefinitions[key];
  return chat.notices?.[key] ?? (definition.silent ? false : definition.text);
}
