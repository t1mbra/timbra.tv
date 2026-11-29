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

export function createModerator({ api, state, bot, privateGroup, privateOwnerId, now = Date.now }) {
  const flood = new Map();
  let lastSweep = 0;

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
      : privateCommand || referenced?.sender_chat ? undefined : referenced?.from?.id;
    const chatId = group.id;
    const chatType = group.type;
    if (!Number.isSafeInteger(targetId)) {
      return reply(privateCommand ? 'Укажи числовой ID участника после команды.' : unlockById.has(command)
        ? 'Ответь на сообщение участника или укажи его числовой ID.'
        : 'Ответь командой на сообщение участника.');
    }
    if (targetId === bot.id || await isAdmin(chatId, targetId)) {
      return reply('Эта команда доступна для обычных участников.');
    }
    const target = { chat_id: chatId, user_id: targetId };
    const count = chat.warnings?.[targetId] ?? 0;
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
        await api('banChatMember', { ...target, revoke_messages: chatType === 'supergroup' });
        return reply('Участник забанен.');
      case 'unban':
        await api('unbanChatMember', { ...target, only_if_banned: true });
        return reply('Запрет на вступление снят.');
      case 'mute':
      case 'unmute': {
        if (chatType !== 'supergroup') return reply('Мут доступен в супергруппе.');
        const lifting = command === 'unmute';
        const permissions = Object.fromEntries(
          (lifting ? liftPermissions : sendPermissions).map((key) => [key, lifting]),
        );
        await api('restrictChatMember', { ...target, permissions, use_independent_chat_permissions: true });
        return reply(lifting ? 'Мут снят.' : 'Мут выдан. Чтобы снять его, используй /unmute.');
      }
    }
  }

  return async function handle(update) {
    const message = update.message ?? update.edited_message;
    if (!message || message.is_automatic_forward) return;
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
    const command = addressed ? parsed[1].toLowerCase() : '';
    const args = addressed ? (parsed[3] ?? '').trim() : '';
    const knownCommand = commands.some((entry) => entry.command === command);

    let group = message.chat;
    if (direct) {
      if (!message.from || message.from.is_bot || !addressed) return;
      if (!knownCommand && command !== 'start') return reply('Такой команды нет. Отправь /start для списка команд.');
      if (!privateGroup) return reply('Управление группой в личке пока не настроено.');
      const denied = 'Команды управления доступны только с аккаунта владельца группы.';
      if (privateOwnerId && String(message.from.id) !== privateOwnerId) return reply(denied);
      try {
        group = await api('getChat', { chat_id: privateGroup });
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
    const save = (patch) => state.save(chatId, { ...chat, ...patch });
    const deleteMessage = (id) => api('deleteMessage', { chat_id: chatId, message_id: id });

    let admin;
    const senderIsAdmin = async () => {
      if (admin !== undefined) return admin;
      admin = message.sender_chat
        ? message.sender_chat.id === chatId
        : message.from ? await isAdmin(chatId, message.from.id) : false;
      return admin;
    };

    const forwarded = message.forward_origin;
    const locked = forwarded && (chat.locks?.forward ||
      (forwarded.type === 'channel' && chat.locks?.forwardchannel));
    if (locked && !(await senderIsAdmin())) return deleteMessage(message.message_id);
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
      case 'help': {
        const available = commands.filter(({ command }) => direct || !privateOnly || publicCommands.has(command));
        const entries = available.map(({ command, description }) => {
          if (direct && targetCommands.has(command)) return `/${command} ID — ${description.split(' по ответу')[0]}`;
          if (direct && command === 'del') return '/del ссылка — Удалить сообщение по ссылке';
          return `/${command} — ${description}`;
        });
        return reply((direct ? `Управление группой «${group.title}» в личке.\n\n` : '') + entries.join('\n'));
      }
      case 'rules':
        return reply(chat.rules ?? 'Правила пока не заданы.');
      case 'setrules':
      case 'setwelcome': {
        if (!args) return reply('Добавь текст после команды /' + command + '.');
        await save(command === 'setrules' ? { rules: args } : { welcome: args });
        return reply(command === 'setrules' ? 'Правила сохранены.' : 'Текст сохранен. Включить: /welcome on');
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
          const link = /^https:\/\/t\.me\/(?:c\/(\d+)|([a-zA-Z0-9_]+))\/(?:\d+\/)?([1-9]\d*)(?:\?single)?$/i.exec(args);
          const sameGroup = link && (link[1] ? `-100${link[1]}` === String(chatId) :
            link[2].toLowerCase() === group.username?.toLowerCase());
          const messageId = Number(link?.[3]);
          if (!sameGroup || !Number.isSafeInteger(messageId)) return reply('Укажи ссылку на сообщение из этой группы.');
          await deleteMessage(messageId);
          return reply('Сообщение удалено.');
        }
        if (!message.reply_to_message) return reply('Ответь командой на сообщение, которое нужно удалить.');
        return deleteMessage(message.reply_to_message.message_id);
      }
    }
  };
}
