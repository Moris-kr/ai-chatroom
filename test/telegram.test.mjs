// The Telegram gateway (lib/telegram.mjs): what it reads out of Telegram updates, how it lays
// room messages out for Telegram, and the whole path end to end — the real room, the gateway,
// and a stand-in for the Bot API (test/fake-telegram.mjs). No model is called.
// Run with: node --test test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { telegramConfig, parseUpdate, render, split, Outbox, Telegram, events, runGateway } from '../lib/telegram.mjs';
import { startFakeTelegram } from './fake-telegram.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = path.join(ROOT, 'test', 'fake-cli.mjs');
const TOKEN = '1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits until fn() holds (it may be async), or returns false after ms.
const until = async (fn, ms = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await pause(200); } return fn(); };

test('telegram: the config is checked before anything is called', () => {
  assert.deepEqual(telegramConfig({ telegram: { botToken: TOKEN, chatId: 42, bots: { claude: '2:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', gpt: 'nope' } } }),
    { token: TOKEN, chatId: 42, bots: { claude: '2:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' } });
  assert.equal(telegramConfig({}), 'config.json has no "telegram" section');
  assert.match(telegramConfig({ telegram: { chatId: 42 } }), /botToken/);
  assert.match(telegramConfig({ telegram: { botToken: 'abc', chatId: 42 } }), /botToken/);
  assert.match(telegramConfig({ telegram: { botToken: TOKEN } }), /chatId/);
  assert.equal(telegramConfig({ telegram: { botToken: TOKEN, chatId: -12 } }).chatId, -12, 'a group chat is a negative id');
  assert.match(telegramConfig({ telegram: { botToken: TOKEN, chatId: 0 } }), /chatId/);
  assert.match(telegramConfig({ telegram: { botToken: TOKEN, chatId: 'abc' } }), /chatId/);
  assert.match(telegramConfig({ telegram: { botToken: TOKEN, chatId: 1.5 } }), /chatId/);
});

test('telegram: an update becomes text, a photo, or nothing', () => {
  const text = parseUpdate({ update_id: 5, message: { message_id: 9, chat: { id: 42 }, text: '  안녕 ' } });
  assert.deepEqual(text, { updateId: 5, chatId: 42, tgId: 9, replyTo: null, kind: 'text', text: '안녕' });
  const photo = parseUpdate({ update_id: 6, message: { message_id: 10, chat: { id: 42 }, caption: '이거 봐', photo: [{ file_id: 'small', file_size: 10 }, { file_id: 'big', file_size: 2000 }] } });
  assert.deepEqual(photo, { updateId: 6, chatId: 42, tgId: 10, replyTo: null, kind: 'photo', text: '이거 봐', fileId: 'big', bytes: 2000 }, 'the largest size is the one to fetch');
  assert.equal(parseUpdate({ update_id: 7, message: { message_id: 11, chat: { id: 42 }, sticker: { file_id: 's' } } }), null, 'stickers and the like are ignored');
  assert.equal(parseUpdate({ update_id: 8 }), null);
  assert.equal(parseUpdate(null), null);
});

test('telegram: room messages are signed, escaped, and cut to fit', () => {
  assert.deepEqual(render({ from: 'claude', text: 'a <b> & c' }, 'Claude'), [{ text: '<b>Claude</b>\na &lt;b&gt; &amp; c' }]);
  assert.deepEqual(render({ from: 'system', kind: 'welcome', text: '방이 열렸어' }, ''), [{ text: '<i>방이 열렸어</i>' }]);
  const long = render({ from: 'gpt', text: '줄\n'.repeat(3000) }, 'ChatGPT');
  assert.ok(long.length > 1);
  for (const part of long) assert.ok(part.text.length <= 4096, `a part is ${part.text.length} long`);
  assert.equal(long.map((p) => p.text.replace('<b>ChatGPT</b>\n', '')).join(''), '줄\n'.repeat(3000), 'nothing is lost on the way');
  assert.deepEqual(split('abc'), ['abc']);
  assert.deepEqual(split(''), ['']);
  assert.deepEqual(split('abcdefgh', 3), ['abc', 'def', 'gh']);
  assert.deepEqual(split('ab\ncd\nef', 5), ['ab\ncd\n', 'ef'], 'cut on a line end when there is one nearby, and keep the line end');
  assert.equal(split('ab\ncd\nef', 5).join(''), 'ab\ncd\nef', 'nothing is lost');
});

test('telegram: messages go out one at a time, a second apart, and one that fails does not stop the rest', async () => {
  const went = [];
  const send = async (job) => { if (job.text === 'bad') throw new Error('400 chat not found'); went.push({ text: job.text, at: Date.now() }); };
  const box = new Outbox(send, { gapMs: 30 });
  box.push({ text: 'one' }); box.push({ text: 'bad' }); box.push({ text: 'two' });
  await until(() => went.length === 2);
  assert.deepEqual(went.map((w) => w.text), ['one', 'two']);
  assert.ok(went[1].at - went[0].at >= 20, 'the gap is kept between messages');
});

test('telegram: the Bot API is asked again after a 429 or a 5xx, and not after a 401', async () => {
  const replies = [{ status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 0 } } }, { status: 502, body: {} }, { status: 200, body: { ok: true, result: [1] } }];
  const seen = [];
  const f = async (url, init) => { seen.push(JSON.parse(init.body).offset); const r = replies.shift(); return { status: r.status, json: async () => r.body }; };
  assert.deepEqual(await new Telegram(TOKEN, { fetch: f }).call('getUpdates', { offset: 3 }), [1]);
  assert.deepEqual(seen, [3, 3, 3], 'the same call is retried');
  const f401 = async () => ({ status: 401, json: async () => ({ ok: false, error_code: 401, description: 'Unauthorized' }) });
  await assert.rejects(new Telegram(TOKEN, { fetch: f401 }).call('getUpdates'), / 401 /);
});

test('telegram: the room stream says "open" every time it connects', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('retry: 2000\n\nevent: msg\ndata: {"id":1}\n\n: ping\n\nevent: room\ndata: {"running":true}\n\n');
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const control = new AbortController();
  const got = [];
  const stopper = (async () => { await pause(3500); control.abort(); })();
  for await (const ev of events(base, control.signal)) got.push(ev);
  await stopper;
  await new Promise((r) => server.close(r));
  assert.deepEqual(got[0], { event: 'open' });
  assert.deepEqual(got[1], { event: 'msg', data: { id: 1 } });
  assert.deepEqual(got[2], { event: 'room', data: { running: true } });
  assert.ok(hits >= 2, `the stream was reconnected (${hits} connections)`);
});

// The real room with a stand-in member (through the generic adapter), the gateway, and the
// stand-in Bot API. Returns what the test needs.
async function startAll(t, chatId = 42) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatroom-telegram-'));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const configFile = path.join(home, 'config.json');
  const off = { enabled: false };
  const standin = { adapter: 'generic', name: 'Stand-in', maker: 'test', aliases: ['standin'], enabled: true, cli: { bin: process.execPath, args: [FAKE], promptVia: 'stdin' } };
  fs.writeFileSync(configFile, JSON.stringify({ port, speed: 'fast', autoSleepMinutes: 0, spark: { enabled: false }, members: { claude: off, gpt: off, grok: off, gemini: off, standin } }));
  const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: { ...process.env, CHATROOM_HOME: home, CHATROOM_CONFIG: configFile, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', () => {}); server.stderr.on('data', () => {});
  const tg = await startFakeTelegram(TOKEN);
  const lines = [];
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { up = (await fetch(`${base}/api/state`)).ok; } catch { await pause(250); } }
  assert.ok(up, 'the room did not start');
  const gw = await runGateway({ config: telegramConfig({ telegram: { botToken: TOKEN, chatId } }), room: base, api: tg.url, log: (l) => lines.push(l) });
  t.after(async () => { await gw.stop(); await tg.close(); server.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  const state = async () => (await fetch(`${base}/api/state`)).json();
  return { tg, lines, state, base };
}

test('telegram: the owner writes in Telegram, the room answers, and the answer comes back signed', { timeout: 120000 }, async (t) => {
  const { tg, state } = await startAll(t);
  assert.ok(await until(() => tg.calls.includes('getUpdates')), 'the gateway never asked Telegram for updates');
  // /on is the gateway's own command: it turns the room on the way the browser does.
  tg.push(tg.text(42, '/on'));
  assert.ok(await until(() => tg.sent.some((m) => m.text.includes('방을 켰습니다'))), 'the gateway did not answer /on');
  tg.push(tg.text(42, '스탠드인, 들리니?'));
  assert.ok(await until(() => tg.sent.some((m) => m.text.startsWith('<b>Stand-in</b>\nFAKE-REPLY'))), 'the member\'s reply never reached Telegram');
  const s = await state();
  assert.ok(s.messages.some((m) => m.from === 'user' && m.text === '스탠드인, 들리니?'), 'the owner\'s message never reached the room');
  assert.equal(tg.sent.filter((m) => m.text.includes('스탠드인, 들리니?')).length, 0, 'the owner\'s own message is not echoed back');
  assert.ok(tg.sent.some((m) => m.text.startsWith('<i>')), 'system messages (the welcome line) go out in italics');
  for (const m of tg.sent) assert.equal(String(m.chat_id), '42');
});

test('telegram: nothing from another chat reaches the room', { timeout: 120000 }, async (t) => {
  const { tg, state, lines } = await startAll(t);
  await until(() => tg.calls.includes('getUpdates'));
  tg.push(tg.text(999, '남이 보낸 말'));
  tg.push({ update_id: 1, message: { message_id: 1, chat: { id: 999 }, from: { id: 8 }, text: '/on' } });
  await pause(1500);
  const s = await state();
  assert.equal(s.messages.some((m) => m.from === 'user'), false, 'a message from another chat was posted to the room');
  assert.equal(s.room.running, false, '/on from another chat turned the room on');
  assert.ok(lines.some((l) => l.includes('dropped a message from chat 999')), 'the drop is logged');
});

test('telegram: a reply in Telegram answers the room message it was sent for', { timeout: 120000 }, async (t) => {
  const { tg, state } = await startAll(t);
  await until(() => tg.calls.includes('getUpdates'));
  tg.push(tg.text(42, '/on'));
  await until(() => tg.sent.some((m) => m.text.includes('방을 켰습니다')));
  tg.push(tg.text(42, '스탠드인, 질문'));
  assert.ok(await until(() => tg.sent.some((m) => m.text.startsWith('<b>Stand-in</b>\nFAKE-REPLY'))), 'the member\'s reply never reached Telegram');
  const replyMsg = tg.sent.find((m) => m.text.startsWith('<b>Stand-in</b>\nFAKE-REPLY'));
  tg.push(tg.text(42, '그렇구나', { reply_to_message: { message_id: replyMsg.message_id } }));
  assert.ok(await until(async () => (await state()).messages.some((m) => m.from === 'user' && m.text === '그렇구나')), 'the reply never reached the room');
  const s = await state();
  const mine = s.messages.find((m) => m.from === 'user' && m.text === '그렇구나');
  const theirs = s.messages.find((m) => m.from === 'standin');
  assert.equal(mine.replyTo, theirs.id, 'the reply points at the member\'s message in the room');
});
