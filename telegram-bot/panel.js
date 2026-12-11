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

export function showSettings(page, { chat, group, menu, button, toggle, status, selection, censorActive }) {
  const back = (action = 'home', title = 'К панели') => [button(title, action)];
  const form = (text, rows) => menu(text + (status ? '\n\n' + status : ''), rows);
  const title = group.title.trim();
  const wordCount = chat.blocklist?.length ?? 0;
  switch (page) {
    case 'home': {
      const active = [
        chat.locks?.forward ? 'удаляются все пересылки' : chat.locks?.forwardchannel ? 'удаляются пересылки из каналов' : '',
        chat.channelLinks ? 'удаляются ссылки на сторонние каналы' : '',
        chat.inviteLinks ? 'удаляются приглашения' : '',
        censorActive ? 'включен контекстный фильтр' : chat.profanity ? 'бот напоминает за мат' : '',
        wordCount ? 'слова и фразы · ' + wordStatus(chat).toLowerCase() : 'список запрещенных слов пуст',
        chat.floodLimit ? 'антифлуд · ' + chat.floodLimit + ' сообщ. / 10 с' : '',
      ].filter(Boolean);
      return form(`Управление группой «${title}» в личке.\n\nСейчас в чате\n${active.map((item) => '• ' + item).join('\n')}`, [
        [button('Правила модерации', 'rulesHub')],
        [button('Участники и жалобы', 'manual'), button('Журнал', 'journal')],
        [button('Настройки чата', 'chatSettings'), button('Проверка прав', 'check')],
      ]);
    }
    case 'rulesHub':
      return form('Правила модерации\n\nВ каждом правиле можно посмотреть, что делает бот, и изменить ответ в группе.', [
        [button('Слова и фразы · ' + wordStatus(chat).toLowerCase(), 'words')],
        [button('Контекстный фильтр', 'censorRule')],
        ...(!censorActive ? [[button('Мат · ' + enabled(chat.profanity), 'profanityRule')]] : []),
        [button('Пересылки и ссылки', 'linksMenu'), button('Причины удаления', 'notices')],
        [button('Антифлуд · ' + (chat.floodLimit ? `${chat.floodLimit}/10 с` : 'выкл.'), 'flood')],
        [button('Проверить на примере', 'simulate:rulesHub')], back(),
      ]);
    case 'censorRule':
      return form(`Контекстный фильтр · ${enabled(censorActive)}\n\nЯвная ругань из словаря → удаление и ответ в группе. Цитаты, замаскированная ругань и возможные оскорбления → сообщение остается, тебе приходит карточка с автором, временем и текстом.\n\nМодели на сервере проверяют текст, недавние реплики и кадры медиа. Спорные результаты остаются на проверке.\n\nПодтвержденные нарушения: 1 — предупреждение, 2 — мут на 10 минут, 3 и далее — на 24 часа. Бан только по твоему решению.`, [
        [toggle('Контекстный фильтр', censorActive, 'censor')],
        [button('Стартовый словарь', 'censorWords'), button('На проверке', 'censorQueue')],
        [button('Изменить ответ в группе', 'notice:censor')],
        [button('Проверить на примере', 'simulate:censorRule')],
        back('rulesHub', 'К правилам модерации'),
      ]);
    case 'chatSettings':
      return form('Настройки чата', [
        [button('Правила чата', 'rulesMenu'), button('Приветствие · ' + enabled(chat.welcomeEnabled), 'welcomeMenu')],
        [button('Резервная копия', 'backup')], back(),
      ]);
    case 'words': {
      const mode = wordMode(chat);
      const key = mode === 'delete' ? 'blocked' : 'phrase';
      const reason = mode === 'off' ? 'Фильтр выключен.' : noticeText(chat, key);
      return form(`Слова и фразы\n\nСписок · ${wordCount} из 30.\nДействие · ${wordModes[mode].toLowerCase()}.${wordCount ? '' : ' Добавь слова, чтобы правило начало работать.'}\n\nОтвет в группе · ${reason || 'без уведомления'}\n\nРогатик ищет целые слова и фразы, в том числе в подписи к медиа.`, [
        [button('Добавить слова и фразы', 'blockAdd')],
        [button('Посмотреть и изменить список', 'wordList')],
        ...Object.entries(wordModes).filter(([option]) => option !== mode).map(([option, label]) => [button(option === 'off' ? 'Выключить фильтр списка' : label, 'wordMode:' + option)]),
        [button('Изменить ответ в группе', 'notice:' + key)],
        [button('Проверить на примере', 'simulate:words')],
        back('rulesHub', 'К правилам модерации'),
      ]);
    }
    case 'profanityRule':
      return form(`Мат\n\nНапоминание в группе · ${enabled(chat.profanity)}.\n\nОтвет в группе · ${noticeText(chat, 'profanity') || 'без уведомления'}`, [
        [toggle('Напоминание за мат', chat.profanity, 'profanity')],
        [button('Изменить ответ в группе', 'notice:profanity')],
        [button('Проверить на примере', 'simulate:profanityRule')],
        back('rulesHub', 'К правилам модерации'),
      ]);
    case 'wordList':
      return form('Черный список · ' + wordCount + ' из 30\n\n' + (chat.blocklist?.map((entry) => '• ' + entry).join('\n') || 'Список пуст.'), [
        [button('Добавить', 'blockAdd'), ...(wordCount ? [button('Убрать из списка', 'blockRemove')] : [])],
        ...(wordCount ? [[button('Заменить весь список', 'blocklist')]] : []),
        back('words', 'К словам и фразам'),
      ]);
    case 'linksMenu':
      return form('Пересылки и ссылки', [
        [button('Пересылки', 'linkRule:forward')],
        [button('Ссылки на сторонние каналы', 'linkRule:channel')],
        [button('Приглашения в другие чаты', 'linkRule:invite')],
        back('rulesHub', 'К правилам модерации'),
      ]);
    case 'linkRule': {
      const exceptions = chat.allowedChannels?.map((name) => '@' + name).join(', ') || 'список пуст';
      const forward = chat.locks?.forward ? 'Удаляются все пересылки' :
        chat.locks?.forwardchannel ? 'Удаляются пересылки из каналов' : 'Пересылки разрешены';
      const rules = {
        forward: ['Пересылки', forward + '.', [
          [toggle('Удалять все пересылки', chat.locks?.forward, 'forwardAll')],
          ...(!chat.locks?.forward ? [[toggle('Удалять пересылки из каналов', chat.locks?.forwardchannel, 'forward')]] : []),
        ]],
        channel: ['Ссылки на сторонние каналы', chat.channelLinks ? 'Удалять сообщение.' : 'Ссылки разрешены.', [
          [toggle('Удалять ссылки на каналы', chat.channelLinks, 'links')],
        ]],
        invite: ['Приглашения в другие чаты', chat.inviteLinks ? 'Удалять сообщение.' : 'Приглашения разрешены.', [
          [toggle('Удалять приглашения в чаты', chat.inviteLinks, 'invites')],
        ]],
      };
      if (!Object.hasOwn(rules, selection ?? '')) return;
      const [name, action, rows] = rules[selection];
      const answer = noticeText(chat, selection);
      return form(`${name}\n\nДействие · ${action}${selection === 'invite' ? '' : '\nПривязанный канал разрешен. Исключения · ' + exceptions}\n\nОтвет после удаления · ${answer || 'без уведомления'}`, [
        ...rows,
        ...(selection === 'invite' ? [] : [[button('Изменить исключения', 'allow:' + selection)]]),
        [button('Изменить ответ в группе', 'notice:' + selection)],
        [button('Проверить на примере', 'simulate:' + selection)],
        back('linksMenu', 'К пересылкам и ссылкам'),
      ]);
    }
    case 'notices':
      return form('Причины удаления\n\nВыбери, что бот напишет участнику в группе после удаления. Бот упомянет автора, если Telegram показывает его. Сообщение бота удалится примерно через минуту. Один и тот же ответ одному участнику в этой теме отправляется не чаще раза в минуту.', [
        ...Object.entries(noticeDefinitions).filter(([, def]) => def.deleted).map(([key, def]) => [button(def.title + (noticeText(chat, key) === false ? ' · без ответа' : ''), 'notice:' + key)]),
        back(),
      ]);
    case 'notice': {
      if (!Object.hasOwn(noticeDefinitions, selection ?? '')) return;
      const def = noticeDefinitions[selection];
      const current = noticeText(chat, selection);
      const parent = selection === 'profanity' ? 'profanityRule' : def.deleted ? 'notices' : 'words';
      return form(`${def.deleted ? 'Причина удаления' : 'Текст напоминания'} · ${def.title}\n\n${current === false ? 'Бот ничего не пишет.' : (current === def.text ? 'Стандартный текст' : 'Твой текст') + '\n' + current}`, [
        [button('Изменить текст', 'noticeEdit:' + selection)],
        ...(current !== false ? [[button('Не отправлять уведомление', 'noticeMute:' + selection)]] : []),
        ...(current !== def.text ? [[button('Использовать стандартный текст', 'noticeReset:' + selection)]] : []),
        ...(selection === 'censor' ? [back('censorRule', 'К фильтру')] : []),
        ...(selection === 'blocked' ? [back('words', 'К словам и фразам')] : []),
        ...(['forward', 'channel', 'invite'].includes(selection) ? [back('linkRule:' + selection, 'К правилу')] : []),
        back(parent, parent === 'words' ? 'К словам и фразам' : parent === 'profanityRule' ? 'К настройке мата' : 'К причинам удаления'),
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
        [button('Сообщение после удаления', 'notice:flood')], back('rulesHub', 'К правилам модерации'),
      ]);
    case 'reportMenu':
      return form(`Жалобы участников · ${enabled(chat.reports)}\n\nУчастник отвечает /report на чужое сообщение в группе. Рогатик присылает тебе в личку ссылку на сообщение и причину, если она указана.`, [
        [toggle('Принимать жалобы', chat.reports, 'reports')], back('manual', 'К участникам'),
      ]);
    case 'manual':
      return form('Участники и жалобы\n\nЗдесь можно удалить сообщение по ссылке, выдать предупреждение, мут или бан, посмотреть и снять санкции. Действия выполняются из лички.', [
        [button('Удалить сообщение по ссылке', 'manualInput:del')],
        [button('Предупреждения', 'warningMenu'), button('Мут и бан', 'restrictionMenu')],
        [button('Жалобы · ' + enabled(chat.reports), 'reportMenu'), button('На проверке', 'censorQueue')],
        [button('Справка', 'help')], back(),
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
