import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createModerator } from './moderation.js';
import { openState } from './state.js';

const channel = { id: -100193, type: 'channel', username: 'linked_channel' };
const group = { id: -100123, type: 'supergroup', username: 'example_group', title: 'Example Group', linked_chat_id: channel.id };
const bot = { id: 99, username: 'rogatik_bot' };
const channelForward = { forward_origin: { type: 'channel' } };
const command = (text) => ({ text, entities: [{ offset: 0, type: 'bot_command' }] });

async function setup(t, privateGroup, privateOwnerId, censorDefault = false, intelligence) {
  const directory = await mkdtemp(join(tmpdir(), 'rogatik-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'moderation.json');
  const calls = [];
  let failure;
  const api = async (method, args) => {
    calls.push(args instanceof FormData ? { method, form: args } : { method, ...args });
    if (method === failure || typeof failure === 'function' && failure(method, args)) throw Object.assign(new Error('Telegram API 403'), { code: 403 });
    if (method === 'getChatMember') {
      if (args.user_id === bot.id) return { status: 'administrator', can_delete_messages: true, can_restrict_members: false };
      return { status: args.user_id === 1 ? 'administrator' : 'member' };
    }
    if (method === 'getChat') {
      if (args.chat_id === channel.id || args.chat_id === '@linked_channel') return channel;
      if (args.chat_id === '@foreign_channel') return { id: -100456, type: 'channel', username: 'foreign_channel' };
      return group;
    }
    if (method === 'getChatAdministrators') {
      return [{ status: 'creator', user: { id: 1 } }, { status: 'administrator', user: { id: 3 } }];
    }
  };
  const at = Date.now();
  let handle;
  const restart = async () => {
    handle = createModerator({ api, bot, privateGroup, privateOwnerId, censorDefault, intelligence, state: await openState(file), now: () => at });
  };
  await restart();
  let nextId = 0;
  const send = async (extra, sender = 2, updateId, edited = false) => {
    calls.length = 0;
    const message = {
      chat: group, from: { id: sender }, date: Math.floor(at / 1000),
      message_id: ++nextId, ...extra,
    };
    await handle({ update_id: updateId ?? nextId, [edited ? 'edited_message' : 'message']: message });
    return calls.map((call) => call.method);
  };
  const callback = async (action, id = 1) => {
    calls.length = 0;
    await handle({ update_id: ++nextId, callback_query: {
      id: String(nextId), from: { id }, data: 'panel:' + action, message: { message_id: 5, chat: { id, type: 'private' } },
    } });
  };
  return { send, callback, restart, calls, readState: async () => (await openState(file)).get(group.id), reject: (method) => { failure = method; } };
}

const clicked = (calls, text) => calls.at(-1).reply_markup.inline_keyboard.flat().find((button) => button.text === text).callback_data.slice(6);

test('channel lock survives restart, applies only to regular members, and can be disabled', async (t) => {
  const { send, restart } = await setup(t);
  assert.deepEqual(await send(command('/lock forwardchannel')), ['getChatMember']);
  assert.deepEqual(await send(channelForward), []);
  assert.deepEqual(await send(command('/lock@rogatik_bot forwardchannel'), 1), ['getChatMember', 'sendMessage']);
  await restart();
  assert.deepEqual(await send(channelForward), ['getChatMember', 'deleteMessage', 'sendMessage']);
  assert.deepEqual(await send({ ...channelForward, sender_chat: { id: -100999 } }), ['deleteMessage', 'sendMessage']);
  assert.deepEqual(await send({ forward_origin: { type: 'user' } }), []);
  assert.deepEqual(await send({ text: 'https://t.me/some_channel/123' }), []);
  assert.deepEqual(await send(channelForward, 1), ['getChatMember']);
  assert.deepEqual(await send({ ...channelForward, is_automatic_forward: true }), []);
  await send(command('/unlock forwardchannel'), 1);
  assert.deepEqual(await send(channelForward), []);
});

test('private setup is owner-only, replies privately, and changes only the configured group', async (t) => {
  const { send, restart, calls } = await setup(t, '@example_group');
  const direct = (text, id = 1) => ({ ...command(text), chat: { id, type: 'private' } });
  assert.deepEqual(await send(direct('/lock forwardchannel', 3), 3), ['getChat', 'getChatAdministrators', 'getChatMember', 'sendMessage']);
  assert.equal(calls.at(-1).chat_id, 3);
  assert.equal(calls.at(-1).text, 'Команды управления доступны только с аккаунта владельца группы.');
  assert.deepEqual(await send(command('/lock forwardchannel'), 1), []);
  assert.deepEqual(await send(channelForward), []);
  await send(direct('/start'), 1);
  assert.match(calls.at(-1).text, /Управление группой «Example Group»/);
  assert.equal(calls.at(-1).chat_id, 1);
  await send(direct('/lock forwardchannel'), 1);
  assert.equal(calls.at(-1).chat_id, 1);
  assert.equal(calls.at(-1).text, 'Бот будет удалять пересылки из каналов.');
  await restart();
  await send({ chat: { id: 1, type: 'private' }, text: ' /locks ' }, 1);
  assert.equal(calls.at(-1).text, 'Удаляются пересылки из каналов.');
  assert.equal(calls.at(-1).chat_id, 1);
  await send({ chat: { id: 1, type: 'private' }, text: '/typo' }, 1);
  assert.match(calls.at(-1).text, /Отправь \/start/);
  await send(channelForward);
  assert.equal(calls.at(-2).method, 'deleteMessage');
  assert.equal(calls.at(-2).chat_id, group.id);
  assert.deepEqual(await send({ ...channelForward, chat: { id: -100321, type: 'supergroup' } }), []);
  await send(direct('/warn 2'), 1);
  assert.equal(calls.at(-1).text, 'Предупреждений у участника: 1.');
  await send(direct('/del https://t.me/other_group/17'), 1);
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage'));
  await send(direct('/del https://t.me/c/123/9/17'), 1);
  assert.deepEqual(calls.at(-2), { method: 'deleteMessage', chat_id: group.id, message_id: 17 });
  assert.equal(calls.at(-1).chat_id, 1);
});

test('private buttons persist settings, exclude outsiders, and support follow-up text', async (t) => {
  const { send, callback, restart, calls } = await setup(t, '@example_group', '1');
  const dm = (text, extra) => send({ chat: { id: 1, type: 'private' }, text, ...extra }, 1);
  await dm('/start');
  await callback(clicked(calls, 'Правила модерации'));
  await callback(clicked(calls, 'Мат · выкл.'));
  assert.ok(calls.at(-1).reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'panel:profanity:on'));
  await callback('profanity:on', 2);
  assert.ok(!calls.some(({ method }) => method === 'editMessageText'));
  await callback('rules');
  await dm('Без мата');
  await callback(clicked(calls, 'Сохранить'));
  await callback('profanity:on');
  assert.equal(calls.at(-1).method, 'editMessageText');
  assert.ok(calls.at(-1).reply_markup.inline_keyboard.flat().some((b) => b.text.startsWith('🟢 Напоминание за мат')));
  await restart();
  await dm('/rules');
  assert.equal(calls.at(-1).text, 'Без мата');
  assert.deepEqual(await send({ text: 'рубля' }), []);
  assert.deepEqual(await send({ text: 'блять' }), ['getChatMember', 'sendMessage']);
  assert.match(calls.at(-1).text, /без мата/);
  await callback('links:on');
  const link = (text) => ({ text, entities: [{ offset: 0, length: text.length, type: 'url' }] });
  assert.deepEqual(await send(link('https://t.me/linked_channel/10')), ['getChat']);
  await send(link('https://t.me/foreign_channel/10'));
  assert.ok(calls.some(({ method }) => method === 'deleteMessage'));
  await callback('allow');
  await dm('@foreign_channel');
  await callback(clicked(calls, 'Сохранить'));
  assert.deepEqual(await send(link('https://t.me/foreign_channel/10')), []);
});

test('message links resolve to the right group and failed moderation is reported privately', async (t) => {
  const { send, calls, reject } = await setup(t, '@example_group', '1');
  const dm = (text, extra) => send({ chat: { id: 1, type: 'private' }, text, ...extra }, 1);
  await dm('/del https://t.me/example_group/19?thread=4');
  assert.equal(calls.find(({ method }) => method === 'deleteMessage').message_id, 19);
  await dm('/del https://t.me/linked_channel/10?comment=42');
  assert.equal(calls.find(({ method }) => method === 'deleteMessage').message_id, 42);
  await dm('/del https://t.me/foreign_channel/10?comment=42');
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage'));
  await dm('/warn', { reply_to_message: { forward_origin: { type: 'user', sender_user: { id: 2 } } } });
  assert.match(calls.at(-1).text, /^Предупреждений у участника: 1\./);
  reject('deleteMessage');
  await dm('/del https://t.me/example_group/19');
  assert.match(calls.at(-1).text, /Delete Messages/);
  assert.equal(calls.at(-1).chat_id, 1);
  reject('restrictChatMember');
  await dm('/mute 2');
  assert.match(calls.at(-1).text, /Ban Users/);
});

test('a verified owner ID works independently of the administrator lookup', async (t) => {
  const { send, calls } = await setup(t, '@example_group', '2');
  const direct = (id) => ({ chat: { id, type: 'private' }, text: '/locks' });
  assert.deepEqual(await send(direct(1), 1), ['sendMessage']);
  assert.match(calls.at(-1).text, /только с аккаунта владельца/);
  assert.deepEqual(await send(direct(2), 2), ['getChat', 'sendMessage']);
  assert.equal(calls.at(-1).text, 'Фильтры пересылок выключены.');
  assert.equal(calls.at(-1).chat_id, 2);
});

test('moderation and settings are scoped to the group and the intended bot', async (t) => {
  const { send, restart, calls } = await setup(t);
  await send(command('/setrules Будьте добры друг к другу.'), 1);
  await restart();
  await send(command('/rules'));
  assert.equal(calls.at(-1).text, 'Будьте добры друг к другу.');
  await send({ ...command('/rules'), chat: { ...group, id: -100321 } });
  assert.equal(calls.at(-1).text, 'Правила пока не заданы.');
  assert.deepEqual(await send(command('/setrules@another_bot Другие правила'), 1), []);
  const referenced = { message_id: 10, from: { id: 3 } };
  await send({ ...command('/warn'), reply_to_message: referenced }, 1, 100);
  await restart();
  await send({ ...command('/warn'), reply_to_message: referenced }, 1, 100);
  await send({ ...command('/warns'), reply_to_message: referenced }, 1);
  assert.match(calls.at(-1).text, /^Предупреждений у участника: 1\./);
  await send({ ...command('/ban'), reply_to_message: { from: { id: 1 } } }, 1);
  assert.ok(!calls.some((call) => call.method === 'banChatMember'));
  await send({ ...command('/mute'), reply_to_message: referenced }, 1);
  assert.equal(calls.find((call) => call.method === 'restrictChatMember').permissions.can_send_messages, false);
  await send(command('/unmute 3'), 1);
  assert.equal(calls.find((call) => call.method === 'restrictChatMember').permissions.can_send_messages, true);
});

test('stale buttons set an explicit state and edits require the most recent draft', async (t) => {
  const { send, callback, calls, readState } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  await callback('forwardAll:on');
  const enabled = await readState();
  await callback('forwardAll:on');
  assert.deepEqual(await readState(), enabled);
  assert.equal(enabled.locks.forward, true);
  await callback('forwardAll');
  assert.equal((await readState()).locks.forward, true);
  await callback('forward:on');
  assert.equal((await readState()).locks.forwardchannel, undefined);
  await dm('/setrules Тестовые правила');
  const old = clicked(calls, 'Сохранить');
  assert.equal((await readState()).rules, undefined);
  await dm('/setrules Настоящие правила');
  const current = clicked(calls, 'Сохранить');
  await callback(old);
  assert.match(calls.at(-1).text, /устарело/);
  await callback(current, 2);
  assert.equal((await readState()).rules, undefined);
  await callback(current);
  assert.equal((await readState()).rules, 'Настоящие правила');
});

test('ban confirmation is scoped, warns about history, and can only be used once', async (t) => {
  const { send, callback, calls } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  await dm('/ban 2 10m');
  assert.match(calls.at(-1).text, /удалит его предыдущие сообщения/);
  assert.ok(!calls.some(({ method }) => method === 'banChatMember'));
  const cancel = clicked(calls, 'Отмена');
  const stale = clicked(calls, 'Подтвердить бан');
  await callback(cancel);
  await callback(stale);
  assert.ok(!calls.some(({ method }) => method === 'banChatMember'));
  await dm('/ban 2 10m');
  const confirm = clicked(calls, 'Подтвердить бан');
  await callback(confirm);
  const ban = calls.find(({ method }) => method === 'banChatMember');
  assert.equal(ban.user_id, 2);
  assert.ok(ban.until_date >= Date.now() / 1000 + 598);
  await callback(confirm);
  assert.ok(!calls.some(({ method }) => method === 'banChatMember'));
});

test('custom blocklist, reports, and warning limit run only when configured', async (t) => {
  const { send, callback, calls, readState } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  await callback('blocklist');
  await dm('Тестовая фраза');
  await callback(clicked(calls, 'Сохранить'));
  await send({ text: 'Это тестовая, фраза!' });
  assert.match(calls.at(-1).text, /фильтр фраз/);
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage'));
  await callback('invites:on');
  const invite = 'https://t.me/+demoHash';
  await send({ text: invite, entities: [{ type: 'url', offset: 0, length: invite.length }] });
  assert.ok(calls.some(({ method }) => method === 'deleteMessage'));
  await callback('reports:on');
  const report = { ...command('/report тест'), reply_to_message: { message_id: 17, from: { id: 4 } } };
  await send(report);
  assert.equal(calls[0].chat_id, 1);
  assert.match(calls[0].text, /t.me\/example_group\/17/);
  await send(report);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, group.id);
  await dm('/setwarnlimit 1 10m');
  await callback(clicked(calls, 'Сохранить'));
  await dm('/warn 4 спам');
  assert.ok(calls.some(({ method }) => method === 'restrictChatMember'));
  await dm('/warns 4');
  assert.match(calls.at(-1).text, /спам/);
  await dm('/resetwarn 4');
  assert.match(calls.at(-1).text, /0/);
  assert.ok((await readState()).journal.some(({ text }) => text.includes('Жалоба')));
});

test('backup exports settings, keeps private journal out and restores only after confirmation', async (t) => {
  const { send, callback, calls, readState } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  await dm('/setrules До импорта');
  await callback(clicked(calls, 'Сохранить'));
  await dm('/warn 4 Спам');
  await dm('/export');
  const file = calls.find((call) => call.method === 'sendDocument').form.get('document');
  const exported = JSON.parse(await file.text());
  assert.equal(exported.settings.rules, 'До импорта');
  assert.equal(exported.settings.journal, undefined);
  assert.equal(exported.settings.warnings, undefined);
  exported.settings.rules = 'После импорта';
  await dm('/import ' + JSON.stringify(exported));
  assert.equal((await readState()).rules, 'До импорта');
  await callback(clicked(calls, 'Сохранить'));
  assert.equal((await readState()).rules, 'После импорта');
  assert.equal((await readState()).warnings[4], 1);
});

test('welcome and anti-flood are opt-in', async (t) => {
  const { send, calls } = await setup(t);
  const joinMessage = { new_chat_members: [{ id: 7, is_bot: false }] };
  assert.deepEqual(await send(joinMessage), []);
  await send(command('/setwelcome Добро пожаловать!'), 1);
  await send(command('/welcome on'), 1);
  assert.deepEqual(await send(joinMessage), ['sendMessage']);
  assert.equal(calls[0].text, 'Добро пожаловать!');
  await send(command('/setflood 3'), 1);
  for (let i = 0; i < 3; i++) assert.deepEqual(await send({ text: 'Привет' }), []);
  assert.deepEqual(await send({ text: 'Привет' }), ['getChatMember', 'deleteMessage']);
  assert.deepEqual(await send({ text: 'Привет' }, 3), []);
});

test('owner can find the word filter, add and remove entries, and turn deletion on or off', async (t) => {
  const { send, callback, restart, calls, readState } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  const click = (text) => callback(clicked(calls, text));
  await dm('/start');
  await click('Правила модерации');
  await click('Слова и фразы · список пуст');
  await click('Удалять сообщение');
  assert.match(calls.at(-1).text, /Сначала добавь/);
  await click('Добавить слова и фразы');
  await dm('Тестовое слово\nСпам');
  assert.match(calls.at(-1).text, /список после сохранения/i);
  assert.equal((await readState()).blocklist, undefined);
  await click('Сохранить');
  await click('Удалять сообщение');
  await restart();
  assert.deepEqual(await send({ text: 'Спамить нельзя' }), []);
  assert.ok((await send({ caption: 'Это ТЕСТОВОЕ, слово!' })).includes('deleteMessage'));
  assert.ok((await send({ text: 'спам' }, 4, undefined, true)).includes('deleteMessage'));
  assert.deepEqual(await send({ text: 'спам' }, 1), ['getChatMember']);
  await dm('/start');
  await click('Правила модерации');
  await click('Слова и фразы · удалять сообщение');
  await click('Посмотреть и изменить список');
  await click('Убрать из списка');
  await dm('спам');
  await click('Сохранить');
  assert.deepEqual((await readState()).blocklist, ['тестовое слово']);
  await click('К словам и фразам');
  await click('Выключить фильтр списка');
  assert.deepEqual(await send({ text: 'Тестовое слово' }), []);
  assert.deepEqual((await readState()).blocklist, ['тестовое слово']);
});

test('each deletion reason is configurable with preview, cancel, restart, reset and mute', async (t) => {
  const { send, callback, restart, calls, readState, reject } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  const click = (text) => callback(clicked(calls, text));
  await dm('/start');
  await click('Правила модерации');
  await click('Причины удаления');
  await click('Ссылка на сторонний канал');
  await click('Изменить текст');
  await dm('Тестовый черновик');
  assert.match(calls.at(-1).text, /Имя, Тестовый черновик/);
  await click('Отмена');
  assert.equal((await readState()).notices, undefined);
  await click('Изменить текст');
  await dm('Убрала ссылку. Отправь сообщение еще раз без нее.');
  await click('Сохранить');
  await callback('links:on');
  await callback('forwardAll:on');
  await restart();

  const text = 'https://t.me/foreign_channel/1';
  const link = { text, entities: [{ offset: 0, length: text.length, type: 'url' }] };
  await send({ ...link, is_topic_message: true, message_thread_id: 17 });
  assert.equal(calls.at(-1).text, 'Убрала ссылку. Отправь сообщение еще раз без нее.');
  assert.equal(calls.at(-1).message_thread_id, 17);
  await send(channelForward);
  assert.match(calls.at(-1).text, /Пересылка удалена/);

  await callback('notice:channel');
  await click('Не отправлять уведомление');
  await click('Сохранить');
  assert.ok((await send(link, 8)).includes('deleteMessage'));
  assert.ok(calls.every(({ method }) => method !== 'sendMessage'));
  await clickNotice('channel', 'Использовать стандартный текст');
  await click('Сохранить');
  await send(link, 9);
  assert.match(calls.at(-1).text, /сторонний канал/);
  reject('deleteMessage');
  await assert.rejects(send(link, 11), /403/);
  assert.ok(calls.every(({ method }) => method !== 'sendMessage'));
  assert.ok((await readState()).journal.filter(({ text }) => text.includes('Ссылка на сторонний канал')).length >= 5);

  async function clickNotice(key, text) {
    await callback('notice:' + key);
    await click(text);
  }
});

test('manual panel scopes deletion to the selected group and requires explicit confirmation', async (t) => {
  const { send, callback, calls } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  const click = (text) => callback(clicked(calls, text));
  await dm('/start');
  await click('Проверка прав');
  assert.match(calls.at(-1).text, /Delete Messages: есть/);
  assert.match(calls.at(-1).text, /Ban Users: нет/);
  await click('К панели');
  await click('Участники и жалобы');
  await click('Удалить сообщение по ссылке');
  await dm('https://t.me/example_group/22');
  assert.ok(calls.every(({ method }) => method !== 'deleteMessage'));
  const confirm = clicked(calls, 'Подтвердить удаление');
  await click('Отмена');
  await callback(confirm);
  assert.ok(calls.every(({ method }) => method !== 'deleteMessage'));
  await callback('manualInput:del');
  await dm('https://t.me/example_group/22');
  await click('Подтвердить удаление');
  assert.equal(calls.find(({ method }) => method === 'deleteMessage').message_id, 22);
  await callback('manualInput:warn');
  await dm('7 флуд');
  assert.match(calls.at(-1).text, /Предупреждений у участника: 1/);
});

test('settings navigation provides clear states, restores old backups and returns to the edited section', async (t) => {
  const { send, callback, calls, readState } = await setup(t, '@example_group', '1');
  const dm = (text) => send({ chat: { id: 1, type: 'private' }, text }, 1);
  const click = (text) => callback(clicked(calls, text));
  await dm('/start');
  await click('Настройки чата');
  await click('Правила чата');
  await click('Задать правила');
  await dm('Наши правила');
  await click('Сохранить');
  assert.match(calls.at(-1).text, /Правила чата.*Наши правила/s);
  await click('К панели');
  await click('Настройки чата');
  await click('Приветствие · выкл.');
  await click('Задать текст');
  await dm('Рады видеть в чате!');
  await click('Сохранить');
  await click('⚪ Отправлять приветствие');
  assert.match(calls.at(-1).text, /Приветствие новых участников · вкл./);
  await click('К панели');
  await click('Правила модерации');
  await click('Антифлуд · выкл.');
  await click('Задать лимит');
  await dm('2');
  assert.match(calls.at(-1).text, /от 3 до 50/);
  await dm('5');
  await click('Сохранить');
  await click('Сообщение после удаления');
  await click('Использовать стандартный текст');
  await click('Сохранить');
  assert.match(calls.at(-1).text, /Стандартный текст/);
  await dm('/export');
  const file = calls.find((call) => call.method === 'sendDocument').form.get('document');
  const backup = JSON.parse(await file.text());
  assert.match(backup.settings.notices.flood, /лимита частоты/);
  delete backup.settings.notices;
  delete backup.settings.blockPaused;
  await dm('/import ' + JSON.stringify(backup));
  await click('Сохранить');
  assert.deepEqual((await readState()).notices, {});
  assert.equal((await readState()).blockPaused, false);
  await click('Участники и жалобы');
  await click('Жалобы · выкл.');
  await click('⚪ Принимать жалобы');
  assert.match(calls.at(-1).text, /Жалобы участников · вкл./);
  await click('К участникам');
  await click('К панели');
  await click('Журнал');
  assert.match(calls.at(-1).text, /Последние события/);
});

test('private example follows the active rules and shared exceptions without moderation side effects', async (t) => {
  const { send, callback, calls, readState } = await setup(t, '@example_group', '1');
  const dm = (message) => send({ chat: { id: 1, type: 'private' }, ...message }, 1);
  const click = (text) => callback(clicked(calls, text));
  await callback('blockAdd');
  await dm({ text: 'Тестовый спам' });
  await click('Сохранить');
  await click('Удалять сообщение');
  await callback('noticeEdit:blocked');
  await dm({ text: 'Пришли сообщение без этой фразы.' });
  await click('Сохранить');
  await callback('forwardAll:on');
  await callback('links:on');
  const before = await readState();
  await dm({ text: '/start' });
  assert.match(calls.at(-1).text, /удаляются все пересылки/);
  await click('Правила модерации');
  await click('Проверить на примере');
  await dm({ caption: 'Вот тестовый, спам!' });
  assert.match(calls.at(-1).text, /удалил бы сообщение.*Пришли сообщение без этой фразы/s);
  assert.equal(calls.at(-1).chat_id, 1);
  assert.ok(calls.every(({ method }) => method !== 'deleteMessage'));
  assert.equal(clicked(calls, 'Открыть правило'), 'words');
  await click('Проверить еще сообщение');
  await dm({ forward_origin: { type: 'channel', chat: channel } });
  assert.match(calls.at(-1).text, /пересылка из привязанного канала группы разрешена/i);
  await click('Проверить еще сообщение');
  await dm({ forward_origin: { type: 'channel', chat: { id: -100456, username: 'foreign_channel' } } });
  assert.match(calls.at(-1).text, /удалил бы сообщение.*Правило · Пересылка/s);
  assert.deepEqual(await readState(), before);
  await click('Открыть правило');
  assert.match(calls.at(-1).text, /Действие · Удаляются все пересылки/);
  await send({ text: 'Тестовый спам' });
  await callback('journal');
  assert.equal(clicked(calls, 'Открыть последнее сработавшее правило'), 'words');
});

test('context filter sends evidence before deletion, quietly queues ambiguity and supports restart', async (t) => {
  const { send, callback, restart, calls, readState } = await setup(t, '@example_group', '1', true);
  await send({ text: 'Какого хрена это происходит?', from: { id: 2, first_name: 'Тест' } });
  assert.match(calls.at(-1).text, /Грубое выражение, нужен контекст/);
  assert.ok(calls.every(({ method }) => method !== 'deleteMessage'));
  await send({ text: 'Цена хлеба от одного рубля.' });
  assert.equal(calls.length, 0);
  await send({ text: 'Да пошел ты нахуй.', from: { id: 2, first_name: 'Тест', username: 'test_user' } });
  const actions = calls.filter(({ method }) => ['sendMessage', 'deleteMessage'].includes(method));
  assert.deepEqual(actions.map(({ method, chat_id }) => [method, chat_id]), [['sendMessage', 1], ['deleteMessage', group.id], ['sendMessage', group.id]]);
  assert.match(actions[0].text, /Тест \(@test_user\).*Когда: .*UTC.*Да пошел ты нахуй/s);
  await send({ caption: 'Он написал: «пошел нахуй».' });
  assert.ok(calls.every(({ method, chat_id }) => method !== 'deleteMessage' && !(method === 'sendMessage' && chat_id === group.id)));
  assert.match(calls.at(-1).text, /На проверке.*цитате/s);
  const close = clicked(calls, 'Оставить');
  await restart();
  await callback(close, 3);
  assert.match(calls.at(-1).text, /только с аккаунта владельца/);
  await callback(close);
  assert.equal((await readState()).censorCases.at(-1).status, 'closed');
  await send({ text: 'Ты полная идиотка.' });
  assert.match(calls.at(-1).text, /Возможное оскорбление/);
  const remove = clicked(calls, 'Удалить после проверки');
  await callback(remove);
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage'));
  await callback(clicked(calls, 'Подтвердить удаление'));
  assert.ok(calls.some(({ method }) => method === 'deleteMessage'));
  assert.equal((await readState()).censorCases.at(-1).status, 'removed');
});

test('context filter leaves a review item when delivery or deletion fails', async (t) => {
  const { send, calls, readState, reject } = await setup(t, '@example_group', '1', true);
  reject((method, args) => method === 'sendMessage' && args.chat_id === 1);
  await send({ text: 'Пиздец.' });
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage'));
  assert.equal((await readState()).censorCases.at(-1).status, 'review');
  reject('deleteMessage');
  await send({ text: 'Пиздец какой.' });
  assert.match(calls.at(-1).text, /не подтвердил удаление/);
  assert.ok(!calls.some(({ method, chat_id }) => method === 'sendMessage' && chat_id === group.id));
  assert.equal((await readState()).censorCases.at(-1).status, 'review');
});

test('context filter preview and pause have no effects in the group', async (t) => {
  const { send, callback, calls, readState } = await setup(t, '@example_group', '1', true);
  await callback('simulate:censorRule');
  await send({ chat: { id: 1, type: 'private' }, text: 'Не надо писать «блять».' }, 1);
  assert.match(calls.at(-1).text, /оставил бы сообщение и отправил тебе на проверку/);
  assert.equal((await readState()).censorCases, undefined);
  await send({ text: 'Да пошел ты нахуй.' }, 1);
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage' || method === 'sendMessage'));
  await callback('censor:off');
  assert.equal((await readState()).censorEnabled, false);
  await send({ text: 'Пиздец.' });
  assert.deepEqual(calls, []);
});


test('confirmed violations escalate to 24 hours while AI flags require review', async (t) => {
  const intelligence = async (message) => message.animation || message.text === 'Спорная фраза'
    ? { review: true, media: Boolean(message.animation), reason: 'Требуется проверка' } : undefined;
  const { send, callback, calls, readState, restart } = await setup(t, '@example_group', '1', true, intelligence);
  await send({ text: 'Пиздец.' });
  assert.equal((await readState()).censorViolations[2].count, 1);
  await send({ text: 'Пиздец опять.' });
  const second = calls.find(c => c.method === 'restrictChatMember');
  assert.ok(second);
  await restart();
  await send({ text: 'Пошел нахуй.' });
  const third = calls.find(c => c.method === 'restrictChatMember');
  assert.equal(third.until_date - second.until_date, 86400 - 600);
  await send({ text: 'Спорная фраза' });
  assert.equal((await readState()).censorViolations[2].count, 3);
  assert.ok(!calls.some(c => c.method === 'deleteMessage' || c.method === 'restrictChatMember'));
  const media = { file_id: 'test', file_unique_id: 'gif1' };
  await send({ animation: media });
  assert.ok(calls.some(c => c.method === 'copyMessage'));
  const entry = (await readState()).censorCases.at(-1);
  await callback('censorRemove:' + entry.id);
  await callback(clicked(calls, 'Подтвердить удаление'));
  assert.equal((await readState()).censorViolations[2].count, 4);
  assert.deepEqual((await readState()).censorBlockedMedia, ['gif1']);
  await send({ animation: media });
  assert.ok(calls.some(c => c.method === 'deleteMessage'));
});
