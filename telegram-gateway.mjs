#!/usr/bin/env node
// The room in the Telegram app. Runs next to the room (node server.mjs) and is started on
// its own:
//   node telegram-gateway.mjs          the gateway, until Ctrl+C
//   node telegram-gateway.mjs --id     prints the chat id to put in config.json: write
//                                      something to the bot first (that message is not
//                                      passed on to the room)
// It reads config.json the way the room does (CHATROOM_CONFIG points at another file): the
// "telegram" section (lib/telegram.mjs) and the room's "port".

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { telegramConfig, runGateway, Telegram, parseUpdate, API } from './lib/telegram.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.CHATROOM_CONFIG ? path.resolve(process.env.CHATROOM_CONFIG) : path.join(ROOT, 'config.json');
let user = {};
try { user = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { /* no config.json */ }

const t = telegramConfig(user);
if (typeof t === 'string') {
  // For --id the chat id is what we are after, so a missing one is no error yet.
  const token = typeof user.telegram?.botToken === 'string' ? user.telegram.botToken.trim() : '';
  if (!(process.argv.includes('--id') && /^\d+:[A-Za-z0-9_-]{20,}$/.test(token))) {
    console.error(`telegram-gateway: ${t}.`);
    console.error('Make a bot with @BotFather, write its token and the chat id under "telegram" in config.json, and start again.');
    process.exit(2);
  }
}
const room = process.env.CHATROOM_URL || `http://127.0.0.1:${Number(user.port) || 8321}`;
const log = (line) => console.log(`[telegram] ${line}`);

if (process.argv.includes('--id')) {
  const tg = new Telegram(typeof t === 'string' ? user.telegram.botToken.trim() : t.token);
  for (let i = 0; i < 2; i++) {
    const updates = await tg.call('getUpdates', { timeout: 50, allowed_updates: ['message'] });
    const m = parseUpdate(updates[updates.length - 1]);
    if (!m) continue;
    await tg.call('getUpdates', { offset: m.updateId + 1, timeout: 0 }); // taken, so it is not passed on later
    console.log(`chat id: ${m.chatId}${m.chatId < 0 ? ' (a group)' : ''}`);
    process.exit(0);
  }
  console.log('No message yet. Write something to the bot, then run this again.');
  process.exit(1);
}

console.log(`telegram-gateway: room ${room}, Telegram ${API}. Ctrl+C stops it.`);
const gw = await runGateway({ config: t, room, log });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await gw.stop(); process.exit(0); });
await gw.done;
log('stopped');
