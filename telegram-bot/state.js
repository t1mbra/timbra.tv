import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function openState(file) {
  let chats;
  try {
    chats = JSON.parse(await readFile(file, 'utf8'));
    if (!chats || typeof chats !== 'object' || Array.isArray(chats)) {
      throw new Error('Invalid Telegram state file');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    chats = {};
  }

  return {
    get(chatId) {
      return chats[chatId] ?? {};
    },
    // The polling worker awaits one update at a time.
    async save(chatId, chat) {
      const next = { ...chats, [chatId]: chat };
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
      await rename(file + '.tmp', file);
      chats = next;
    },
    async migrate(from, to) {
      if (!chats[from] || chats[to]) return;
      await this.save(to, chats[from]);
    },
  };
}
