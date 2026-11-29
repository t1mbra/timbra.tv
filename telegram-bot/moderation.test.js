import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createModerator } from './moderation.js';
import { openState } from './state.js';

const group = { id: -100123, type: 'supergroup', username: 'example_group', title: 'Example Group' };
const bot = { id: 99, username: 'rogatik_bot' };
const channelForward = { forward_origin: { type: 'channel' } };
const command = (text) => ({ text, entities: [{ offset: 0, type: 'bot_command' }] });

async function setup(t, privateGroup, privateOwnerId) {
  const directory = await mkdtemp(join(tmpdir(), 'rogatik-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'moderation.json');
  const calls = [];
  const api = async (method, args) => {
    calls.push({ method, ...args });
    if (method === 'getChatMember') {
      return { status: args.user_id === 1 ? 'administrator' : 'member' };
    }
    if (method === 'getChat') return group;
    if (method === 'getChatAdministrators') {
      return [{ status: 'creator', user: { id: 1 } }, { status: 'administrator', user: { id: 3 } }];
    }
  };
  const at = Date.now();
  let handle;
  const restart = async () => {
    handle = createModerator({ api, bot, privateGroup, privateOwnerId, state: await openState(file), now: () => at });
  };
  await restart();
  let nextId = 0;
  const send = async (extra, sender = 2, updateId) => {
    calls.length = 0;
    const message = {
      chat: group, from: { id: sender }, date: Math.floor(at / 1000),
      message_id: ++nextId, ...extra,
    };
    await handle({ update_id: updateId ?? nextId, message });
    return calls.map((call) => call.method);
  };
  return { send, restart, calls };
}

test('channel lock survives restart, applies only to regular members, and can be disabled', async (t) => {
  const { send, restart } = await setup(t);
  assert.deepEqual(await send(command('/lock forwardchannel')), ['getChatMember']);
  assert.deepEqual(await send(channelForward), []);
  assert.deepEqual(await send(command('/lock@rogatik_bot forwardchannel'), 1), ['getChatMember', 'sendMessage']);
  await restart();
  assert.deepEqual(await send(channelForward), ['getChatMember', 'deleteMessage']);
  assert.deepEqual(await send({ ...channelForward, sender_chat: { id: -100999 } }), ['deleteMessage']);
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
  assert.equal(calls.at(-1).text, 'Фильтр forwardchannel включен.');
  await restart();
  await send({ chat: { id: 1, type: 'private' }, text: ' /locks ' }, 1);
  assert.equal(calls.at(-1).text, 'Включено: forwardchannel');
  assert.equal(calls.at(-1).chat_id, 1);
  await send({ chat: { id: 1, type: 'private' }, text: '/typo' }, 1);
  assert.match(calls.at(-1).text, /Отправь \/start/);
  await send(channelForward);
  assert.equal(calls.at(-1).method, 'deleteMessage');
  assert.equal(calls.at(-1).chat_id, group.id);
  assert.deepEqual(await send({ ...channelForward, chat: { id: -100321, type: 'supergroup' } }), []);
  await send(direct('/warn 2'), 1);
  assert.equal(calls.at(-1).text, 'Предупреждений у участника: 1.');
  await send(direct('/del https://t.me/other_group/17'), 1);
  assert.ok(!calls.some(({ method }) => method === 'deleteMessage'));
  await send(direct('/del https://t.me/c/123/9/17'), 1);
  assert.deepEqual(calls.at(-2), { method: 'deleteMessage', chat_id: group.id, message_id: 17 });
  assert.equal(calls.at(-1).chat_id, 1);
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
  assert.equal(calls.at(-1).text, 'Предупреждений у участника: 1.');
  await send({ ...command('/ban'), reply_to_message: { from: { id: 1 } } }, 1);
  assert.ok(!calls.some((call) => call.method === 'banChatMember'));
  await send({ ...command('/mute'), reply_to_message: referenced }, 1);
  assert.equal(calls.find((call) => call.method === 'restrictChatMember').permissions.can_send_messages, false);
  await send(command('/unmute 3'), 1);
  assert.equal(calls.find((call) => call.method === 'restrictChatMember').permissions.can_send_messages, true);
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
