import { containsProfanity, telegramHandles } from './filters.js';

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
  ban: 'Забанить участника по ответу',
  unban: 'Разбанить участника по ответу или ID',
  mute: 'Ограничить отправку сообщений по ответу',
  unmute: 'Снять ограничение по ответу или ID',
}).map(([command, description]) => ({ command, description }));

const publicCommands = new Set(['help', 'rules', 'locks']);
const targetCommands = new Set(['warn', 'warns', 'unwarn', 'ban', 'unban', 'mute', 'unmute']);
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
const panelActions = new Set(['home', 'help', 'forward', 'forwardAll', 'profanity', 'links', 'rules', 'welcomeText', 'welcome', 'flood', 'allow']);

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

export function createModerator({ api, state, bot, privateGroup, privateOwnerId, now = Date.now }) {
  const flood = new Map();
  let lastSweep = 0;
  let groupCache;
  let textPrompt;
  const channelCache = new Map();
  const lastNotice = new Map();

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

  async function moderateUser(command, args, updateId, message, group, chat, save, reply) {
    const referenced = message.reply_to_message;
    const privateCommand = message.chat.type === 'private';
    const targetId = (privateCommand || unlockById.has(command)) && /^[1-9]\d{0,15}$/.test(args)
      ? Number(args)
      : privateCommand ? (args ? undefined : referenced?.forward_origin?.sender_user?.id)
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
    const target = { chat_id: chatId, user_id: targetId };
    const count = chat.warnings?.[targetId] ?? 0;
    const perform = async (method, parameters, success, failure) => {
      const action = () => api(method, parameters);
      if (privateCommand) return confirmAction(action, reply, success, failure);
      await action();
      return reply(success);
    };
    switch (command) {
      case 'warns':
        return reply('Предупреждений у участника: ' + count + '.');
      case 'warn':
      case 'unwarn': {
        const warningUpdates = chat.warningUpdates ?? [];
        if (warningUpdates.includes(updateId)) return;
        const next = Math.max(0, count + (command === 'warn' ? 1 : -1));
        const warnings = { ...chat.warnings };
        if (next) warnings[targetId] = next;
        else delete warnings[targetId];
        // Telegram can replay its last unacknowledged batch after a restart.
        await save({ warnings, warningUpdates: [...warningUpdates.slice(-99), updateId] });
        return reply('Предупреждений у участника: ' + next + '.');
      }
      case 'ban':
        return perform('banChatMember', { ...target, revoke_messages: chatType === 'supergroup' },
          'Участник забанен.', 'Не удалось забанить участника. Проверь право Ban Users и ID участника.');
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
        const success = lifting ? 'Мут снят.' : 'Мут выдан. Чтобы снять его, используй /unmute.';
        return perform('restrictChatMember', { ...target, permissions, use_independent_chat_permissions: true }, success,
          'Не удалось изменить ограничения участника. Проверь право Ban Users и ID участника.');
      }
    }
  }

  return async function handle(update) {
    const callback = update.callback_query;
    const panelAction = callback?.data?.startsWith('panel:') ? callback.data.slice(6) : '';
    if (callback && (callback.message?.chat.type !== 'private' || !panelActions.has(panelAction))) return;
    const message = callback ? { ...callback.message, from: callback.from, text: '/panel' } : update.message ?? update.edited_message;
    if (!message || message.is_automatic_forward) return;
    if (callback) await api('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
    const direct = message.chat.type === 'private';
    if (!direct && !groupTypes.has(message.chat.type)) return;
    const reply = (text) => api('sendMessage', {
      chat_id: message.chat.id,
      text,
      ...(message.is_topic_message && { message_thread_id: message.message_thread_id }),
    });
    const parsed = !update.edited_message && !message.forward_origin &&
      (direct || message.entities?.some(({ type, offset }) => type === 'bot_command' && offset === 0)) &&
      /^\/([\w]+)(?:@([\w]+))?(?:\s+([\s\S]*))?$/.exec(direct ? message.text?.trim() ?? '' : message.text ?? '');
    const addressed = parsed && (!parsed[2] || parsed[2].toLowerCase() === bot.username.toLowerCase());
    let command = addressed ? parsed[1].toLowerCase() : '';
    let args = addressed ? (parsed[3] ?? '').trim() : '';
    if (direct && !addressed && !update.edited_message && !message.forward_origin &&
        message.from?.id === textPrompt?.userId && textPrompt?.expires > now() &&
        message.text?.trim() && !message.text.trimStart().startsWith('/')) {
      command = textPrompt.command;
      args = message.text.trim();
    }
    const knownCommand = commands.some((entry) => entry.command === command);

    let group = message.chat;
    if (direct) {
      if (!message.from || message.from.is_bot || !command) return;
      if (!knownCommand && !['start', 'panel', 'allowchannels'].includes(command)) return reply('Такой команды нет. Отправь /start, чтобы открыть панель.');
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
    if (direct && textPrompt?.userId === message.from.id) textPrompt = undefined;
    if (message.migrate_to_chat_id) return state.migrate(chatId, message.migrate_to_chat_id);
    if (message.migrate_from_chat_id) return state.migrate(message.migrate_from_chat_id, chatId);

    const chat = state.get(chatId);
    const save = (patch) => state.save(chatId, { ...chat, ...patch });
    const deleteMessage = (id) => api('deleteMessage', { chat_id: chatId, message_id: id });

    const showPanel = (settings = chat, status = '') => {
      const toggle = (label, value) => `${value ? '🟢' : '⚪'} ${label}`;
      const button = (text, action) => ({ text, callback_data: 'panel:' + action });
      const inline_keyboard = [
        [button(toggle('Из каналов', settings.locks?.forwardchannel), 'forward'), button(toggle('Все пересылки', settings.locks?.forward), 'forwardAll')],
        [button(toggle('Мат', settings.profanity) + ' · напоминание', 'profanity'), button(toggle('Ссылки на каналы', settings.channelLinks), 'links')],
        [button('Разрешенные каналы', 'allow'), button('Правила', 'rules')],
        [button('Текст приветствия', 'welcomeText'), button(toggle('Приветствие', settings.welcomeEnabled), 'welcome')],
        [button(toggle('Антифлуд' + (settings.floodLimit ? ` · ${settings.floodLimit}/10 с` : ''), settings.floodLimit), 'flood'), button('Все команды', 'help')],
      ];
      const text = `Управление группой «${group.title.trim()}» в личке.\n\nНажми на фильтр, чтобы изменить его состояние.` + (status ? '\n\n' + status : '');
      return api(callback ? 'editMessageText' : 'sendMessage', {
        chat_id: message.chat.id, ...(callback && { message_id: message.message_id }), text, reply_markup: { inline_keyboard },
      });
    };

    function askText(command, text) {
      textPrompt = { userId: message.from.id, command, expires: now() + 300_000 };
      return reply(text);
    }

    if (panelAction && panelAction !== 'help' && panelAction !== 'home') {
      switch (panelAction) {
        case 'rules': return askText('setrules', (chat.rules ? 'Сейчас: ' + chat.rules.slice(0, 500) + '\n\n' : '') + 'Отправь новый текст правил одним сообщением. /start отменит ввод.');
        case 'welcomeText': return askText('setwelcome', (chat.welcome ? 'Сейчас: ' + chat.welcome.slice(0, 500) + '\n\n' : '') + 'Отправь новый текст приветствия. /start отменит ввод.');
        case 'allow': return askText('allowchannels', 'Сейчас: ' + (chat.allowedChannels?.map((name) => '@' + name).join(', ') || 'список пуст') + '\n\nОтправь весь список @имен через пробел или «очистить». Привязанный канал группы уже разрешен.');
      }
      const changes = {
        forward: { locks: { ...chat.locks, forwardchannel: !chat.locks?.forwardchannel } },
        forwardAll: { locks: { ...chat.locks, forward: !chat.locks?.forward } },
        profanity: { profanity: !chat.profanity },
        links: { channelLinks: !chat.channelLinks },
        welcome: { welcomeEnabled: !chat.welcomeEnabled },
        flood: { floodLimit: chat.floodLimit ? 0 : 5 },
      }[panelAction];
      if (panelAction === 'welcome' && !chat.welcome && changes.welcomeEnabled) {
        return askText('setwelcome', 'Сначала отправь текст приветствия. Затем включи приветствие в панели.');
      }
      await save(changes);
      return showPanel({ ...chat, ...changes }, 'Настройки сохранены.');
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
    if (!direct) {
      const removeForward = locked && !allowedForward;
      const removed = removeForward || chat.channelLinks && await outsideChannel(message, group, chat);
      const profanity = !removed && !update.edited_message && chat.profanity && containsProfanity(message.text ?? message.caption);
      if ((removed || profanity) && !(await senderIsAdmin())) {
        if (removed && await deleteMessage(message.message_id) === false) return;
        const author = message.from && !message.from.is_bot && !message.sender_chat ? message.from : undefined;
        const key = `${chatId}:${author?.id}:${removed ? 'removed' : 'profanity'}`;
        if (lastNotice.get(key) > now()) return;
        if (lastNotice.size >= 512) lastNotice.clear();
        lastNotice.set(key, now() + 60_000);
        const name = author?.first_name;
        const reason = removeForward ? 'Пересылка удалена: в чате ограничены пересылки.'
          : removed ? 'Сообщение удалено из-за ссылки на сторонний канал. Можешь отправить текст еще раз без ссылки.'
            : 'У нас общаются без мата 🐐 Можешь переформулировать сообщение?';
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
        message.date * 1000 > now() - floodWindow &&
        isFlooding(chatId, message.from.id, chat.floodLimit) && !(await senderIsAdmin())) {
      return deleteMessage(message.message_id);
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
        return reply(chat.rules ?? 'Правила пока не заданы.');
      case 'setrules':
      case 'setwelcome': {
        if (direct && !args) {
          return askText(command, command === 'setrules' ? 'Отправь правила следующим сообщением.' : 'Отправь текст приветствия следующим сообщением.');
        }
        if (!args) return reply('Добавь текст после команды /' + command + '.');
        await save(command === 'setrules' ? { rules: args } : { welcome: args });
        return reply(command === 'setrules' ? 'Правила сохранены.' : 'Текст сохранен. Включить: /welcome on');
      }
      case 'allowchannels': {
        const names = args.toLowerCase().split(/[\s,]+/).filter(Boolean);
        if (args.toLowerCase() !== 'очистить' && (!names.length || names.length > 30 || names.some((name) => !/^@[a-z][a-z\d_]{3,31}$/.test(name)))) {
          return askText(command, 'Укажи до 30 @имен через пробел или отправь «очистить».');
        }
        await save({ allowedChannels: args.toLowerCase() === 'очистить' ? [] : [...new Set(names.map((name) => name.slice(1)))] });
        return reply('Список разрешенных каналов сохранен. /start откроет панель.');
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
          return reply('Используй /setflood 3–50 или /setflood off.');
        }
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
            return deleteMessage(link.messageId);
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
