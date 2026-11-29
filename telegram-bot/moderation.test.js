import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createModerator } from './moderation.js';
import { openState } from './state.js';

const group = { id: -100123, type: 'supergroup' };
const bot = { id: 99, username: 'rogatik_bot' };
const channelForward = { forward_origin: { type: 'channel' } };
const command = (text) => ({ text, entities: [{ offset: 0, type: 'bot_command' }] });

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rogatik-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'moderation.json');
  const calls = [];
  const api = async (method, args) => {
    calls.push({ method, ...args });
    if (method === 'getChatMember') {
      return { status: args.user_id === 1 ? 'administrator' : 'member' };
    }
  };
  const at = Date.now();
  let handle;
  const restart = async () => {
    handle = createModerator({ api, bot, state: await openState(file), now: () => at });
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
