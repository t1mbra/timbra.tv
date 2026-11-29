import { containsProfanity, telegramHandles, hasInviteLink, matchesBlocklist, normalizePhrase } from './filters.js';
import { durationSeconds, formatJournal, messageLink, recordEvent } from './policy.js';
import { backupSummary, exportSettings, parseSettings } from './backup.js';

export const commands = Object.entries({
  help: 'Команды Рогатика',
  rules: 'Показать правила чата',
  setrules: 'Задать правила чата',
  setwelcome: 'Задать текст приветствия',
  welcome: 'Включить или выключить приветствие',
  lock: 'Включить фильтр пересылок',
  unlock: 'Выключить фильтр пересылок',
  locks: 'Показать состояние фильтров',
  setflood: 'Задать лимит сообщений за 10 секунд',
  del: 'Удалить сообщение по ответу',
  warn: 'Выдать предупреждение по ответу',
  warns: 'Показать число предупреждений по ответу',
  unwarn: 'Снять одно предупреждение по ответу',
  resetwarn: 'Снять все предупреждения по ответу',
  setwarnlimit: 'Задать лимит предупреждений и срок автоматического мута',
  ban: 'Забанить участника по ответу',
  unban: 'Разбанить участника по ответу или ID',
  mute: 'Ограничить отправку сообщений по ответу',
  unmute: 'Снять ограничение по ответу или ID',
  report: 'Сообщить модерации о сообщении, ответив на него',
  journal: 'Открыть журнал модерации в личке',
  export: 'Скачать копию настроек группы',
  import: 'Восстановить настройки из файла Рогатика',
}).map(([command, description]) => ({ command, description }));

const publicCommands = new Set(['help', 'rules', 'locks', 'report']);
const targetCommands = new Set(['warn', 'warns', 'unwarn', 'resetwarn', 'ban', 'unban', 'mute', 'unmute']);
const unlockById = new Set(['unban', 'unmute']);
const sendPermissions = [
  'can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos',
  'can_send_videos', 'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls',
  'can_send_other_messages', 'can_add_web_page_previews',
];
const liftPermissions = [
  ...sendPermissions, 'can_react_to_messages', 'can_edit_tag', 'can_change_info',
  'can_invite_users', 'can_pin_messages', 'can_manage_topics',
];
const floodWindow = 10_000;
const groupTypes = new Set(['group', 'supergroup']);
const panelActions = new Set(['home', 'help', 'forward', 'forwardAll', 'profanity', 'links', 'rules', 'welcomeText', 'welcome', 'flood', 'allow', 'more', 'blocklist', 'blockDelete', 'invites', 'reports', 'journal', 'warnLimit', 'backup', 'export', 'import']);
const toggleActions = new Set(['forward', 'forwardAll', 'profanity', 'links', 'welcome', 'blockDelete', 'invites', 'reports']);
const toggleLabels = {
  forward: 'Пересылки из каналов', forwardAll: 'Все пересылки', profanity: 'Напоминания за мат',
  links: 'Фильтр ссылок на каналы', welcome: 'Приветствие', blockDelete: 'Удаление запрещенных фраз',
  invites: 'Фильтр приглашений', reports: 'Жалобы участников',
};

export const groupCommands = commands.filter(({ command }) => publicCommands.has(command));

function parseMessageLink(input) {
  const url = URL.parse(input);
  if (!url || url.origin !== 'https://t.me' || url.username || url.password) return;
  const path = /^\/(?:c\/(\d+)|([a-z\d_]+))\/(?:\d+\/)?([1-9]\d*)\/?$/i.exec(url.pathname);
  if (!path || url.searchParams.getAll('comment').length > 1) return;
  const comment = url.searchParams.get('comment');
  if (comment !== null && !/^[1-9]\d*$/.test(comment)) return;
  const messageId = Number(comment ?? path[3]);
  if (!Number.isSafeInteger(messageId)) return;
  return { peer: path[1] ? '-100' + path[1] : '@' + path[2].toLowerCase(), messageId, isComment: comment !== null };
}

function messageMatchesChat(peer, chat) {
  return peer === String(chat.id) || peer === '@' + chat.username?.toLowerCase();
}

async function confirmAction(action, reply, success, failure, invalid = failure) {
  try {
    if (await action() === false) return reply(invalid);
  } catch (error) {
    console.warn('Команда модерации отклонена: ' + error.message);
    if (error.code === 429) return reply('Telegram ограничил частоту запросов. Попробуй чуть позже.');
    return reply(failure);
  }
  return reply(success);
}

export function createModerator({ api, state, bot, privateGroup, privateOwnerId, readBackup, now = Date.now }) {
  const flood = new Map();
  let lastSweep = 0;
  let groupCache;
  let textPrompt;
  let pendingBan;
  const channelCache = new Map();
  const lastNotice = new Map();
  const lastReport = new Map();

  async function outsideChannel(message, group, chat) {
    for (const name of telegramHandles(message)) {
      if (name === group.username?.toLowerCase() || chat.allowedChannels?.includes(name)) continue;
      let cached = channelCache.get(name);
      if (!cached || cached.expires <= now()) {
        try {
          const target = await api('getChat', { chat_id: '@' + name });
          cached = { target, expires: now() + 300_000 };
          if (channelCache.size >= 128) channelCache.clear();
          channelCache.set(name, cached);
        } catch (error) {
          if (error.code !== 400) console.warn('Не удалось проверить канал: ' + error.message);
          continue;
        }
      }
      if (cached.target.type === 'channel' && cached.target.id !== group.linked_chat_id) return true;
    }
    return false;
  }

  async function getPrivateGroup() {
    if (privateOwnerId && groupCache?.expires > now()) return groupCache.group;
    const group = await api('getChat', { chat_id: privateGroup });
    if (privateOwnerId && groupTypes.has(group.type)) groupCache = { group, expires: now() + 60_000 };
    return group;
  }

  async function isAdmin(chatId, userId) {
    const member = await api('getChatMember', { chat_id: chatId, user_id: userId });
    return ['creator', 'administrator'].includes(member.status);
  }

  function isFlooding(chatId, userId, limit) {
    const time = now();
    if (time - lastSweep >= floodWindow) {
      lastSweep = time;
      for (const [key, times] of flood) {
        if (time - times.at(-1) >= floodWindow) flood.delete(key);
      }
    }
    const key = chatId + ':' + userId;
    const times = (flood.get(key) ?? []).filter((sent) => time - sent < floodWindow);
    if (times.length >= limit) return true;
    times.push(time);
    flood.set(key, times);
    return false;
  }

  async function moderateUser(command, args, updateId, message, group, chat, save, reply, approvedBan = false) {
    const referenced = message.reply_to_message;
    const privateCommand = message.chat.type === 'private';
    const numericTarget = (privateCommand || unlockById.has(command)) && /^([1-9]\d{0,15})(?:\s+([\s\S]+))?$/.exec(args);
    const extra = numericTarget ? (numericTarget[2] ?? '') : args;
    const targetId = numericTarget ? Number(numericTarget[1])
      : privateCommand ? referenced?.forward_origin?.sender_user?.id
        : referenced?.sender_chat ? undefined : referenced?.from?.id;
    const chatId = group.id;
    const chatType = group.type;
    if (!Number.isSafeInteger(targetId)) {
      return reply(privateCommand ? 'Укажи числовой ID участника после команды или перешли его сообщение сюда и ответь на пересылку командой. Если Telegram скрывает автора пересылки, понадобится ID.' : unlockById.has(command)
        ? 'Ответь на сообщение участника или укажи его числовой ID.'
        : 'Ответь командой на сообщение участника.');
    }
    let targetIsAdmin;
    try {
      targetIsAdmin = targetId === bot.id || await isAdmin(chatId, targetId);
    } catch (error) {
      if (!privateCommand) throw error;
      console.warn('Не удалось проверить участника: ' + error.message);
      return reply('Не удалось проверить участника. Проверь ID и убедись, что у Рогатика есть права администратора.');
    }
    if (targetIsAdmin) {
      return reply('Эта команда доступна для обычных участников.');
    }
    if (extra && !['ban', 'mute', 'warn'].includes(command)) return reply('Для этой команды нужен только ID или ответ на сообщение.');
    const duration = ['ban', 'mute'].includes(command) && extra ? durationSeconds(extra.toLowerCase()) : undefined;
    if (['ban', 'mute'].includes(command) && extra && !duration) return reply('Укажи срок от 1 минуты до 365 дней, например 10m, 2h или 3d. Без срока ограничение действует до снятия.');
    if (command === 'ban' && duration && chatType !== 'supergroup') return reply('Временный бан доступен в супергруппе.');
    const until = duration ? { until_date: Math.floor(now() / 1000) + duration } : {};
    const target = { chat_id: chatId, user_id: targetId };
    const count = chat.warnings?.[targetId] ?? 0;
    const details = chat.warningDetails?.[targetId] ?? [];
    const perform = async (method, parameters, success, failure) => {
      const action = async () => {
        const result = await api(method, parameters);
        if (result !== false) await recordEvent(state, chatId, now, `/${command} · участник ${targetId}${duration ? ' · ' + extra : ''}`);
        return result;
      };
      if (privateCommand) return confirmAction(action, reply, success, failure);
      await action();
      return reply(success);
    };
    switch (command) {
      case 'warns':
        return reply('Предупреждений у участника: ' + count + '.' + (details.length ? '\n' + details.slice(-5).map((item) => '• ' + item).join('\n') : ''));
      case 'warn':
      case 'unwarn':
      case 'resetwarn': {
        const warningUpdates = chat.warningUpdates ?? [];
        if (warningUpdates.includes(updateId)) return;
        const next = command === 'resetwarn' ? 0 : Math.max(0, count + (command === 'warn' ? 1 : -1));
        const warnings = { ...chat.warnings };
        const warningDetails = { ...chat.warningDetails };
        if (next) warnings[targetId] = next;
        else delete warnings[targetId];
        if (next) warningDetails[targetId] = command === 'warn' ? [...details, extra.slice(0, 160) || 'Причина не указана'].slice(-10) : details.slice(0, -1);
        else delete warningDetails[targetId];
        // Telegram can replay its last unacknowledged batch after a restart.
        await save({ warnings, warningDetails, warningUpdates: [...warningUpdates.slice(-99), updateId] });
        await recordEvent(state, chatId, now, `/${command} · участник ${targetId} · ${next}${command === 'warn' && extra ? ' · ' + extra.slice(0, 160) : ''}`);
        const summary = 'Предупреждений у участника: ' + next + '.';
        if (command === 'warn' && chat.warnLimit && next >= chat.warnLimit) {
          if (next === chat.warnLimit && chat.warnMuteSeconds && chatType === 'supergroup') {
            return perform('restrictChatMember', { ...target, until_date: Math.floor(now() / 1000) + chat.warnMuteSeconds,
              permissions: Object.fromEntries(sendPermissions.map((key) => [key, false])), use_independent_chat_permissions: true },
            summary + ' Достигнут лимит, временный мут выдан.', summary + ' Достигнут лимит, но Telegram отклонил мут. Проверь право Ban Users.');
          }
          return reply(summary + ' Достигнут настроенный лимит.');
        }
        return reply(summary);
      }
      case 'ban':
        if (privateCommand && !approvedBan) {
          pendingBan = { token: String(updateId), userId: message.from.id, chatId, args: String(targetId) + (duration ? ' ' + extra : ''), expires: now() + 120_000 };
          return reply(`Забанить участника ${targetId} в «${group.title.trim()}» ${duration ? 'на ' + extra : 'бессрочно'}?` +
            (chatType === 'supergroup' ? '\nTelegram также удалит его предыдущие сообщения. Снятие бана их не восстановит.' : ''),
          { inline_keyboard: [[{ text: 'Подтвердить бан', callback_data: 'panel:ban:' + updateId }, { text: 'Отмена', callback_data: 'panel:banCancel:' + updateId }]] });
        }
        return perform('banChatMember', { ...target, ...until, revoke_messages: chatType === 'supergroup' },
          duration ? 'Участник забанен на ' + extra + '.' : 'Участник забанен.', 'Не удалось забанить участника. Проверь право Ban Users и ID участника.');
      case 'unban':
        return perform('unbanChatMember', { ...target, only_if_banned: true },
          'Запрет на вступление снят.', 'Не удалось разбанить участника. Проверь право Ban Users и ID участника.');
      case 'mute':
      case 'unmute': {
        if (chatType !== 'supergroup') return reply('Мут доступен в супергруппе.');
        const lifting = command === 'unmute';
        const permissions = Object.fromEntries(
          (lifting ? liftPermissions : sendPermissions).map((key) => [key, lifting]),
        );
        const success = lifting ? 'Мут снят.' : duration ? 'Мут выдан на ' + extra + '.' : 'Мут выдан. Чтобы снять его, используй /unmute.';
        return perform('restrictChatMember', { ...target, ...until, permissions, use_independent_chat_permissions: true }, success,
          'Не удалось изменить ограничения участника. Проверь право Ban Users и ID участника.');
      }
    }
  }

  return async function handle(update) {
    const callback = update.callback_query;
    const [, panelAction, selection] = /^panel:([a-zA-Z]+)(?::([a-zA-Z0-9-]+))?$/.exec(callback?.data ?? '') ?? [];
    const isDecision = ['save', 'cancel', 'ban', 'banCancel'].includes(panelAction);
    if (callback && (callback.message?.chat.type !== 'private' || (!panelActions.has(panelAction) && !isDecision))) return;
    const message = callback ? { ...callback.message, from: callback.from, text: '/panel' } : update.message ?? update.edited_message;
    if (!message || message.is_automatic_forward) return;
    if (callback) await api('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
    const direct = message.chat.type === 'private';
    if (!direct && !groupTypes.has(message.chat.type)) return;
    const reply = (text, replyMarkup) => api('sendMessage', {
      chat_id: message.chat.id,
      text,
      ...(message.is_topic_message && { message_thread_id: message.message_thread_id }),
      ...(replyMarkup && { reply_markup: replyMarkup }),
    });
    const parsed = !update.edited_message && !message.forward_origin &&
      (direct || message.entities?.some(({ type, offset }) => type === 'bot_command' && offset === 0)) &&
      /^\/([\w]+)(?:@([\w]+))?(?:\s+([\s\S]*))?$/.exec(direct ? message.text?.trim() ?? '' : message.text ?? '');
    const addressed = parsed && (!parsed[2] || parsed[2].toLowerCase() === bot.username.toLowerCase());
    let command = addressed ? parsed[1].toLowerCase() : '';
    let args = addressed ? (parsed[3] ?? '').trim() : '';
    if (direct && !addressed && !update.edited_message && !message.forward_origin &&
        message.from?.id === textPrompt?.userId && textPrompt?.expires > now() && !textPrompt.patch &&
        (message.text?.trim() && !message.text.trimStart().startsWith('/') || textPrompt.command === 'import' && message.document)) {
      command = textPrompt.command;
      args = message.text?.trim() ?? '';
    }
    const knownCommand = commands.some((entry) => entry.command === command);

    let group = message.chat;
    if (direct) {
      if (!message.from || message.from.is_bot || !command) return;
      if (!knownCommand && !['start', 'panel', 'allowchannels', 'blocklist'].includes(command)) return reply('Такой команды нет. Отправь /start, чтобы открыть панель.');
      if (!privateGroup) return reply('Управление группой в личке пока не настроено.');
      const denied = 'Команды управления доступны только с аккаунта владельца группы.';
      if (privateOwnerId && String(message.from.id) !== privateOwnerId) return reply(denied);
      try {
        group = await getPrivateGroup();
        if (!groupTypes.has(group.type)) return reply('Не удалось найти настроенную группу.');
        if (!privateOwnerId) {
          const administrators = await api('getChatAdministrators', { chat_id: group.id });
          const listedOwner = administrators.some(({ status, user }) => status === 'creator' && user.id === message.from.id);
          if (!listedOwner) {
            const sender = await api('getChatMember', { chat_id: group.id, user_id: message.from.id });
            if (sender.status !== 'creator') return reply(denied);
          }
        }
      } catch (error) {
        console.warn('Личное управление: не удалось проверить владельца группы (' + (error.code ?? 'API') + ')');
        return reply('Не удалось проверить доступ к группе. Попробуй еще раз чуть позже.');
      }
    }
    const chatId = group.id;
    if (message.migrate_to_chat_id) return state.migrate(chatId, message.migrate_to_chat_id);
    if (message.migrate_from_chat_id) return state.migrate(message.migrate_from_chat_id, chatId);

    const chat = state.get(chatId);
    const save = (patch) => state.save(chatId, { ...state.get(chatId), ...patch });
    const deleteMessage = (id) => api('deleteMessage', { chat_id: chatId, message_id: id });

    const button = (text, action) => ({ text, callback_data: 'panel:' + action });
    const toggle = (label, value, action) => button(`${value ? '🟢' : '⚪'} ${label}`, `${action}:${value ? 'off' : 'on'}`);
    const showMenu = (text, inline_keyboard) => api(callback ? 'editMessageText' : 'sendMessage', {
      chat_id: message.chat.id, ...(callback && { message_id: message.message_id }), text, reply_markup: { inline_keyboard },
    });
    const showPanel = (settings = chat, status = '') => {
      const inline_keyboard = [
        [settings.locks?.forward ? button('🔒 Каналы тоже включены', 'home') : toggle('Из каналов', settings.locks?.forwardchannel, 'forward'), toggle('Все пересылки', settings.locks?.forward, 'forwardAll')],
        [toggle('Мат · напоминание', settings.profanity, 'profanity'), toggle('Ссылки на каналы', settings.channelLinks, 'links')],
        [button('Разрешенные каналы', 'allow'), button('Правила', 'rules')],
        [button('Текст приветствия', 'welcomeText'), toggle('Приветствие', settings.welcomeEnabled, 'welcome')],
        [button('Антифлуд · ' + (settings.floodLimit ? `${settings.floodLimit}/10 с` : 'выкл.'), 'flood'), button('Еще настройки', 'more')],
        [button('Журнал', 'journal'), button('Все команды', 'help')],
      ];
      const text = `Управление группой «${group.title.trim()}» в личке.\n\nНажми на фильтр, чтобы изменить его состояние.` + (status ? '\n\n' + status : '');
      return showMenu(text, inline_keyboard);
    };
    const showMore = (settings = chat, status = '') => showMenu('Дополнительные настройки' + (status ? '\n\n' + status : ''), [
      [button(`Запрещенные фразы · ${settings.blocklist?.length ?? 0}`, 'blocklist')],
      [toggle('Удалять совпадения', settings.blockDelete, 'blockDelete')],
      [toggle('Приглашения в чаты', settings.inviteLinks, 'invites'), toggle('Жалобы участников', settings.reports, 'reports')],
      [button('Лимит предупреждений' + (settings.warnLimit ? ` · ${settings.warnLimit}` : ''), 'warnLimit')],
      [button('Резервная копия', 'backup'), button('К панели', 'home')],
    ]);

    const sendBackup = () => {
      const form = new FormData();
      form.set('chat_id', String(message.chat.id));
      form.set('document', new Blob([exportSettings(chat)], { type: 'application/json' }), 'rogatik-settings.json');
      form.set('caption', 'Резервная копия настроек группы. /import откроет восстановление.');
      return api('sendDocument', form);
    };

    function askText(command, text) {
      textPrompt = { token: String(update.update_id), userId: message.from.id, chatId, command, expires: now() + 300_000 };
      return reply(text, { inline_keyboard: [[{ text: 'Отмена', callback_data: 'panel:cancel:' + textPrompt.token }]] });
    }

    function draft(patch, preview, label) {
      textPrompt = { token: String(update.update_id), userId: message.from.id, chatId, patch, label, expires: now() + 300_000 };
      return reply('Предпросмотр\n\n' + preview, { inline_keyboard: [[
        { text: 'Сохранить', callback_data: 'panel:save:' + textPrompt.token },
        { text: 'Отмена', callback_data: 'panel:cancel:' + textPrompt.token },
      ]] });
    }

    if (isDecision) {
      const isBan = panelAction === 'ban' || panelAction === 'banCancel';
      const pending = isBan ? pendingBan : textPrompt;
      if (!pending || pending.token !== selection || pending.chatId !== chatId ||
          pending.userId !== message.from.id || pending.expires <= now()) return reply('Это подтверждение устарело. Открой /start и повтори действие.');
      if (isBan) {
        pendingBan = undefined;
        if (panelAction === 'banCancel') return reply('Бан отменен.');
        const decisions = chat.banDecisions ?? [];
        if (decisions.includes(pending.token)) return reply('Этот запрос на бан уже обработан.');
        try { await save({ banDecisions: [...decisions.slice(-39), pending.token] }); }
        catch (error) {
          console.warn('Не удалось записать подтверждение бана: ' + error.message);
          return reply('Не удалось записать подтверждение. Бан отменен, повтори команду при необходимости.');
        }
        return moderateUser('ban', pending.args, update.update_id, message, group, chat, save, reply, true);
      }
      if (panelAction === 'save' && pending.patch) {
        try { await save(pending.patch); }
        catch (error) {
          console.warn('Не удалось сохранить настройки: ' + error.message);
          return reply('Не удалось сохранить настройки. Черновик остался доступен для повторной попытки.');
        }
        await recordEvent(state, chatId, now, 'Обновлены настройки: ' + pending.label);
      }
      textPrompt = undefined;
      return showPanel(panelAction === 'save' ? { ...chat, ...pending.patch } : chat, panelAction === 'save' ? 'Настройки сохранены.' : 'Изменения отменены.');
    }
    if (direct && textPrompt?.userId === message.from.id) textPrompt = undefined;
    if (direct && command === 'start' && pendingBan?.userId === message.from.id) pendingBan = undefined;

    if (panelAction && panelAction !== 'help' && panelAction !== 'home') {
      switch (panelAction) {
        case 'more': return showMore();
        case 'journal': return showMenu(formatJournal(chat.journal), [[button('К панели', 'home')]]);
        case 'backup': return showMenu('Резервная копия настроек', [[button('Скачать', 'export'), button('Восстановить', 'import')], [button('Назад', 'more')]]);
        case 'export': return sendBackup();
        case 'import': return askText('import', 'Пришли JSON-файл резервной копии Рогатика. Я покажу настройки перед восстановлением.');
        case 'blocklist': return askText('blocklist', 'Сейчас: ' + (chat.blocklist?.join(', ') || 'список пуст') + '\n\nОтправь слова или фразы, по одной на строку. «Очистить» очистит список после подтверждения.');
        case 'warnLimit': return askText('setwarnlimit', 'Отправь лимит от 1 до 20. Например, 3 означает уведомление при трех предупреждениях, а 3 10m еще и временный мут на 10 минут. off отключает лимит.');
        case 'rules': return askText('setrules', (chat.rules ? 'Сейчас: ' + chat.rules.slice(0, 500) + '\n\n' : '') + 'Отправь новый текст правил одним сообщением. /start отменит ввод.');
        case 'welcomeText': return askText('setwelcome', (chat.welcome ? 'Сейчас: ' + chat.welcome.slice(0, 500) + '\n\n' : '') + 'Отправь новый текст приветствия. /start отменит ввод.');
        case 'allow': return askText('allowchannels', 'Сейчас: ' + (chat.allowedChannels?.map((name) => '@' + name).join(', ') || 'список пуст') + '\n\nОтправь весь список @имен через пробел или «очистить». Привязанный канал группы уже разрешен.');
        case 'flood': return askText('setflood', 'Отправь лимит от 3 до 50 сообщений за 10 секунд или off, чтобы выключить антифлуд.');
      }
      if (toggleActions.has(panelAction) && !['on', 'off'].includes(selection)) return showPanel(chat, 'Панель обновлена.');
      const enabled = selection === 'on';
      const extraSetting = ['blockDelete', 'invites', 'reports'].includes(panelAction);
      if (panelAction === 'reports' && enabled && !privateOwnerId) return showMore(chat, 'Для личных жалоб нужен настроенный получатель.');
      if (panelAction === 'forward' && chat.locks?.forward) return showPanel(chat, 'Сначала выключи «Все пересылки».');
      const changes = {
        forward: { locks: { ...chat.locks, forwardchannel: enabled } },
        forwardAll: { locks: { ...chat.locks, forward: enabled } },
        profanity: { profanity: enabled },
        links: { channelLinks: enabled },
        welcome: { welcomeEnabled: enabled },
        blockDelete: { blockDelete: enabled },
        invites: { inviteLinks: enabled },
        reports: { reports: enabled },
      }[panelAction];
      if (panelAction === 'welcome' && !chat.welcome && changes.welcomeEnabled) {
        return askText('setwelcome', 'Сначала отправь текст приветствия. Затем включи приветствие в панели.');
      }
      if (JSON.stringify({ ...chat, ...changes }) !== JSON.stringify(chat)) {
        try { await save(changes); }
        catch (error) {
          console.warn('Не удалось сохранить настройки: ' + error.message);
          return reply('Не удалось изменить настройку. Попробуй еще раз.');
        }
        await recordEvent(state, chatId, now, `${toggleLabels[panelAction]}: ${enabled ? 'вкл.' : 'выкл.'}`);
      }
      return (extraSetting ? showMore : showPanel)({ ...chat, ...changes }, 'Настройки сохранены.');
    }

    let admin;
    const senderIsAdmin = async () => {
      if (admin !== undefined) return admin;
      admin = message.sender_chat
        ? message.sender_chat.id === chatId
        : message.from ? await isAdmin(chatId, message.from.id) : false;
      return admin;
    };

    const forwarded = message.forward_origin;
    const allowedForward = forwarded?.type === 'channel' && (forwarded.chat?.id === group.linked_chat_id && group.linked_chat_id ||
      chat.allowedChannels?.includes(forwarded.chat?.username?.toLowerCase()));
    const locked = forwarded && (chat.locks?.forward ||
      (forwarded.type === 'channel' && chat.locks?.forwardchannel));
    if (!direct && command !== 'report') {
      const removeForward = locked && !allowedForward;
      const invite = chat.inviteLinks && hasInviteLink(message);
      const channelLink = !removeForward && !invite && chat.channelLinks && await outsideChannel(message, group, chat);
      const blocked = matchesBlocklist(message.text ?? message.caption, chat.blocklist);
      const removed = removeForward || invite || channelLink || blocked && chat.blockDelete;
      const profanity = !removed && !update.edited_message && chat.profanity && containsProfanity(message.text ?? message.caption);
      if ((removed || profanity || blocked && !update.edited_message) && !(await senderIsAdmin())) {
        if (removed && await deleteMessage(message.message_id) === false) return;
        const author = message.from && !message.from.is_bot && !message.sender_chat ? message.from : undefined;
        const key = `${chatId}:${author?.id}:${removed ? 'removed' : 'profanity'}`;
        if (lastNotice.get(key) > now()) return;
        if (lastNotice.size >= 512) lastNotice.clear();
        lastNotice.set(key, now() + 60_000);
        const name = author?.first_name;
        const reason = removeForward ? 'Пересылка удалена: в чате ограничены пересылки.'
          : invite ? 'Сообщение удалено из-за приглашения в другой чат.'
          : channelLink ? 'Сообщение удалено из-за ссылки на сторонний канал. Можешь отправить текст еще раз без ссылки.'
          : blocked ? (removed ? 'Сообщение удалено из-за запрещенной фразы.' : 'В чате действует фильтр фраз. Можешь переформулировать сообщение?')
          : 'У нас общаются без мата 🐐 Можешь переформулировать сообщение?';
        await recordEvent(state, chatId, now, (removed ? 'Автомодерация · удаление' : 'Автомодерация · напоминание') +
          (author ? ` · участник ${author.id}` : '') + ' · ' + reason);
        const notice = await api('sendMessage', {
          chat_id: chatId, text: name ? name + ', ' + reason : reason,
          ...(name && { entities: [{ type: 'text_mention', offset: 0, length: name.length, user: author }] }),
          ...(message.is_topic_message && { message_thread_id: message.message_thread_id }),
        });
        if (notice?.message_id) setTimeout(() => deleteMessage(notice.message_id).catch(() => {}), 60_000).unref();
        return;
      }
    }
    if (update.edited_message) return;

    if (!direct && message.new_chat_members?.some((member) => !member.is_bot) &&
        chat.welcomeEnabled && chat.welcome) {
      return reply(chat.welcome);
    }

    if (!direct && chat.floodLimit && !message.sender_chat && message.from && !message.from.is_bot &&
        command !== 'report' && message.date * 1000 > now() - floodWindow &&
        isFlooding(chatId, message.from.id, chat.floodLimit) && !(await senderIsAdmin())) {
      if (await deleteMessage(message.message_id) !== false) await recordEvent(state, chatId, now, `Антифлуд · удалено сообщение участника ${message.from.id}`);
      return;
    }

    const privateOnly = privateGroup && (String(chatId) === privateGroup ||
      `@${group.username?.toLowerCase()}` === privateGroup.toLowerCase());
    if (!direct && !knownCommand) return;
    if (!direct && !publicCommands.has(command) && (privateOnly || !(await senderIsAdmin()))) return;
    if (targetCommands.has(command)) {
      return moderateUser(command, args, update.update_id, message, group, chat, save, reply);
    }

    switch (command) {
      case 'start':
      case 'panel':
        if (panelAction !== 'help') return showPanel();
      case 'help': {
        const available = commands.filter(({ command }) => direct || !privateOnly || publicCommands.has(command));
        const entries = available.map(({ command, description }) => {
          if (direct && targetCommands.has(command)) return `/${command} ID — ${description.split(' по ответу')[0]}`;
          if (direct && command === 'del') return '/del ссылка — Удалить сообщение по ссылке';
          return `/${command} — ${description}`;
        });
        if (!direct) return reply(entries.join('\n'));
        return api(callback ? 'editMessageText' : 'sendMessage', {
          chat_id: message.chat.id, ...(callback && { message_id: message.message_id }),
          text: entries.join('\n') + '\n\nДля действий над участником можно переслать его сообщение сюда и ответить на него командой.',
          reply_markup: { inline_keyboard: [[{ text: 'К панели', callback_data: 'panel:home' }]] },
        });
      }
      case 'rules':
        return reply(chat.rules || 'Правила пока не заданы.');
      case 'export':
        if (direct) return sendBackup();
        return;
      case 'import': {
        if (!direct) return;
        const document = message.document ?? message.reply_to_message?.document;
        if (!args && !document) return askText('import', 'Пришли JSON-файл Рогатика или ответь командой /import на свою резервную копию. Я покажу настройки перед восстановлением.');
        let input = args;
        if (document) {
          if (!readBackup || !document.file_name?.toLowerCase().endsWith('.json')) return askText('import', 'Пришли файл Рогатика в формате JSON.');
          try { input = await readBackup(document); }
          catch { return askText('import', 'Файл не удалось прочитать. Пришли JSON-файл Рогатика размером до 64 КБ.'); }
        }
        const settings = parseSettings(input);
        if (!settings) return askText('import', 'Формат настроек не распознан. Нужна резервная копия Рогатика.');
        if (settings.reports && !privateOwnerId) return reply('В копии включены жалобы. Для восстановления нужен настроенный получатель в личке.');
        return draft(settings, 'Восстановить эти настройки для «' + group.title.trim() + '»?\n\n' + backupSummary(settings), 'восстановление из резервной копии');
      }
      case 'journal':
        if (direct) return showMenu(formatJournal(chat.journal), [[button('К панели', 'home')]]);
        return;
      case 'report': {
        if (direct) return reply('Отправь /report в группе ответом на сообщение, о котором хочешь сообщить.');
        if (!chat.reports || !privateOwnerId || !privateOnly) return reply('Жалобы через Рогатика в этой группе выключены.');
        const targetMessage = message.reply_to_message;
        if (!targetMessage || targetMessage.from?.id === bot.id || targetMessage.from?.id === message.from?.id || !message.from?.id) {
          return reply('Ответь командой /report на чужое сообщение. После команды можно указать причину.');
        }
        const key = `${chatId}:${message.from.id}`;
        if (lastReport.get(key) > now()) return reply('Жалоба уже отправлена. Новую можно отправить через минуту.');
        const link = messageLink(group, targetMessage.message_id);
        const report = `Жалоба в «${group.title}»` + (link ? '\n' + link : `\nСообщение ${targetMessage.message_id}`) + (args ? '\nПричина: ' + args.slice(0, 160) : '');
        try {
          await api('sendMessage', { chat_id: Number(privateOwnerId), text: report, link_preview_options: { is_disabled: true } });
        } catch (error) {
          console.warn('Не удалось доставить жалобу: ' + error.message);
          return reply('Не удалось доставить жалобу. Попробуй чуть позже.');
        }
        if (lastReport.size >= 512) lastReport.clear();
        lastReport.set(key, now() + 60_000);
        await recordEvent(state, chatId, now, 'Жалоба · ' + (link || `сообщение ${targetMessage.message_id}`));
        return reply('Жалоба отправлена модерации.');
      }
      case 'setrules':
      case 'setwelcome': {
        if (direct && !args) {
          return askText(command, command === 'setrules' ? 'Отправь правила следующим сообщением.' : 'Отправь текст приветствия следующим сообщением.');
        }
        if (!args) return reply('Добавь текст после команды /' + command + '.');
        const patch = command === 'setrules' ? { rules: args } : { welcome: args };
        if (direct) {
          if (args.length > 3900) return askText(command, 'Текст слишком длинный. Предел: 3900 символов.');
          return draft(patch, args, command === 'setrules' ? 'правила' : 'текст приветствия');
        }
        await save(patch);
        return reply(command === 'setrules' ? 'Правила сохранены.' : 'Текст сохранен. Включить: /welcome on');
      }
      case 'allowchannels': {
        const names = args.toLowerCase().split(/[\s,]+/).filter(Boolean);
        if (args.toLowerCase() !== 'очистить' && (!names.length || names.length > 30 || names.some((name) => !/^@[a-z][a-z\d_]{3,31}$/.test(name)))) {
          return askText(command, 'Укажи до 30 @имен через пробел или отправь «очистить».');
        }
        const allowedChannels = args.toLowerCase() === 'очистить' ? [] : [...new Set(names.map((name) => name.slice(1)))];
        return draft({ allowedChannels }, 'Разрешенные каналы: ' + (allowedChannels.map((name) => '@' + name).join(', ') || 'список пуст'), 'разрешенные каналы');
      }
      case 'blocklist': {
        if (!direct) return;
        const entries = args.toLowerCase() === 'очистить' ? [] : [...new Set(args.split('\n').map(normalizePhrase).filter(Boolean))];
        if ((!entries.length && args.toLowerCase() !== 'очистить') || entries.length > 30 || entries.some((entry) => entry.length > 80)) {
          return askText(command, 'Введи до 30 фраз, каждая до 80 символов, по одной на строку. Или отправь «очистить».');
        }
        return draft({ blocklist: entries }, 'Запрещенные фразы:\n' + (entries.join('\n') || 'список пуст'), 'запрещенные фразы');
      }
      case 'setwarnlimit': {
        if (!direct) return;
        const match = /^(1\d|20|[1-9])(?:\s+([\da-z]+))?$/.exec(args.toLowerCase());
        const seconds = match?.[2] && durationSeconds(match[2]);
        if (args !== 'off' && (!match || match[2] && !seconds)) return askText(command, 'Введи лимит от 1 до 20, например 3 или 3 10m. off отключает лимит.');
        const warnLimit = Number(match?.[1] ?? 0);
        const warnMuteSeconds = seconds || 0;
        return draft({ warnLimit, warnMuteSeconds }, warnLimit ? `Лимит: ${warnLimit}. ${warnMuteSeconds ? 'При достижении лимита бот выдаст мут на ' + match[2] + '.' : 'При достижении лимита бот предупредит в личке.'}` : 'Отключить лимит предупреждений.', 'лимит предупреждений');
      }
      case 'welcome':
        if (!['on', 'off'].includes(args)) return reply('Используй /welcome on или /welcome off.');
        if (args === 'on' && !chat.welcome) return reply('Сначала задай текст через /setwelcome.');
        await save({ welcomeEnabled: args === 'on' });
        return reply(args === 'on' ? 'Приветствия включены.' : 'Приветствия выключены.');
      case 'locks': {
        const active = Object.keys(chat.locks ?? {}).filter((key) => chat.locks[key]);
        return reply(active.length ? 'Включено: ' + active.join(', ') : 'Фильтры пересылок выключены.');
      }
      case 'lock':
      case 'unlock':
        if (!['forward', 'forwardchannel'].includes(args)) {
          return reply('Используй /' + command + ' forwardchannel для каналов или /' + command + ' forward для всех пересылок.');
        }
        await save({ locks: { ...chat.locks, [args]: command === 'lock' } });
        return reply('Фильтр ' + args + (command === 'lock' ? ' включен.' : ' выключен.'));
      case 'setflood':
        if (args !== 'off' && !/^(?:[3-9]|[1-4]\d|50)$/.test(args)) {
          if (direct && !addressed) return askText(command, 'Отправь число от 3 до 50 или off, чтобы выключить антифлуд.');
          return reply('Используй /setflood 3–50 или /setflood off.');
        }
        if (direct && !addressed) return draft({ floodLimit: args === 'off' ? 0 : Number(args) }, args === 'off' ? 'Выключить антифлуд.' : `Антифлуд: ${args} сообщений за 10 секунд. Лишние сообщения будут удаляться.`, 'антифлуд');
        await save({ floodLimit: args === 'off' ? 0 : Number(args) });
        return reply(args === 'off' ? 'Антифлуд выключен.' : 'Лимит: ' + args + ' сообщений за 10 секунд.');
      case 'del': {
        if (direct) {
          const link = parseMessageLink(args);
          if (!link) return reply('Укажи ссылку на сообщение из этой группы.');
          const action = async () => {
            if (link.isComment) {
              if (!group.linked_chat_id) return false;
              const channel = await api('getChat', { chat_id: group.linked_chat_id });
              if (!messageMatchesChat(link.peer, channel)) return false;
            } else if (!messageMatchesChat(link.peer, group)) return false;
            const result = await deleteMessage(link.messageId);
            if (result !== false) await recordEvent(state, chatId, now, `/del · сообщение ${link.messageId}`);
            return result;
          };
          return confirmAction(action, reply, 'Сообщение удалено.',
            'Не удалось удалить сообщение. Проверь право Delete Messages, ссылку и возраст сообщения.',
            'Укажи ссылку на сообщение из этой группы.');
        }
        if (!message.reply_to_message) return reply('Ответь командой на сообщение, которое нужно удалить.');
        return deleteMessage(message.reply_to_message.message_id);
      }
    }
  };
}
