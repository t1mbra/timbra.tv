import { noticeDefinitions, noticeMaxLength, noticeText } from './notices.js';

const enabled = (value) => value ? 'вкл.' : 'выкл.';
const wordModes = { off: 'Выключен', remind: 'Напоминать в чате', delete: 'Удалять сообщение' };
const wordMode = (settings) => settings.blockPaused ? 'off' : settings.blockDelete ? 'delete' : 'remind';
const wordStatus = (settings) => settings.blocklist?.length ? wordModes[wordMode(settings)] : 'список пуст';
const shown = (text, empty) => text?.slice(0, 3400) || empty;

export function wordModePatch(mode) {
  if (!Object.hasOwn(wordModes, mode)) return;
  return { blockPaused: mode === 'off', ...(mode !== 'off' && { blockDelete: mode === 'delete' }) };
}

export function showSettings(page, { chat, group, menu, button, toggle, status, selection }) {
  const back = (action = 'home', title = 'К панели') => [button(title, action)];
  const form = (text, rows) => menu(text + (status ? '\n\n' + status : ''), rows);
  const title = group.title.trim();
  const wordCount = chat.blocklist?.length ?? 0;
  switch (page) {
    case 'home':
      return form(`Управление группой «${title}» в личке.\n\nВыбери, что настроить. Участники группы эту панель не видят.`, [
        [button('Слова и фразы · ' + wordStatus(chat).toLowerCase(), 'words')],
        [button('Пересылки и ссылки', 'linksMenu'), button('Причины удаления', 'notices')],
        [button('Антифлуд · ' + (chat.floodLimit ? `${chat.floodLimit}/10 с` : 'выкл.'), 'flood'), button('Жалобы · ' + enabled(chat.reports), 'reportMenu')],
        [button('Правила чата', 'rulesMenu'), button('Приветствие · ' + enabled(chat.welcomeEnabled), 'welcomeMenu')],
        [button('Ручная модерация', 'manual'), button('Журнал', 'journal')],
        [button('Резервная копия', 'backup'), button('Проверка прав', 'check')],
      ]);
    case 'words':
      return form(`Слова и фразы\n\nЧерный список: ${wordCount} из 30.\nРежим: ${wordModes[wordMode(chat)].toLowerCase()}.${wordCount ? '' : ' Фильтр начнет работать после добавления слов.'}\nВстроенное напоминание за мат: ${enabled(chat.profanity)}.\n\nЧерный список ищет слова и фразы целиком, в том числе в подписи к медиа. Мат можно обрабатывать отдельно от своего списка.`, [
        [button('Добавить слова и фразы', 'blockAdd')],
        [button('Посмотреть и изменить список', 'wordList')],
        ...Object.entries(wordModes).filter(([mode]) => mode !== wordMode(chat)).map(([mode, label]) => [button(mode === 'off' ? 'Выключить фильтр списка' : label, 'wordMode:' + mode)]),
        [button('Причина удаления за слово', 'notice:blocked')],
        [button('Текст напоминания за совпадение', 'notice:phrase')],
        [toggle('Напоминание за мат', chat.profanity, 'profanity'), button('Текст напоминания', 'notice:profanity')],
        back(),
      ]);
    case 'wordList':
      return form('Черный список · ' + wordCount + ' из 30\n\n' + (chat.blocklist?.map((entry) => '• ' + entry).join('\n') || 'Список пуст.'), [
        [button('Добавить', 'blockAdd'), ...(wordCount ? [button('Убрать из списка', 'blockRemove')] : [])],
        ...(wordCount ? [[button('Заменить весь список', 'blocklist')]] : []),
        back('words', 'К словам и фразам'),
      ]);
    case 'linksMenu':
      return form('Пересылки и ссылки\n\nВключенный фильтр удаляет подходящие сообщения обычных участников. Привязанный канал и каналы из исключений разрешены.', [
        [toggle('Удалять все пересылки', chat.locks?.forward, 'forwardAll')],
        [chat.locks?.forward ? button('Пересылки из каналов тоже удаляются', 'linksMenu') : toggle('Удалять пересылки из каналов', chat.locks?.forwardchannel, 'forward')],
        [toggle('Удалять ссылки на каналы', chat.channelLinks, 'links')],
        [toggle('Удалять приглашения в чаты', chat.inviteLinks, 'invites')],
        [button('Исключения для каналов', 'allow'), button('Причины удаления', 'notices')],
        back(),
      ]);
    case 'notices':
      return form('Причины удаления\n\nВыбери, что бот напишет участнику в группе после удаления. Бот упомянет автора, если Telegram показывает его. Сообщение бота удалится примерно через минуту. Один и тот же ответ одному участнику в этой теме отправляется не чаще раза в минуту.', [
        ...Object.entries(noticeDefinitions).filter(([, def]) => def.deleted).map(([key, def]) => [button(def.title + (noticeText(chat, key) === false ? ' · без ответа' : ''), 'notice:' + key)]),
        back(),
      ]);
    case 'notice': {
      if (!Object.hasOwn(noticeDefinitions, selection ?? '')) return;
      const def = noticeDefinitions[selection];
      const current = noticeText(chat, selection);
      const parent = def.deleted ? 'notices' : 'words';
      return form(`${def.deleted ? 'Причина удаления' : 'Текст напоминания'} · ${def.title}\n\n${current === false ? 'Бот ничего не пишет.' : (current === def.text ? 'Стандартный текст' : 'Твой текст') + '\n' + current}`, [
        [button('Изменить текст', 'noticeEdit:' + selection)],
        ...(current !== false ? [[button('Не отправлять уведомление', 'noticeMute:' + selection)]] : []),
        ...(current !== def.text ? [[button('Использовать стандартный текст', 'noticeReset:' + selection)]] : []),
        ...(selection === 'blocked' ? [back('words', 'К словам и фразам')] : []),
        back(parent, parent === 'words' ? 'К словам и фразам' : 'К причинам удаления'),
      ]);
    }
    case 'rulesMenu':
      return form('Правила чата\n\n' + shown(chat.rules, 'Правила пока не заданы. Участники могут посмотреть их командой /rules.'), [
        [button(chat.rules ? 'Изменить правила' : 'Задать правила', 'rules')],
        ...(chat.rules ? [[button('Очистить правила', 'rulesClear')]] : []), back(),
      ]);
    case 'welcomeMenu':
      return form(`Приветствие новых участников · ${enabled(chat.welcomeEnabled)}\n\n` + shown(chat.welcome, 'Текст пока не задан. Бот отправляет его в группу при вступлении нового участника.'), [
        [button(chat.welcome ? 'Изменить текст' : 'Задать текст', 'welcomeText')],
        ...(chat.welcome ? [[toggle('Отправлять приветствие', chat.welcomeEnabled, 'welcome')]] : []), back(),
      ]);
    case 'flood':
      return form('Антифлуд\n\n' + (chat.floodLimit ? `Один участник может отправить ${chat.floodLimit} сообщ. за 10 секунд. Сообщения сверх лимита удаляются.` : 'Выключен. Включится, когда ты задашь лимит от 3 до 50 сообщений за 10 секунд.'), [
        [button(chat.floodLimit ? 'Изменить лимит' : 'Задать лимит', 'floodEdit')],
        ...(chat.floodLimit ? [[button('Выключить антифлуд', 'floodOff')]] : []),
        [button('Сообщение после удаления', 'notice:flood')], back(),
      ]);
    case 'reportMenu':
      return form(`Жалобы участников · ${enabled(chat.reports)}\n\nУчастник отвечает /report на чужое сообщение в группе. Рогатик присылает тебе в личку ссылку на сообщение и причину, если она указана.`, [
        [toggle('Принимать жалобы', chat.reports, 'reports')], back(),
      ]);
    case 'manual':
      return form('Ручная модерация\n\nЗдесь можно удалить сообщение по ссылке, выдать предупреждение, мут или бан, посмотреть и снять санкции. Действия выполняются из лички.', [
        [button('Удалить сообщение по ссылке', 'manualInput:del')],
        [button('Предупреждения', 'warningMenu'), button('Мут и бан', 'restrictionMenu')],
        [button('Справка по командам', 'help')], back(),
      ]);
    case 'warningMenu':
      return form('Предупреждения\n\n' + (chat.warnLimit ? `Лимит: ${chat.warnLimit}. ${chat.warnMuteSeconds ? `По достижении лимита бот ограничит отправку сообщений на ${chat.warnMuteSeconds / 60} мин.` : 'Бот сообщит о достижении лимита.'}` : 'Лимит выключен. Предупреждения считаются без автоматических санкций.'), [
        [button('Выдать', 'manualInput:warn'), button('Посмотреть', 'manualInput:warns')],
        [button('Снять последнее', 'manualInput:unwarn'), button('Сбросить все', 'manualInput:resetwarn')],
        [button('Настроить лимит', 'warnLimit')],
        back('manual', 'К ручной модерации'),
      ]);
    case 'restrictionMenu':
      return form('Мут и бан\n\nМут запрещает писать. Бан исключает из чата и запрещает вернуться. Для временного ограничения укажи срок, например 10m, 2h или 3d.', [
        [button('Выдать мут', 'manualInput:mute'), button('Снять мут', 'manualInput:unmute')],
        [button('Забанить', 'manualInput:ban'), button('Снять бан', 'manualInput:unban')],
        back('manual', 'К ручной модерации'),
      ]);
  }
}

export function noticePrompt(key) {
  return `Новый текст · ${noticeDefinitions[key].title}\n\nПришли одним сообщением до ${noticeMaxLength} символов. Я покажу, как он будет выглядеть. Имя автора добавлю автоматически.`;
}
