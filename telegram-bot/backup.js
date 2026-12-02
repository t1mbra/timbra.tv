import { normalizePhrase } from './filters.js';
import { noticeDefinitions, noticeMaxLength } from './notices.js';

const enabledFlags = ['profanity', 'channelLinks', 'inviteLinks', 'blockDelete', 'reports', 'welcomeEnabled'];
const lockNames = ['forward', 'forwardchannel'];
const boundedString = (value, max) => typeof value === 'string' && value.length <= max;
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const list = (value, valid) => Array.isArray(value) && value.length <= 30 && value.every(valid);
const noticeKeys = Object.keys(noticeDefinitions);
const validNotices = (value) => value === undefined || value && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([key, text]) => Object.hasOwn(noticeDefinitions, key) &&
    (text === false || boundedString(text, noticeMaxLength) && Boolean(text.trim())));
const format = 'rogatik-settings-v1';
export const maxBackupBytes = 64 * 1024;

export function exportSettings(chat) {
  return JSON.stringify({ format, settings: {
    ...Object.fromEntries(enabledFlags.map((key) => [key, Boolean(chat[key])])),
    locks: Object.fromEntries(lockNames.map((key) => [key, Boolean(chat.locks?.[key])])),
    rules: chat.rules ?? '', welcome: chat.welcome ?? '',
    allowedChannels: chat.allowedChannels ?? [], blocklist: chat.blocklist ?? [],
    blockPaused: Boolean(chat.blockPaused),
    ...(chat.censorEnabled !== undefined && { censorEnabled: chat.censorEnabled }),
    notices: Object.fromEntries(noticeKeys.filter((key) => chat.notices?.[key] !== undefined).map((key) => [key, chat.notices[key]])),
    floodLimit: chat.floodLimit ?? 0, warnLimit: chat.warnLimit ?? 0, warnMuteSeconds: chat.warnMuteSeconds ?? 0,
  } }, null, 2);
}

export function parseSettings(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return; }
  const s = parsed?.settings;
  if (parsed?.format !== format || !s || !lockNames.every((key) => typeof s.locks?.[key] === 'boolean') ||
      !enabledFlags.every((key) => typeof s[key] === 'boolean') || !boundedString(s.rules, 3900) || !boundedString(s.welcome, 3900) ||
      !list(s.allowedChannels, (name) => typeof name === 'string' && /^[a-z][a-z\d_]{3,31}$/.test(name)) ||
      !list(s.blocklist, (entry) => boundedString(entry, 80) && entry && normalizePhrase(entry) === entry) ||
      (s.censorEnabled !== undefined && typeof s.censorEnabled !== 'boolean') ||
      (s.blockPaused !== undefined && typeof s.blockPaused !== 'boolean') || !validNotices(s.notices) ||
      !(s.floodLimit === 0 || integer(s.floodLimit, 3, 50)) || !integer(s.warnLimit, 0, 20) ||
      !(s.warnMuteSeconds === 0 || integer(s.warnMuteSeconds, 60, 365 * 86400)) ||
      (s.welcomeEnabled && !s.welcome.trim()) || (!s.warnLimit && s.warnMuteSeconds)) return;
  return JSON.parse(exportSettings(s)).settings;
}

export function backupSummary(s) {
  const on = (x) => x ? 'вкл.' : 'выкл.';
  return [
    `Пересылки: из каналов ${on(s.locks.forwardchannel)}, все ${on(s.locks.forward)}`,
    `Мат ${on(s.profanity)} · ссылки ${on(s.channelLinks)} · приглашения ${on(s.inviteLinks)}`,
    `Запрещенных фраз: ${s.blocklist.length} (${s.blockPaused ? 'выключен' : s.blockDelete ? 'удаление' : 'напоминание'}). Исключений: ${s.allowedChannels.length}.`,
    `Правила: ${s.rules ? s.rules.slice(0, 110) : 'пусто'}`,
    `Приветствие ${on(s.welcomeEnabled)}: ${s.welcome ? s.welcome.slice(0, 110) : 'пусто'}`,
    `Жалобы ${on(s.reports)} · антифлуд ${s.floodLimit || 'выкл.'} · лимит предупреждений ${s.warnLimit || 'выкл.'}`,
    `Автоматический мут: ${s.warnMuteSeconds ? s.warnMuteSeconds / 60 + ' мин' : 'выкл.'}`,
    'Измененные уведомления: ' + (Object.keys(s.notices ?? {}).map((key) => noticeDefinitions[key].title).join(', ') || 'нет'),
  ].join('\n');
}
