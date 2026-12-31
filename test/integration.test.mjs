// The whole room end to end, without calling a model: the real server starts in an empty
// folder with stand-in members (test/fake-cli.mjs, attached through the generic adapter),
// the owner writes, and the members' replies have to reach the chat.
// Run with: node --test test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = path.join(ROOT, 'test', 'fake-cli.mjs');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Starts the server (room off) in a fresh folder with the given extra members. The built-in members are
// switched off: a test must not call a real CLI. env is added to the server's environment and config
// to its config.json. Returns { get, post, log, member }.
async function startRoom(t, members, { env = {}, config = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatroom-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const configFile = path.join(home, 'config.json');
  const off = { enabled: false };
  fs.writeFileSync(configFile, JSON.stringify({
    port, speed: 'fast', autoSleepMinutes: 0, spark: { enabled: false },
    members: { claude: off, gpt: off, grok: off, gemini: off, ...members },
    ...config,
  }));
  const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    env: { ...process.env, ...env, CHATROOM_HOME: home, CHATROOM_CONFIG: configFile, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  t.after(() => { server.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });

  const get = async (p) => (await fetch(base + p)).json();
  const post = async (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const state = async () => get('/api/state');
  let first = null;
  for (let i = 0; i < 40 && !first; i++) {
    try { first = await state(); } catch { await pause(250); }
  }
  assert.ok(first, `the server did not start:\n${log}`);
  // Waits until `test(state)` holds, or returns the last state after about a minute.
  const until = async (testFn) => {
    let s;
    for (let i = 0; i < 120; i++) {
      s = await state();
      if (testFn(s)) return s;
      await pause(500);
    }
    return s;
  };
  return { get, post, state, until, log, base };
}

const standin = {
  adapter: 'generic', name: 'Stand-in', maker: 'test', aliases: ['standin'], enabled: true,
  cli: { bin: process.execPath, args: [FAKE], promptVia: 'stdin' },
};
const said = (s, id, mark = 'FAKE-REPLY') => s.messages.find((m) => m.from === id && m.text.includes(mark));

test('a member added through config.json takes part in the room', { timeout: 120000 }, async (t) => {
  const room = await startRoom(t, { standin });
  let s = await room.state();
  assert.deepEqual(s.room.ids, ['claude', 'gpt', 'grok', 'gemini', 'standin']);
  const me = s.members.find((m) => m.id === 'standin');
  assert.equal(me.enabled, true);
  assert.equal(me.available, true);
  assert.equal(me.status, 'away');
  assert.equal(me.avatar, '/avatars/guest.svg');
  assert.equal(me.autoTalk, true);
  assert.deepEqual(me.aliases, ['standin', 'stand-in'], 'the alias given, the id and the lower-cased name');

  assert.equal((await room.post('/api/room', { running: true })).status, 200);
  // The owner writes to the member: that calls it.
  assert.equal((await room.post('/api/send', { text: '스탠드인, 들리니?' })).status, 200);
  s = await room.until((x) => said(x, 'standin'));
  const reply = said(s, 'standin');
  assert.ok(reply, `the member's reply never reached the chat:\n${room.log}`);
  assert.match(reply.text, /^FAKE-REPLY seen=#\d+ by=/);
  assert.ok(!reply.text.includes('by=?'), `the member was not shown the chat history: ${reply.text}`);
  assert.ok(Number(reply.text.match(/promptChars=(\d+)/)[1]) > 500, `the member got a thin prompt: ${reply.text}`);
  assert.equal(reply.attach, undefined);
  const after = s.members.find((m) => m.id === 'standin');
  assert.equal(after.calls, 1);
  assert.equal(after.lastError, '');
});

test('a member set to answer when called stays quiet until it is called', { timeout: 180000 }, async (t) => {
  const quiet = { ...standin, id: undefined, name: 'Quiet', aliases: ['quiet'], autoTalk: false };
  const room = await startRoom(t, { standin, quiet });
  let s = await room.state();
  assert.deepEqual(s.room.ids, ['claude', 'gpt', 'grok', 'gemini', 'standin', 'quiet']);
  assert.equal(s.members.find((m) => m.id === 'quiet').autoTalk, false);
  assert.equal(s.members.find((m) => m.id === 'standin').autoTalk, true);
  assert.equal((await room.post('/api/room', { running: true })).status, 200);

  // The owner calls the other member by name: Quiet must not answer, neither to that call
  // nor to the other member's reply. (An owner message that calls no one is for everyone,
  // and Quiet would answer it like the others.)
  assert.equal((await room.post('/api/send', { text: '@stand-in 들리니?' })).status, 200);
  s = await room.until((x) => said(x, 'standin'));
  assert.ok(said(s, 'standin'), `the other member's reply never reached the chat:\n${room.log}`);
  await pause(6000);
  s = await room.state();
  assert.equal(said(s, 'quiet'), undefined, `Quiet answered a call that was not for it:\n${room.log}`);
  assert.equal(s.members.find((m) => m.id === 'quiet').calls, 0);

  // Called by name, it answers.
  assert.equal((await room.post('/api/send', { text: '@quiet 나와도 돼.' })).status, 200);
  s = await room.until((x) => said(x, 'quiet'));
  assert.ok(said(s, 'quiet'), `Quiet did not answer when called:\n${room.log}`);
  assert.equal(s.members.find((m) => m.id === 'quiet').calls, 1);
});

// The Muse preset pins the call (lib/adapters/muse.mjs). The stand-in reports what it was
// given, so the test checks the pin, not the stand-in's word for it.
test('a Muse member gets the prompt in a file, the user\'s Muse settings stay out, and the login reaches it', { timeout: 120000, skip: process.platform === 'win32' ? 'the login is shared with a symlink' : false }, async (t) => {
  // The user's own Muse folder: a login, and a settings file that must not reach the member.
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-config-'));
  fs.mkdirSync(path.join(real, 'muse'));
  fs.writeFileSync(path.join(real, 'muse', 'auth.json'), '{"providers":{"meta":{"mechanism":"oauth","access_token":"login"}}}');
  fs.writeFileSync(path.join(real, 'muse', 'settings.json'), '{"schema_version":1}');
  t.after(() => fs.rmSync(real, { recursive: true, force: true }));
  const muse = { adapter: 'muse', name: 'Muse', maker: 'test', enabled: true };
  const room = await startRoom(t, { muse }, { env: { XDG_CONFIG_HOME: real }, config: { bins: { muse: path.join(ROOT, 'test', 'fake-muse.mjs') } } });
  let s = await room.state();
  assert.deepEqual(s.room.ids, ['claude', 'gpt', 'grok', 'gemini', 'muse']);
  const me = s.members.find((m) => m.id === 'muse');
  assert.equal(me.enabled, true);
  assert.equal(me.available, true);
  assert.equal(me.cli, 'Muse Code 0.0.0 (test)');

  assert.equal((await room.post('/api/room', { running: true })).status, 200);
  assert.equal((await room.post('/api/send', { text: '@muse 들리니?' })).status, 200);
  s = await room.until((x) => said(x, 'muse', 'FAKE-MUSE'));
  const reply = said(s, 'muse', 'FAKE-MUSE');
  assert.ok(reply, `the member's reply never reached the chat:\n${room.log}`);
  assert.match(reply.text, /^FAKE-MUSE seen=#\d+ by=/, 'the prompt file held the chat history');
  for (const fact of ['approval=untrusted', 'judge=off', 'update=off', 'settings=isolated', 'auth=linked', 'tools=off', 'model=default', 'effort=low', 'steps=4']) {
    assert.ok(reply.text.includes(fact), `${fact} is missing from: ${reply.text}`);
  }
  assert.ok(Number(reply.text.match(/promptChars=(\d+)/)[1]) > 500, `the member got a thin prompt: ${reply.text}`);
  const after = s.members.find((m) => m.id === 'muse');
  assert.equal(after.calls, 1);
  assert.equal(after.lastError, '');
  assert.deepEqual(after.lastUsage, { in: 1234, out: 63 }, 'input tokens, and output plus reasoning tokens');
});

// The Hermes preset pins the call (lib/adapters/hermes.mjs). The stand-in reports what it was
// given, so the test checks the pin, not the stand-in's word for it.
test('a Hermes member gets the prompt in a file, and the CLI is given no toolset', { timeout: 120000 }, async (t) => {
  const hermes = { adapter: 'hermes', name: 'Hermes', maker: 'test', enabled: true };
  const room = await startRoom(t, { hermes }, { config: { bins: { hermes: path.join(ROOT, 'test', 'fake-hermes.mjs') }, agents: { hermes: { model: 'nvidia/test' } } } });
  let s = await room.state();
  assert.deepEqual(s.room.ids, ['claude', 'gpt', 'grok', 'gemini', 'hermes']);
  const me = s.members.find((m) => m.id === 'hermes');
  assert.equal(me.enabled, true);
  assert.equal(me.available, true);
  assert.equal(me.cli, 'Hermes Agent 0.0.0 (test) · stable · local 0000000', 'the first line of what the CLI says about itself');

  assert.equal((await room.post('/api/room', { running: true })).status, 200);
  assert.equal((await room.post('/api/send', { text: '@hermes 들리니?' })).status, 200);
  s = await room.until((x) => said(x, 'hermes', 'FAKE-HERMES'));
  const reply = said(s, 'hermes', 'FAKE-HERMES');
  assert.ok(reply, `the member's reply never reached the chat:\n${room.log}`);
  assert.match(reply.text, /^FAKE-HERMES seen=#\d+ by=/, 'the prompt file held the chat history');
  for (const fact of ['toolsets=none', 'turns=1', 'fresh=yes', 'model=nvidia/test']) {
    assert.ok(reply.text.includes(fact), `${fact} is missing from: ${reply.text}`);
  }
  assert.ok(Number(reply.text.match(/promptChars=(\d+)/)[1]) > 500, `the member got a thin prompt: ${reply.text}`);
  const after = s.members.find((m) => m.id === 'hermes');
  assert.equal(after.calls, 1);
  assert.equal(after.lastError, '');
  assert.deepEqual(after.lastUsage, { in: 2345, out: 78 });
});
