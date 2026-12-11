import { durationSeconds, recordEvent, runModerationAction } from './policy.js';

export const targetCommands = new Set(['warn', 'warns', 'unwarn', 'resetwarn', 'ban', 'unban', 'mute', 'unmute']);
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
export function createMemberModerator({ api, state, bot, now, isAdmin, requestBan }) {
  return async function moderateMember({ command, args, updateId, message, group, chat, save, reply, approvedBan = false }) {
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
    const supportsDuration = command === 'ban' || command === 'mute';
    if (extra && !supportsDuration && command !== 'warn') return reply('Для этой команды нужен только ID или ответ на сообщение.');
    const duration = supportsDuration && extra ? durationSeconds(extra.toLowerCase()) : undefined;
    if (supportsDuration && extra && !duration) return reply('Укажи срок от 1 минуты до 365 дней, например 10m, 2h или 3d. Без срока ограничение действует до снятия.');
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
      return runModerationAction(action, reply, success, failure);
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
          requestBan({ token: String(updateId), userId: message.from.id, chatId, args: String(targetId) + (duration ? ' ' + extra : ''), expires: now() + 120_000 });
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
  };
}
