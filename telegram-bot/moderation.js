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

export function createModerator({ api, state, bot, now = Date.now }) {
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

  async function moderateUser(command, args, updateId, message, chat, save, reply) {
    const referenced = message.reply_to_message;
    const targetId = unlockById.has(command) && /^[1-9]\d{0,15}$/.test(args)
      ? Number(args)
      : referenced?.sender_chat ? undefined : referenced?.from?.id;
    const chatId = message.chat.id;
    if (!Number.isSafeInteger(targetId)) {
      return reply(unlockById.has(command)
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
        await api('banChatMember', { ...target, revoke_messages: message.chat.type === 'supergroup' });
        return reply('Участник забанен.');
      case 'unban':
        await api('unbanChatMember', { ...target, only_if_banned: true });
        return reply('Запрет на вступление снят.');
      case 'mute':
      case 'unmute': {
        if (message.chat.type !== 'supergroup') return reply('Мут доступен в супергруппе.');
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
    if (!message || !['group', 'supergroup'].includes(message.chat.type)) return;
    const chatId = message.chat.id;
    if (message.migrate_to_chat_id) return state.migrate(chatId, message.migrate_to_chat_id);
    if (message.migrate_from_chat_id) return state.migrate(message.migrate_from_chat_id, chatId);
    if (message.is_automatic_forward) return;

    const chat = state.get(chatId);
    const save = (patch) => state.save(chatId, { ...chat, ...patch });
    const reply = (text) => api('sendMessage', {
      chat_id: chatId,
      text,
      ...(message.is_topic_message && { message_thread_id: message.message_thread_id }),
    });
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

    if (message.new_chat_members?.some((member) => !member.is_bot) &&
        chat.welcomeEnabled && chat.welcome) {
      return reply(chat.welcome);
    }

    if (chat.floodLimit && !message.sender_chat && message.from && !message.from.is_bot &&
        message.date * 1000 > now() - floodWindow &&
        isFlooding(chatId, message.from.id, chat.floodLimit) && !(await senderIsAdmin())) {
      return deleteMessage(message.message_id);
    }

    if (forwarded || !message.entities?.some(({ type, offset }) => type === 'bot_command' && offset === 0)) return;
    const match = /^\/([\w]+)(?:@([\w]+))?(?:\s+([\s\S]*))?$/.exec(message.text ?? '');
    if (!match || (match[2] && match[2].toLowerCase() !== bot.username.toLowerCase())) return;
    const command = match[1].toLowerCase();
    const args = (match[3] ?? '').trim();
    if (!commands.some((entry) => entry.command === command)) return;
    if (!publicCommands.has(command) && !(await senderIsAdmin())) return;
    if (targetCommands.has(command)) {
      return moderateUser(command, args, update.update_id, message, chat, save, reply);
    }

    switch (command) {
      case 'help':
        return reply(commands.map((entry) => '/' + entry.command + ' — ' + entry.description).join('\n'));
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
      case 'del':
        if (!message.reply_to_message) return reply('Ответь командой на сообщение, которое нужно удалить.');
        return deleteMessage(message.reply_to_message.message_id);
    }
  };
}
