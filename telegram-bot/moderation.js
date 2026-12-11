import { mediaOf } from './intelligence.js';
import { confirmViolation } from './escalation.js';
import { assessLanguage, defaultCensorWords, describeCensorCase, recordCensorCase } from './censor.js';
import { createContentFilter, normalizePhrase } from './filters.js';
import { durationSeconds, formatJournal, messageLink, recordEvent, runModerationAction } from './policy.js';
import { createMemberModerator, targetCommands } from './members.js';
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
const floodWindow = 10_000;
const groupTypes = new Set(['group', 'supergroup']);
const settingsPages = new Set([
  'home', 'words', 'wordList', 'linksMenu', 'notices', 'notice', 'rulesMenu', 'welcomeMenu',
  'flood', 'reportMenu', 'manual', 'warningMenu', 'restrictionMenu', 'rulesHub',
  'chatSettings', 'profanityRule', 'linkRule', 'censorRule',
]);
const toggles = {
  forward: { lock: 'forwardchannel', page: 'linkRule', kind: 'forward', label: 'Пересылки из каналов' },
  forwardAll: { lock: 'forward', page: 'linkRule', kind: 'forward', label: 'Все пересылки' },
  links: { field: 'channelLinks', page: 'linkRule', kind: 'channel', label: 'Фильтр ссылок на каналы' },
  invites: { field: 'inviteLinks', page: 'linkRule', kind: 'invite', label: 'Фильтр приглашений' },
  profanity: { field: 'profanity', page: 'profanityRule', label: 'Напоминания за мат' },
  welcome: { field: 'welcomeEnabled', page: 'welcomeMenu', label: 'Приветствие' },
  // Existing messages in Telegram can still contain this callback.
  blockDelete: { field: 'blockDelete', page: 'words', label: 'Удаление запрещенных фраз' },
  censor: { field: 'censorEnabled', page: 'censorRule', label: 'Контекстный фильтр' },
  reports: { field: 'reports', page: 'reportMenu', label: 'Жалобы участников' },
};
const panelActions = new Set([
  ...settingsPages, ...Object.keys(toggles),
  'simulate', 'wordMode', 'blockAdd', 'blockRemove', 'noticeEdit', 'noticeMute', 'noticeReset',
  'rulesClear', 'floodEdit', 'floodOff', 'manualInput', 'check', 'help', 'rules', 'welcomeText',
  'allow', 'more', 'blocklist', 'journal', 'censorQueue', 'censorCase', 'censorClose', 'censorRemove', 'censorWords', 'warnLimit', 'backup', 'export', 'import',
]);

const ruleCards = {
  forward: 'linkRule:forward', channel: 'linkRule:channel', invite: 'linkRule:invite',
  blocked: 'words', phrase: 'words', profanity: 'profanityRule', censor: 'censorRule', flood: 'flood',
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

export function createModerator({ api, state, bot, privateGroup, privateOwnerId, readBackup, intelligence, censorDefault = true, now = Date.now }) {
  const flood = new Map();
  let lastSweep = 0;
  let groupCache;
  let textPrompt;
  let pendingBan;
  let pendingDelete;
  const evaluateContent = createContentFilter(api, now);
  const lastNotice = new Map();
  const lastReport = new Map();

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

  const moderateMember = createMemberModerator({
    api, state, bot, now, isAdmin,
    requestBan: (request) => { pendingBan = request; },
  });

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
    const privateOnly = privateGroup && (String(chatId) === privateGroup ||
      `@${group.username?.toLowerCase()}` === privateGroup.toLowerCase());
    const censorActive = Boolean(privateOnly && (chat.censorEnabled ?? censorDefault));
    const save = (patch) => state.save(chatId, { ...state.get(chatId), ...patch });
    const deleteMessage = (id) => api('deleteMessage', { chat_id: chatId, message_id: id });

    const button = (text, action) => ({ text, callback_data: 'panel:' + action });
    const manualReply = (text) => reply(text, { inline_keyboard: [[button('К ручной модерации', 'manual')]] });
    const setCensorStatus = async (id, status) => {
      const current = state.get(chatId).censorCases ?? [];
      await save({ censorCases: current.map((entry) => entry.id === id ? { ...entry, status } : entry) });
    };

    const deleteById = (id, censorCaseId) => runModerationAction(async () => {
      const result = await deleteMessage(id);
      if (result !== false) {
        if (censorCaseId) {
          const entry = state.get(chatId).censorCases?.find(x => x.id === censorCaseId);
          await setCensorStatus(censorCaseId, 'removed');
          if (entry) {
            if (entry.mediaKey) await save({ censorBlockedMedia: [...new Set([...(state.get(chatId).censorBlockedMedia ?? []), entry.mediaKey])].slice(-500) });
            if (intelligence) {
              const outcome = await confirmViolation({ state, api, chatId, entry, now });
              if (outcome) await reply(outcome);
            }
          }
        }
        await recordEvent(state, chatId, now, `/del · сообщение ${id}`, censorCaseId ? 'censor' : undefined);
      }
      return result;
    }, manualReply, 'Сообщение удалено.', 'Не удалось удалить сообщение. Проверь право Delete Messages, ссылку и возраст сообщения.');
    const toggle = (label, value, action) => button(`${value ? '🟢' : '⚪'} ${label}`, `${action}:${value ? 'off' : 'on'}`);
    const showMenu = (text, inline_keyboard) => api(callback ? 'editMessageText' : 'sendMessage', {
      chat_id: message.chat.id, ...(callback && { message_id: message.message_id }), text, reply_markup: { inline_keyboard },
    });
    const page = (action = 'home', settings = chat, status = '', value = selection) =>
      showSettings(action, { chat: settings, group, menu: showMenu, button, toggle, status, selection: value,
        censorActive: Boolean(privateOnly && (settings.censorEnabled ?? censorDefault)) });
    const showJournal = () => {
      const latest = chat.journal?.slice(-10).reverse().find((event) => Object.hasOwn(ruleCards, event.rule ?? ''));
      return showMenu(formatJournal(chat.journal), [
        ...(latest ? [[button('Открыть последнее сработавшее правило', ruleCards[latest.rule])]] : []),
        [button('К панели', 'home')],
      ]);
    };
    const showPanel = async (settings = chat, status = '') => {
      const needsDelete = privateOnly && (settings.censorEnabled ?? censorDefault) || settings.channelLinks || settings.inviteLinks || settings.floodLimit ||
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
        if (pending.censorCaseId && !chat.censorCases?.some(({ id, status }) => id === pending.censorCaseId && status === 'review')) {
          return reply('Этот случай уже обработан или отсутствует в очереди.');
        }
        return deleteById(pending.messageId, pending.censorCaseId);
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
        return moderateMember({ command: 'ban', args: pending.args, updateId: update.update_id, message, group, chat, save, reply, approvedBan: true });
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
        case 'censorWords':
          return showMenu('Стартовый словарь фильтра\n\n' + defaultCensorWords.join(', '), [[button('Назад', 'censorRule')], [button('Свой список', 'words')]]);
        case 'censorQueue': {
          const pending = (chat.censorCases ?? []).filter(({ status }) => status === 'review').reverse();
          const lastPage = Math.max(0, Math.ceil(pending.length / 8) - 1);
          const index = /^\d+$/.test(selection ?? '') ? Math.min(lastPage, Number(selection)) : 0;
          const navigation = [
            ...(index > 0 ? [button('Новее', 'censorQueue:' + (index - 1))] : []),
            ...(index < lastPage ? [button('Старее', 'censorQueue:' + (index + 1))] : []),
          ];
          return showMenu('На проверке\n\n' + (pending.length ? `Открытых случаев: ${pending.length}. Время в UTC.` : 'Список пуст.'), [
            ...pending.slice(index * 8, index * 8 + 8).map((entry) => [button(entry.at.slice(11, 16) + ' · ' + entry.author.slice(0, 40), 'censorCase:' + entry.id)]),
            ...(navigation.length ? [navigation] : []),
            [button('К фильтру', 'censorRule')],
          ]);
        }
        case 'censorCase':
        case 'censorClose':
        case 'censorRemove': {
          const entry = chat.censorCases?.find(({ id }) => id === selection);
          if (!entry || entry.status !== 'review') return reply('Этот случай уже обработан или отсутствует в очереди.');
          if (panelAction === 'censorClose') {
            await setCensorStatus(entry.id, 'closed');
            return reply('Случай закрыт. В группе ничего не изменилось.');
          }
          if (panelAction === 'censorRemove') {
            pendingDelete = { token: String(update.update_id), userId: message.from.id, chatId, messageId: entry.messageId,
              censorCaseId: entry.id, expires: now() + 120_000 };
            return reply('Удалить сообщение из группы? Оно может быть уже изменено автором. Сначала проверь его по ссылке.', {
              inline_keyboard: [[button('Подтвердить удаление', 'delete:' + pendingDelete.token), button('Отмена', 'deleteCancel:' + pendingDelete.token)]],
            });
          }
          return sendCensorCase(message.chat.id, entry, 'На проверке · сообщение осталось в группе');
        }
        case 'simulate': {
          const origin = ['channel', 'invite', 'forward'].includes(selection) ? 'linkRule' : ['words', 'profanityRule', 'rulesHub', 'censorRule'].includes(selection) ? selection : 'rulesHub';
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
      const setting = toggles[panelAction];
      if (!setting) return;
      if (selection !== 'on' && selection !== 'off') return showPanel(chat, 'Панель обновлена.');
      const enabled = selection === 'on';
      const { lock, field, page: parent, kind, label } = setting;
      if (panelAction === 'reports' && enabled && !privateOwnerId) return page(parent, chat, 'Для личных жалоб нужен настроенный получатель.');
      if (panelAction === 'forward' && chat.locks?.forward) return page(parent, chat, 'Сначала выключи «Удалять все пересылки».', kind);
      if (panelAction === 'welcome' && enabled && !chat.welcome) {
        return askText('setwelcome', 'Сначала отправь текст приветствия. Затем включи приветствие в панели.', 'welcomeMenu');
      }
      const changed = lock ? chat.locks?.[lock] !== enabled
        : chat[field] !== enabled || (panelAction === 'blockDelete' && chat.blockPaused !== false);
      if (changed) {
        const changes = lock ? { locks: { ...chat.locks, [lock]: enabled } } : { [field]: enabled };
        if (panelAction === 'blockDelete') changes.blockPaused = false;
        try { await save(changes); }
        catch (error) {
          console.warn('Не удалось сохранить настройки: ' + error.message);
          return reply('Не удалось изменить настройку. Попробуй еще раз.');
        }
        await recordEvent(state, chatId, now, `${label}: ${enabled ? 'вкл.' : 'выкл.'}`);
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
      const event = (deleted ? 'Автомодерация · удаление' : 'Автомодерация · напоминание') +
        (author ? ` · участник ${author.id}` : '') + ' · ' + noticeDefinitions[key].title;
      if (deleted) await recordEvent(state, chatId, now, event, key);
      if (await sendGroupNotice(key, author) && !deleted) await recordEvent(state, chatId, now, event, key);
    }

    async function sendGroupNotice(key, author) {
      const reason = noticeText(chat, key);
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
      if (notice?.message_id) setTimeout(() => deleteMessage(notice.message_id).catch(() => {}), 60_000).unref();
      return true;
    }

    async function sendCensorCase(ownerId, entry, heading, nextAction = true) {
      const link = messageLink(group, entry.messageId);
      const buttons = [
        ...(link ? [[{ text: 'Открыть сообщение', url: link }]] : []),
        ...(nextAction ? [[button('Удалить после проверки', 'censorRemove:' + entry.id), button('Оставить', 'censorClose:' + entry.id)]] : []),
      ];
      const header = describeCensorCase(entry, heading) + '\n\nТекст сообщения:\n';
      const parts = [header];
      for (const character of entry.text) {
        if (parts.at(-1).length + character.length > 4096) parts.push('');
        parts[parts.length - 1] += character;
      }
      for (const [index, text] of parts.entries()) {
        const result = await api('sendMessage', { chat_id: ownerId, text,
          link_preview_options: { is_disabled: true },
          ...(index === parts.length - 1 && buttons.length && { reply_markup: { inline_keyboard: buttons } }),
        });
        if (result === false) return false;
      }
      return true;
    }

    async function processCensor(assessment, author) {
      const entry = recordCensorCase(message, assessment, update.update_id, now);
      const media = mediaOf(message);
      if (media && assessment.media) entry.mediaKey = media.key;
      const cases = chat.censorCases ?? [];
      if (cases.some((previous) => previous.id === entry.id || previous.messageId === entry.messageId && previous.text === entry.text)) return;
      await save({ censorCases: [...cases.slice(-39), entry] });
      let ownerId;
      try {
        ownerId = Number(privateOwnerId) || (await api('getChatAdministrators', { chat_id: chatId }))
          .find(({ status }) => status === 'creator')?.user.id;
        if (!ownerId) return;
        const delivered = await sendCensorCase(ownerId, entry, assessment.review
          ? 'На проверке · сообщение оставлено в группе'
          : 'Явное нарушение · бот попробует удалить сообщение', assessment.review);
        if (delivered === false) return;
        if (media) {
          try { await api('copyMessage', { chat_id: ownerId, from_chat_id: chatId, message_id: message.message_id }); }
          catch { return; }
        }
        if (assessment.review) return;
      } catch (error) {
        console.warn('Цензор: не удалось доставить уведомление владельцу (' + (error.code ?? 'API') + ')');
        return;
      }
      try {
        if (await deleteMessage(entry.messageId) === false) throw new Error('Telegram отклонил удаление');
      } catch {
        return api('sendMessage', { chat_id: ownerId, text: 'Telegram не подтвердил удаление. Случай оставлен на проверке.',
          reply_markup: { inline_keyboard: [[button('Открыть случай', 'censorCase:' + entry.id)]] } }).catch(() => {});
      }
      await setCensorStatus(entry.id, 'removed');
      await recordEvent(state, chatId, now, 'Автомодерация · удаление · ' + assessment.reason, 'censor');
      if (intelligence) {
        const outcome = await confirmViolation({ state, api, chatId, entry, now });
        if (outcome) await api('sendMessage', { chat_id: ownerId, text: outcome }).catch(() => {});
      }
      await sendGroupNotice('censor', author);
    }

    const author = message.from && !message.from.is_bot && !message.sender_chat ? message.from : undefined;
    if (!direct) {
      const isReport = command === 'report' && chat.reports && privateOwnerId && message.reply_to_message;
      const reason = await evaluateContent(message, group, chat, { edited: Boolean(update.edited_message), report: isReport, skipProfanity: censorActive });
      const languageRule = !reason || reason === 'blocked' || reason === 'phrase';
      if (censorActive && languageRule && !isReport && !message.from?.is_bot) {
        const media = mediaOf(message);
        let assessment = assessLanguage(message, reason);
        if (media?.key && chat.censorBlockedMedia?.includes(media.key)) assessment = { review: false, media: true, reason: 'Медиа ранее запрещено модератором' };
        if (assessment && !(await senderIsAdmin())) intelligence?.remember?.(message, chatId);
        if (!assessment && intelligence && (media || message.text || message.caption) && !(await senderIsAdmin())) assessment = await intelligence(message, chatId);
        if (assessment && !(await senderIsAdmin())) {
          return processCensor(assessment, author);
        }
      } else if (reason && !(await senderIsAdmin())) {
        return applyFilter(reason, author, Boolean(noticeDefinitions[reason].deleted));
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
      return applyFilter('flood', author, true);
    }

    if (!direct && !knownCommand) return;
    if (!direct && !publicCommands.has(command) && (privateOnly || !(await senderIsAdmin()))) return;
    if (targetCommands.has(command)) {
      const answer = direct ? (text, markup) => markup ? reply(text, markup) : manualReply(text) : reply;
      return moderateMember({ command, args, updateId: update.update_id, message, group, chat, save, reply: answer });
    }

    switch (command) {
      case 'simulate': {
        if (!direct || prompt?.command !== 'simulate' || addressed) return;
        const diagnostic = {};
        let reason = await evaluateContent(message, group, chat, { diagnostic, skipProfanity: censorActive });
        let assessment = censorActive && (!reason || reason === 'blocked' || reason === 'phrase') ? assessLanguage(message, reason) : undefined;
        if (censorActive && (!reason || reason === 'blocked' || reason === 'phrase') && !assessment && intelligence) {
          const media = mediaOf(message);
          assessment = media?.key && chat.censorBlockedMedia?.includes(media.key)
            ? { review: false, media: true, reason: 'Медиа ранее запрещено модератором' }
            : await intelligence(message, chatId, { preview: true });
        }
        if (assessment) reason = 'censor';
        const definition = noticeDefinitions[reason];
        const answer = definition && noticeText(chat, reason);
        const decision = assessment?.review
          ? 'Бот оставил бы сообщение и отправил тебе на проверку.\nПричина · ' + assessment.reason + '\nОтвет в группе · без уведомления'
          : definition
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
