import { containsProfanity, telegramHandles, hasInviteLink, matchesBlocklist, normalizePhrase } from './filters.js';
import { durationSeconds, formatJournal, messageLink, recordEvent } from './policy.js';
import { backupSummary, exportSettings, parseSettings } from './backup.js';
import { noticeDefinitions, noticeMaxLength, noticeText } from './notices.js';
import { noticePrompt, showSettings, wordModePatch } from './panel.js';

export const commands = Object.entries({
  help: 'Команды Рогатика',
  rules: 'Показать правила чата',
  setrules: 'Задать правила чата',
  setwelcome: 'Задать текст приветствия',
  welcome: 'Включить или выключить приветствие',
  lock: 'Включить фильтр пересылок',
  unlock: 'Выключить фильтр пересылок',
  locks: 'Показать фильтры пересылок',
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
const settingsPages = new Set(['home', 'words', 'wordList', 'linksMenu', 'notices', 'notice', 'rulesMenu', 'welcomeMenu', 'flood', 'reportMenu', 'manual', 'warningMenu', 'restrictionMenu', 'rulesHub', 'chatSettings', 'profanityRule', 'linkRule']);
const panelActions = new Set([...settingsPages, 'simulate', 'wordMode', 'blockAdd', 'blockRemove', 'noticeEdit', 'noticeMute', 'noticeReset', 'rulesClear', 'floodEdit', 'floodOff', 'manualInput', 'check', 'help', 'forward', 'forwardAll', 'profanity', 'links', 'rules', 'welcomeText', 'welcome', 'allow', 'more', 'blocklist', 'blockDelete', 'invites', 'reports', 'journal', 'warnLimit', 'backup', 'export', 'import']);
const toggleActions = new Set(['forward', 'forwardAll', 'profanity', 'links', 'welcome', 'blockDelete', 'invites', 'reports']);
const toggleLabels = {
  forward: 'Пересылки из каналов', forwardAll: 'Все пересылки', profanity: 'Напоминания за мат',
  links: 'Фильтр ссылок на каналы', welcome: 'Приветствие', blockDelete: 'Удаление запрещенных фраз',
  invites: 'Фильтр приглашений', reports: 'Жалобы участников',
};

const ruleCards = {
  forward: 'linkRule:forward', channel: 'linkRule:channel', invite: 'linkRule:invite',
  blocked: 'words', phrase: 'words', profanity: 'profanityRule', flood: 'flood',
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
  let pendingDelete;
  const channelCache = new Map();
  const lastNotice = new Map();
  const lastReport = new Map();

  async function outsideChannel(message, group, chat, diagnostic) {
    for (const name of telegramHandles(message)) {
      if (name === group.username?.toLowerCase() || chat.allowedChannels?.includes(name)) {
        if (diagnostic) diagnostic.exception = 'Ссылка ведет в этот чат или на канал из исключений.';
        continue;
      }
      let cached = channelCache.get(name);
      if (!cached || cached.expires <= now()) {
        try {
          const target = await api('getChat', { chat_id: '@' + name });
          cached = { target, expires: now() + 300_000 };
          if (channelCache.size >= 128) channelCache.clear();
          channelCache.set(name, cached);
        } catch (error) {
          if (diagnostic) diagnostic.unverified = true;
          if (error.code !== 400) console.warn('Не удалось проверить канал: ' + error.message);
          continue;
        }
      }
      if (cached.target.type === 'channel' && cached.target.id !== group.linked_chat_id) return true;
      if (diagnostic && cached.target.id === group.linked_chat_id) diagnostic.exception = 'Ссылка ведет на привязанный канал группы.';
    }
    return false;
  }

  async function evaluateContent(message, group, chat, { edited, report, diagnostic } = {}) {
    const forwarded = message.forward_origin;
    const channel = forwarded?.type === 'channel' && forwarded.chat;
    const linked = Boolean(channel && group.linked_chat_id && channel.id === group.linked_chat_id);
    const allowed = Boolean(channel && chat.allowedChannels?.includes(channel.username?.toLowerCase()));
    const locked = forwarded && (chat.locks?.forward || forwarded.type === 'channel' && chat.locks?.forwardchannel);
    if (locked && !linked && !allowed) return 'forward';
    if (diagnostic && locked && (linked || allowed)) diagnostic.exception = linked
      ? 'Пересылка из привязанного канала группы разрешена.'
      : 'Канал, откуда переслан пост, есть в списке исключений.';
    if (chat.inviteLinks && hasInviteLink(message)) return 'invite';
    if (chat.channelLinks && await outsideChannel(message, group, chat, diagnostic)) return 'channel';
    if (report) return;
    const content = message.text ?? message.caption;
    const blocked = !chat.blockPaused && matchesBlocklist(content, chat.blocklist);
    if (blocked && chat.blockDelete) return 'blocked';
    if (!edited && blocked) return 'phrase';
    if (!edited && chat.profanity && containsProfanity(content)) return 'profanity';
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
      return confirmAction(action, reply, success, failure);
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
    const isDecision = ['save', 'cancel', 'ban', 'banCancel', 'delete', 'deleteCancel'].includes(panelAction);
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
    const prompt = textPrompt;
    if (direct && !addressed && !update.edited_message && (!message.forward_origin || prompt?.command === 'simulate') &&
        message.from?.id === textPrompt?.userId && textPrompt?.expires > now() && !textPrompt.patch &&
        (prompt.command === 'simulate' || message.text?.trim() && !message.text.trimStart().startsWith('/') || textPrompt.command === 'import' && message.document)) {
      command = prompt.command;
      args = message.text?.trim() ?? '';
    }
    const knownCommand = commands.some((entry) => entry.command === command);

    let group = message.chat;
    if (direct) {
      if (!message.from || message.from.is_bot || !command) return;
      if (!knownCommand && !['start', 'panel', 'allowchannels', 'blocklist', 'blockAdd', 'blockRemove', 'noticeEdit', 'simulate'].includes(command)) return reply('Такой команды нет. Отправь /start, чтобы открыть панель.');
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
    const manualReply = (text) => reply(text, { inline_keyboard: [[button('К ручной модерации', 'manual')]] });
    const deleteById = (id) => confirmAction(async () => {
      const result = await deleteMessage(id);
      if (result !== false) await recordEvent(state, chatId, now, `/del · сообщение ${id}`);
      return result;
    }, manualReply, 'Сообщение удалено.', 'Не удалось удалить сообщение. Проверь право Delete Messages, ссылку и возраст сообщения.');
    const toggle = (label, value, action) => button(`${value ? '🟢' : '⚪'} ${label}`, `${action}:${value ? 'off' : 'on'}`);
    const showMenu = (text, inline_keyboard) => api(callback ? 'editMessageText' : 'sendMessage', {
      chat_id: message.chat.id, ...(callback && { message_id: message.message_id }), text, reply_markup: { inline_keyboard },
    });
    const page = (action = 'home', settings = chat, status = '', value = selection) =>
      showSettings(action, { chat: settings, group, menu: showMenu, button, toggle, status, selection: value });
    const showJournal = () => {
      const latest = chat.journal?.slice(-10).reverse().find((event) => Object.hasOwn(ruleCards, event.rule ?? ''));
      return showMenu(formatJournal(chat.journal), [
        ...(latest ? [[button('Открыть последнее сработавшее правило', ruleCards[latest.rule])]] : []),
        [button('К панели', 'home')],
      ]);
    };
    const showPanel = async (settings = chat, status = '') => {
      const needsDelete = settings.channelLinks || settings.inviteLinks || settings.floodLimit ||
        settings.locks?.forward || settings.locks?.forwardchannel ||
        settings.blocklist?.length && settings.blockDelete && !settings.blockPaused;
      let rights = '';
      if (needsDelete) {
        try {
          const member = await api('getChatMember', { chat_id: chatId, user_id: bot.id });
          if (member?.status !== 'creator' && !(member?.status === 'administrator' && member.can_delete_messages)) {
            rights = 'Удаление недоступно: у бота нет права Delete Messages.';
          }
        } catch { rights = 'Telegram не подтвердил право удалять сообщения.'; }
      }
      return page('home', settings, [rights, status].filter(Boolean).join('\n'));
    };

    const sendBackup = () => {
      const form = new FormData();
      form.set('chat_id', String(message.chat.id));
      form.set('document', new Blob([exportSettings(chat)], { type: 'application/json' }), 'rogatik-settings.json');
      form.set('caption', 'Резервная копия настроек группы. /import откроет восстановление.');
      return api('sendDocument', form);
    };

    function askText(command, text, returnPage = 'home', value) {
      textPrompt = { token: String(update.update_id), userId: message.from.id, chatId, command, returnPage, value, expires: now() + 300_000 };
      return reply(text, { inline_keyboard: [[{ text: 'Отмена', callback_data: 'panel:cancel:' + textPrompt.token }]] });
    }

    function draft(patch, preview, label, returnPage = 'home', value) {
      textPrompt = { token: String(update.update_id), userId: message.from.id, chatId, patch, label, returnPage, value, expires: now() + 300_000 };
      return reply('Предпросмотр\n\n' + preview, { inline_keyboard: [[
        { text: 'Сохранить', callback_data: 'panel:save:' + textPrompt.token },
        { text: 'Отмена', callback_data: 'panel:cancel:' + textPrompt.token },
      ]] });
    }

    if (isDecision) {
      const isBan = panelAction === 'ban' || panelAction === 'banCancel';
      const isDelete = panelAction === 'delete' || panelAction === 'deleteCancel';
      const pending = isBan ? pendingBan : isDelete ? pendingDelete : textPrompt;
      if (!pending || pending.token !== selection || pending.chatId !== chatId ||
          pending.userId !== message.from.id || pending.expires <= now()) return reply('Это подтверждение устарело. Открой /start и повтори действие.');
      if (isDelete) {
        pendingDelete = undefined;
        if (panelAction === 'deleteCancel') return page('manual', chat, 'Удаление отменено.');
        return deleteById(pending.messageId);
      }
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
      if (panelAction === 'save' && !pending.patch) return reply('Сначала пришли текст для предпросмотра.');
      if (panelAction === 'save') {
        try { await save(pending.patch); }
        catch (error) {
          console.warn('Не удалось сохранить настройки: ' + error.message);
          return reply('Не удалось сохранить настройки. Черновик остался доступен для повторной попытки.');
        }
        await recordEvent(state, chatId, now, 'Обновлены настройки: ' + pending.label);
      }
      textPrompt = undefined;
      const status = panelAction === 'save' ? 'Настройки сохранены.' : 'Изменения отменены.';
      return pending.returnPage === 'home' ? showPanel(state.get(chatId), status)
        : page(pending.returnPage, state.get(chatId), status, pending.value);
    }
    if (direct && textPrompt?.userId === message.from.id) textPrompt = undefined;
    if (direct && command === 'start') {
      if (pendingBan?.userId === message.from.id) pendingBan = undefined;
      if (pendingDelete?.userId === message.from.id) pendingDelete = undefined;
    }

    if (panelAction && panelAction !== 'help' && panelAction !== 'home') {
      if (settingsPages.has(panelAction)) return page(panelAction);
      switch (panelAction) {
        case 'more': return page('rulesHub');
        case 'simulate': {
          const origin = ['channel', 'invite', 'forward'].includes(selection) ? 'linkRule' : ['words', 'profanityRule', 'rulesHub'].includes(selection) ? selection : 'rulesHub';
          const value = origin === 'linkRule' ? selection : undefined;
          return askText('simulate', 'Проверка правил\n\nПришли одно сообщение, фото с подписью или перешли пост. Я проверю действующие правила как для обычного участника. Проверка пройдет только здесь, в личке.', origin, value);
        }
        case 'wordMode': {
          const patch = wordModePatch(selection);
          if (!patch) return page('words');
          if (selection === 'delete' && !chat.blocklist?.length) {
            return page('words', chat, 'Сначала добавь хотя бы одно слово или фразу.');
          }
          await save(patch);
          await recordEvent(state, chatId, now, 'Изменен режим фильтра слов и фраз.');
          return page('words', state.get(chatId), 'Режим сохранен.');
        }
        case 'noticeEdit':
        case 'noticeMute':
        case 'noticeReset': {
          if (!Object.hasOwn(noticeDefinitions, selection ?? '')) return page('notices');
          if (panelAction === 'noticeEdit') return askText('noticeEdit', noticePrompt(selection), 'notice', selection);
          const muted = panelAction === 'noticeMute';
          const notices = { ...chat.notices };
          if (muted) notices[selection] = false;
          else if (noticeDefinitions[selection].silent) notices[selection] = noticeDefinitions[selection].text;
          else delete notices[selection];
          return draft({ notices }, muted ? 'Бот перестанет отправлять это уведомление.' :
            'Стандартный текст:\n' + noticeDefinitions[selection].text, noticeDefinitions[selection].title, 'notice', selection);
        }
        case 'check': {
          let member;
          try { member = await api('getChatMember', { chat_id: chatId, user_id: bot.id }); }
          catch { return showMenu('Telegram не подтвердил права Рогатика. Проверь, что бот добавлен в группу, и попробуй снова.', [[button('Проверить еще раз', 'check')], [button('К панели', 'home')]]); }
          const admin = ['administrator', 'creator'].includes(member?.status);
          const flag = (name) => admin && (member.status === 'creator' || member[name]) ? 'есть' : 'нет';
          return showMenu(`Проверка прав · «${group.title.trim()}»\n\nАдминистратор: ${admin ? 'да' : 'нет'}.\nDelete Messages: ${flag('can_delete_messages')} · нужно для фильтров и антифлуда.\nBan Users: ${flag('can_restrict_members')} · нужно для мутов и банов.`, [[button('Проверить еще раз', 'check')], [button('К панели', 'home')]]);
        }
        case 'manualInput': {
          const name = selection;
          if (!targetCommands.has(name) && name !== 'del') return page('manual');
          if (name === 'del') return askText(name, 'Пришли ссылку на сообщение в этой группе. Я попрошу подтвердить удаление.', 'manual');
          const instruction = name === 'warn' ? ' После ID можно добавить причину, например 123456789 флуд.'
            : ['ban', 'mute'].includes(name) ? ' Для временного ограничения добавь срок, например 123456789 10m.' : '';
          const parent = ['warn', 'warns', 'unwarn', 'resetwarn'].includes(name) ? 'warningMenu' : 'restrictionMenu';
          return askText(name, 'Пришли числовой ID участника.' + instruction +
            '\n\nЕсли у тебя есть его сообщение, можешь переслать его сюда и ответить на пересылку командой /' + name + '.', parent);
        }
        case 'journal': return showJournal();
        case 'backup': return showMenu('Резервная копия настроек', [[button('Скачать настройки', 'export'), button('Восстановить из файла', 'import')], [button('К панели', 'home')]]);
        case 'export': return sendBackup();
        case 'import': return askText('import', 'Пришли JSON-файл резервной копии Рогатика. Я покажу настройки перед восстановлением.');
        case 'blocklist': return askText('blocklist', 'Пришли весь новый список, по одному слову или фразе на строку. Лимит: 30 записей, до 80 символов каждая. Чтобы убрать все, отправь «очистить».', 'wordList');
        case 'blockAdd': return askText('blockAdd', 'Пришли слова или фразы, которые нужно добавить. По одному на строку, до 80 символов каждое. Рогатик покажет итоговый список перед сохранением.', 'words');
        case 'blockRemove': return askText('blockRemove', 'Пришли слова или фразы, которые хочешь убрать, по одному на строку. Рогатик покажет, что останется в списке.', 'wordList');
        case 'warnLimit': return askText('setwarnlimit', 'Отправь лимит от 1 до 20. Например, 3 означает уведомление при трех предупреждениях, а 3 10m еще и временный мут на 10 минут. Отправь «выключить», чтобы отключить лимит.', 'warningMenu');
        case 'rules': return askText('setrules', 'Отправь новый текст правил одним сообщением.', 'rulesMenu');
        case 'rulesClear': return draft({ rules: '' }, 'Очистить правила чата?', 'правила', 'rulesMenu');
        case 'welcomeText': return askText('setwelcome', 'Отправь новый текст приветствия одним сообщением.', 'welcomeMenu');
        case 'allow': return askText('allowchannels', 'Сейчас: ' + (chat.allowedChannels?.map((name) => '@' + name).join(', ') || 'список пуст') + '\n\nОтправь весь список @имен через пробел или «очистить». Привязанный канал группы уже разрешен.', selection ? 'linkRule' : 'linksMenu', selection);
        case 'floodEdit': return askText('setflood', 'Отправь число от 3 до 50. Рогатик удалит сообщения участника сверх этого лимита за 10 секунд.', 'flood');
        case 'floodOff': return draft({ floodLimit: 0 }, 'Выключить удаление сообщений за частую отправку?', 'антифлуд', 'flood');
      }
      if (toggleActions.has(panelAction) && !['on', 'off'].includes(selection)) return showPanel(chat, 'Панель обновлена.');
      const enabled = selection === 'on';
      const kind = { links: 'channel', invites: 'invite', forward: 'forward', forwardAll: 'forward' }[panelAction];
      const parent = kind ? 'linkRule' : { blockDelete: 'words', profanity: 'profanityRule', reports: 'reportMenu', welcome: 'welcomeMenu' }[panelAction];
      if (panelAction === 'reports' && enabled && !privateOwnerId) return page(parent, chat, 'Для личных жалоб нужен настроенный получатель.');
      if (panelAction === 'forward' && chat.locks?.forward) return page(parent, chat, 'Сначала выключи «Удалять все пересылки».', kind);
      const changes = {
        forward: { locks: { ...chat.locks, forwardchannel: enabled } },
        forwardAll: { locks: { ...chat.locks, forward: enabled } },
        profanity: { profanity: enabled },
        links: { channelLinks: enabled },
        welcome: { welcomeEnabled: enabled },
        blockDelete: { blockDelete: enabled, blockPaused: false },
        invites: { inviteLinks: enabled },
        reports: { reports: enabled },
      }[panelAction];
      if (panelAction === 'welcome' && !chat.welcome && changes.welcomeEnabled) {
        return askText('setwelcome', 'Сначала отправь текст приветствия. Затем включи приветствие в панели.', 'welcomeMenu');
      }
      if (JSON.stringify({ ...chat, ...changes }) !== JSON.stringify(chat)) {
        try { await save(changes); }
        catch (error) {
          console.warn('Не удалось сохранить настройки: ' + error.message);
          return reply('Не удалось изменить настройку. Попробуй еще раз.');
        }
        await recordEvent(state, chatId, now, `${toggleLabels[panelAction]}: ${enabled ? 'вкл.' : 'выкл.'}`);
      }
      return page(parent, state.get(chatId), 'Настройки сохранены.', kind);
    }

    let admin;
    const senderIsAdmin = async () => {
      if (admin !== undefined) return admin;
      admin = message.sender_chat
        ? message.sender_chat.id === chatId
        : message.from ? await isAdmin(chatId, message.from.id) : false;
      return admin;
    };

    async function applyFilter(key, author, deleted) {
      if (deleted && await deleteMessage(message.message_id) === false) return;
      const reason = noticeText(chat, key);
      const event = (deleted ? 'Автомодерация · удаление' : 'Автомодерация · напоминание') +
        (author ? ` · участник ${author.id}` : '') + ' · ' + noticeDefinitions[key].title;
      if (deleted) await recordEvent(state, chatId, now, event, key);
      if (!reason) return;
      const cooldownKey = `${chatId}:${message.message_thread_id ?? 0}:${author?.id ?? message.sender_chat?.id ?? 0}:${key}`;
      if (lastNotice.get(cooldownKey) > now()) return;
      const name = author?.first_name;
      const notice = await api('sendMessage', {
        chat_id: chatId, text: name ? name + ', ' + reason : reason,
        ...(name && { entities: [{ type: 'text_mention', offset: 0, length: name.length, user: author }] }),
        ...(message.is_topic_message && { message_thread_id: message.message_thread_id }),
        link_preview_options: { is_disabled: true },
      });
      if (lastNotice.size >= 512) lastNotice.clear();
      lastNotice.set(cooldownKey, now() + 60_000);
      if (!deleted) await recordEvent(state, chatId, now, event, key);
      if (notice?.message_id) setTimeout(() => deleteMessage(notice.message_id).catch(() => {}), 60_000).unref();
    }

    const author = message.from && !message.from.is_bot && !message.sender_chat ? message.from : undefined;
    if (!direct) {
      const isReport = command === 'report' && chat.reports && privateOwnerId && message.reply_to_message;
      const reason = await evaluateContent(message, group, chat, { edited: Boolean(update.edited_message), report: isReport });
      if (reason && !(await senderIsAdmin())) return applyFilter(reason, author, Boolean(noticeDefinitions[reason].deleted));
    }
    if (update.edited_message) return;

    if (!direct && message.new_chat_members?.some((member) => !member.is_bot) &&
        chat.welcomeEnabled && chat.welcome) {
      return reply(chat.welcome);
    }

    if (!direct && chat.floodLimit && !message.sender_chat && message.from && !message.from.is_bot &&
        command !== 'report' && message.date * 1000 > now() - floodWindow &&
        isFlooding(chatId, message.from.id, chat.floodLimit) && !(await senderIsAdmin())) {
      return applyFilter('flood', author, true);
    }

    const privateOnly = privateGroup && (String(chatId) === privateGroup ||
      `@${group.username?.toLowerCase()}` === privateGroup.toLowerCase());
    if (!direct && !knownCommand) return;
    if (!direct && !publicCommands.has(command) && (privateOnly || !(await senderIsAdmin()))) return;
    if (targetCommands.has(command)) {
      const answer = direct ? (text, markup) => markup ? reply(text, markup) : manualReply(text) : reply;
      return moderateUser(command, args, update.update_id, message, group, chat, save, answer);
    }

    switch (command) {
      case 'simulate': {
        if (!direct || prompt?.command !== 'simulate' || addressed) return;
        const diagnostic = {};
        const reason = await evaluateContent(message, group, chat, { diagnostic });
        const definition = noticeDefinitions[reason];
        const answer = definition && noticeText(chat, reason);
        const decision = definition
          ? (definition.deleted ? 'Бот удалил бы сообщение.' : 'Бот оставил бы сообщение и обработал совпадение.') + '\nПравило · ' + definition.title +
            (answer ? '\n\nОтвет в группе:\nИмя, ' + answer : '\n\nОтвет в группе · без уведомления')
          : diagnostic.unverified
            ? 'Telegram не подтвердил, куда ведет одна из ссылок. Проверка ссылки не дала однозначного результата.'
            : 'Бот оставил бы сообщение.\n' + (diagnostic.exception || 'Активные правила для содержимого не сработали.');
        const card = ruleCards[reason];
        const origin = prompt.value ?? prompt.returnPage;
        const back = prompt.value ? 'linkRule:' + prompt.value : prompt.returnPage;
        return showMenu('Результат проверки\n\n' + decision + '\n\nПроверка для обычного участника. Антифлуд и возможность удаления в группе здесь не проверяются.', [
          ...(card ? [[button('Открыть правило', card)]] : []),
          [button('Проверить еще сообщение', 'simulate:' + origin)],
          [button('Назад', back)],
        ]);
      }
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
          text: 'Справка Рогатика\n\nБольшинство настроек можно изменить кнопками в панели.\n\n' + entries.join('\n') + '\n\nДля действий над участником можно переслать его сообщение сюда и ответить на него командой.',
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
        if (direct) return showJournal();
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
          await api('sendMessage', { chat_id: Number(privateOwnerId), text: report, link_preview_options: { is_disabled: true },
            ...(link && { reply_markup: { inline_keyboard: [[{ text: 'Открыть сообщение', url: link }]] } }), });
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
          return askText(command, command === 'setrules' ? 'Отправь правила следующим сообщением.' : 'Отправь текст приветствия следующим сообщением.', command === 'setrules' ? 'rulesMenu' : 'welcomeMenu');
        }
        if (!args) return reply('Добавь текст после команды /' + command + '.');
        const patch = command === 'setrules' ? { rules: args } : { welcome: args };
        if (direct) {
          if (args.length > 3900) return askText(command, 'Текст слишком длинный. Предел: 3900 символов.', command === 'setrules' ? 'rulesMenu' : 'welcomeMenu');
          return draft(patch, args, command === 'setrules' ? 'правила' : 'текст приветствия', command === 'setrules' ? 'rulesMenu' : 'welcomeMenu');
        }
        await save(patch);
        return reply(command === 'setrules' ? 'Правила сохранены.' : 'Текст сохранен. Включить: /welcome on');
      }
      case 'allowchannels': {
        const names = args.toLowerCase().split(/[\s,]+/).filter(Boolean);
        if (args.toLowerCase() !== 'очистить' && (!names.length || names.length > 30 || names.some((name) => !/^@[a-z][a-z\d_]{3,31}$/.test(name)))) {
          return askText(command, 'Укажи до 30 @имен через пробел или отправь «очистить».', prompt?.returnPage ?? 'linksMenu', prompt?.value);
        }
        const allowedChannels = args.toLowerCase() === 'очистить' ? [] : [...new Set(names.map((name) => name.slice(1)))];
        return draft({ allowedChannels }, 'Разрешенные каналы: ' + (allowedChannels.map((name) => '@' + name).join(', ') || 'список пуст'), 'разрешенные каналы', prompt?.returnPage ?? 'linksMenu', prompt?.value);
      }
      case 'blocklist':
      case 'blockAdd':
      case 'blockRemove': {
        if (!direct) return;
        const replace = command === 'blocklist';
        const clear = replace && args.toLowerCase() === 'очистить';
        const current = chat.blocklist ?? [];
        const entries = clear ? [] : [...new Set(args.split('\n').map(normalizePhrase).filter(Boolean))];
        const parent = command === 'blockAdd' ? 'words' : 'wordList';
        if ((!entries.length && !clear) || entries.length > 30 || entries.some((entry) => entry.length > 80)) {
          return askText(command, 'Введи до 30 слов или фраз, каждая до 80 символов, по одной на строку.', parent);
        }
        const blocklist = replace ? entries : command === 'blockAdd' ? [...new Set([...current, ...entries])]
          : current.filter((entry) => !entries.includes(entry));
        if (blocklist.length > 30) return askText(command, `В списке уже ${current.length} из 30. Удали лишние записи или пришли меньше новых.`, parent);
        if (current.length === blocklist.length && current.every((entry, index) => entry === blocklist[index])) {
          return page(parent, chat, command === 'blockRemove' ? 'Этих записей в списке нет.' : 'Список уже такой. Изменений нет.');
        }
        const after = blocklist.length ? blocklist.map((entry) => '• ' + entry).join('\n') : 'Список будет пуст.';
        const mode = chat.blockPaused ? 'фильтр выключен' : chat.blockDelete ? 'удалять сообщение' : 'напоминать в чате';
        return draft({ blocklist }, 'Черный список после сохранения · ' + blocklist.length + ' из 30\nРежим: ' + mode + '\n\n' + after, 'слова и фразы', parent);
      }
      case 'noticeEdit': {
        const key = prompt?.value;
        if (!Object.hasOwn(noticeDefinitions, key ?? '')) return page('notices');
        if (args.length > noticeMaxLength) return askText(command, 'Слишком длинно. ' + noticePrompt(key), 'notice', key);
        return draft({ notices: { ...chat.notices, [key]: args } }, 'Так бот напишет участнику:\n\nИмя, ' + args, noticeDefinitions[key].title, 'notice', key);
      }
      case 'setwarnlimit': {
        if (!direct) return;
        const match = /^(1\d|20|[1-9])(?:\s+([\da-z]+))?$/.exec(args.toLowerCase());
        const seconds = match?.[2] && durationSeconds(match[2]);
        if (!['off', 'выключить'].includes(args.toLowerCase()) && (!match || match[2] && !seconds)) return askText(command, 'Введи лимит от 1 до 20, например 3 или 3 10m. «Выключить» отключает лимит.', 'warningMenu');
        const warnLimit = Number(match?.[1] ?? 0);
        const warnMuteSeconds = seconds || 0;
        return draft({ warnLimit, warnMuteSeconds }, warnLimit ? `Лимит: ${warnLimit}. ${warnMuteSeconds ? 'При достижении лимита бот выдаст мут на ' + match[2] + '.' : 'При достижении лимита бот предупредит в личке.'}` : 'Отключить лимит предупреждений.', 'лимит предупреждений', 'warningMenu');
      }
      case 'welcome':
        if (!['on', 'off'].includes(args)) return reply('Используй /welcome on или /welcome off.');
        if (args === 'on' && !chat.welcome) return reply('Сначала задай текст через /setwelcome.');
        await save({ welcomeEnabled: args === 'on' });
        return reply(args === 'on' ? 'Приветствия включены.' : 'Приветствия выключены.');
      case 'locks': {
        if (chat.locks?.forward) return reply('Удаляются все пересылки, включая пересылки из каналов.');
        if (chat.locks?.forwardchannel) return reply('Удаляются пересылки из каналов.');
        return reply('Фильтры пересылок выключены.');
      }
      case 'lock':
      case 'unlock':
        if (!['forward', 'forwardchannel'].includes(args)) {
          return reply('Используй /' + command + ' forwardchannel для каналов или /' + command + ' forward для всех пересылок.');
        }
        await save({ locks: { ...chat.locks, [args]: command === 'lock' } });
        if (args === 'forwardchannel' && chat.locks?.forward) {
          return reply('Настройка сохранена. Пока включен запрет всех пересылок, пересылки из каналов тоже удаляются.');
        }
        const scope = args === 'forward' ? 'все пересылки' : 'пересылки из каналов';
        return reply(command === 'lock' ? 'Бот будет удалять ' + scope + '.' : 'Удаление выключено для фильтра «' + scope + '».');
      case 'setflood':
        if (args !== 'off' && !/^(?:[3-9]|[1-4]\d|50)$/.test(args)) {
          if (direct && !addressed) return askText(command, 'Отправь число от 3 до 50. Можно нажать «Отмена», чтобы вернуться к антифлуду.', 'flood');
          return reply('Используй /setflood 3–50 или /setflood off.');
        }
        if (direct && !addressed) return draft({ floodLimit: args === 'off' ? 0 : Number(args) }, args === 'off' ? 'Выключить антифлуд.' : `Антифлуд: ${args} сообщений за 10 секунд. Лишние сообщения будут удаляться.`, 'антифлуд', 'flood');
        await save({ floodLimit: args === 'off' ? 0 : Number(args) });
        return reply(args === 'off' ? 'Антифлуд выключен.' : 'Лимит: ' + args + ' сообщений за 10 секунд.');
      case 'del': {
        if (direct) {
          const link = parseMessageLink(args);
          if (!link) return addressed ? reply('Укажи ссылку на сообщение из этой группы.') :
            askText('del', 'Не распознана ссылка. Пришли ссылку на сообщение в этой группе.', 'manual');
          let matches = messageMatchesChat(link.peer, group);
          if (link.isComment) {
            matches = false;
            if (group.linked_chat_id) {
              try {
                const channel = await api('getChat', { chat_id: group.linked_chat_id });
                matches = messageMatchesChat(link.peer, channel);
              } catch {
                return manualReply('Не удалось проверить связанный канал. Попробуй скопировать ссылку на сообщение из самой группы.');
              }
            }
          }
          if (!matches) return manualReply('Укажи ссылку на сообщение из этой группы.');
          if (addressed) return deleteById(link.messageId);
          pendingDelete = { token: String(update.update_id), userId: message.from.id, chatId, messageId: link.messageId, expires: now() + 120_000 };
          return reply(`Удалить сообщение №${link.messageId} в «${group.title.trim()}»? Вернуть его через бота нельзя.`, {
            inline_keyboard: [[button('Подтвердить удаление', 'delete:' + pendingDelete.token), button('Отмена', 'deleteCancel:' + pendingDelete.token)]],
          });
        }
        if (!message.reply_to_message) return reply('Ответь командой на сообщение, которое нужно удалить.');
        return deleteMessage(message.reply_to_message.message_id);
      }
    }
  };
}
