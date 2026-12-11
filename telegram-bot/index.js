import { createIntelligence } from './intelligence.js';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { commands, createModerator, groupCommands } from './moderation.js';
import { openState } from './state.js';
import { maxBackupBytes } from './backup.js';

const token = process.env.TELEGRAM_BOT_TOKEN;
const stateFile = process.env.TELEGRAM_STATE_FILE ||
  fileURLToPath(new URL('./data/moderation.json', import.meta.url));

async function api(method, params = {}, signal) {
  let result;
  try {
    const timeout = AbortSignal.timeout(method === 'getUpdates' ? 40_000 : 10_000);
    const multipart = params instanceof FormData;
    const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: multipart ? undefined : { 'Content-Type': 'application/json' },
      body: multipart ? params : JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    result = await response.json();
  } catch {
    // Fetch errors can carry the request URL, which includes the token.
    throw new Error(method + ': Telegram недоступен или вернул некорректный ответ');
  }
  if (!result.ok) {
    if (method === 'editMessageText' && result.error_code === 400 &&
        result.description?.startsWith('Bad Request: message is not modified')) return true;
    throw Object.assign(new Error(method + ': Telegram API ' + result.error_code), {
      code: result.error_code,
      retryAfter: result.parameters?.retry_after,
    });
  }
  return result.result;
}

async function downloadMedia(media) {
  const limit = 10 * 1024 * 1024;
  if (media.file_size > limit) throw new Error('media too large');
  const file = await api('getFile', { file_id: media.file_id });
  if (!/^[a-z_]+\/[\w.-]+$/.test(file.file_path ?? '')) throw new Error('invalid media path');
  try {
    const response = await fetch('https://api.telegram.org/file/bot' + token + '/' + file.file_path,
      { signal: AbortSignal.timeout(12000), redirect: 'error' });
    if (!response.ok || !response.body) throw new Error();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch { throw new Error('media download failed'); }
}

async function readBackup(document) {
  if (!Number.isSafeInteger(document.file_size) || document.file_size < 1 || document.file_size > maxBackupBytes) throw new Error('Недопустимый размер файла');
  const file = await api('getFile', { file_id: document.file_id });
  if (!/^documents\/[\w.-]+$/.test(file.file_path ?? '') || file.file_path.endsWith('/..')) throw new Error('Недопустимый путь файла');
  try {
    const response = await fetch('https://api.telegram.org/file/bot' + token + '/' + file.file_path,
      { signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!response.ok || !response.body) throw new Error();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxBackupBytes) throw new Error();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    throw new Error('Не удалось загрузить резервную копию');
  }
}

async function main() {
  if (!/^\d+:[\w-]+$/.test(token ?? '')) {
    throw new Error('Укажи TELEGRAM_BOT_TOKEN в переменных окружения');
  }

  const state = await openState(stateFile);
  const bot = await api('getMe');
  const webhook = await api('getWebhookInfo');
  if (webhook.url) throw new Error('У этого бота уже настроен webhook. Для polling нужен свободный токен.');
  await api('setMyCommands', { commands, scope: { type: 'all_group_chats' } });
  const privateGroup = process.env.TELEGRAM_PRIVATE_GROUP?.trim();
  const privateOwnerId = process.env.TELEGRAM_PRIVATE_OWNER_ID?.trim();
  if (privateGroup) {
    const start = { command: 'start', description: 'Управлять группой в личке' };
    await api('setMyCommands', {
      commands: [start],
      scope: { type: 'all_private_chats' },
    });
    try {
      const group = await api('getChat', { chat_id: privateGroup });
      await api('setMyCommands', { commands: groupCommands, scope: { type: 'chat', chat_id: group.id } });
    } catch (error) {
      console.warn('Не удалось обновить меню команд группы: ' + error.message);
    }
    if (privateOwnerId) {
      try {
        await api('setMyCommands', {
          commands: [start, ...commands], scope: { type: 'chat', chat_id: Number(privateOwnerId) },
        });
      } catch (error) {
        console.warn('Не удалось обновить меню команд в личке: ' + error.message);
      }
    }
  }
  const handle = createModerator({ api, state, bot, privateGroup, privateOwnerId, readBackup, intelligence: createIntelligence({ download: downloadMedia }) });
  const shutdown = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => shutdown.abort());
  }

  console.log('Telegram-бот @' + bot.username + ' запущен');
  let offset;
  while (!shutdown.signal.aborted) {
    let updates;
    try {
      updates = await api('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'edited_message', 'callback_query'],
      }, shutdown.signal);
    } catch (error) {
      if (shutdown.signal.aborted) break;
      if (error.code === 401 || error.code === 409) throw error;
      console.error(error.message);
      await delay((error.retryAfter ?? 3) * 1000, undefined, { signal: shutdown.signal }).catch(() => {});
      continue;
    }
    for (const update of updates) {
      if (shutdown.signal.aborted) break;
      try {
        await handle(update);
      } catch (error) {
        console.error('Ошибка обработки обновления ' + update.update_id + ': ' + error.message);
      }
      offset = update.update_id + 1;
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
