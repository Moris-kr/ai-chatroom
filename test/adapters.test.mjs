// Preset adapters (lib/adapters/): the command lines they build and how they read a reply.
// Run with: node --test test/

import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS_OFF as OPENCLAW_TOOLS_OFF, openclawArgs, openclawPrompt, readOpenclaw } from '../lib/adapters/openclaw.mjs';
import { TOOLS_OFF as ZCODE_TOOLS_OFF, MAX_PROMPT_CHARS, MAX_PROMPT_BYTES, zcodeArgs, zcodeEnv, readZcode, findZcode } from '../lib/adapters/zcode.mjs';
import { genericSpec, genericArgs, genericInput, readGeneric } from '../lib/adapters/generic.mjs';

const after = (args, flag) => args[args.indexOf(flag) + 1];
const isOption = (tok) => tok.startsWith('-');

test('openclaw: the turn is built without --isolated and with every tool switched off', () => {
  const args = openclawArgs({ cwd: '/room/cwd', timeoutSec: 150, model: 'prov/model', thinking: 'low' });
  assert.deepEqual(args.slice(0, 2), ['agent', 'exec']);
  assert.equal(args.includes('--isolated'), false);
  assert.equal(args.includes('--json'), true);
  assert.equal(after(args, '--cwd'), '/room/cwd');
  assert.equal(after(args, '--timeout'), '150');
  assert.equal(after(args, '--thinking'), 'low');
  assert.equal(after(args, '--model'), 'prov/model');
  assert.equal(after(args, '--message-file'), '-');
  const overlay = JSON.parse(after(args, '--config-override'));
  assert.deepEqual(overlay.tools, { profile: 'minimal', deny: ['*'], alsoAllow: [], toolSearch: false, codeMode: false });
  assert.deepEqual(overlay.agents, { defaults: { contextInjection: 'never' } }, 'workspace files are not injected');
  assert.deepEqual(OPENCLAW_TOOLS_OFF.deny, ['*']);
  assert.equal(args.includes('--agent'), false);
});

test('openclaw: the agent can be pinned, and the member model is passed through', () => {
  const args = openclawArgs({ cwd: '/x', timeoutSec: 10, agent: 'main', model: 'prov/m' });
  assert.equal(after(args, '--agent'), 'main');
  assert.equal(after(args, '--model'), 'prov/m');
});

test('openclaw: no --model flag when the member has no model of its own', () => {
  const args = openclawArgs({ cwd: '/x', timeoutSec: 10 });
  assert.equal(args.includes('--model'), false);
  assert.equal(openclawPrompt('BRIEF', 'TURN'), 'BRIEF\n\n=====\n\nTURN');
});

test('openclaw: replies', () => {
  const ok = { code: 0, stdout: JSON.stringify({ ok: true, status: 'ok', final: 'OK' }), stderr: '' };
  assert.deepEqual(readOpenclaw(ok), { ok: true, toolCalls: 0, usage: null, text: 'OK', reason: '' });
  const quiet = { code: 0, stdout: JSON.stringify({ ok: true, status: 'ok', final: 'OK', usage: { input: 2653, output: 24 }, bridgeCalls: { search: 0, describe: 0, call: 0 }, codeModeEngaged: false }), stderr: '' };
  assert.deepEqual(readOpenclaw(quiet), { ok: true, toolCalls: 0, usage: { in: 2653, out: 24 }, text: 'OK', reason: '' });
  const bridge = { code: 0, stdout: JSON.stringify({ ok: true, status: 'ok', final: 'x', bridgeCalls: { search: 14, describe: 1, call: 2 } }), stderr: '' };
  assert.equal(readOpenclaw(bridge).toolCalls, 17, 'bridge calls count as tool calls');
  const code = { code: 0, stdout: JSON.stringify({ ok: true, status: 'ok', final: 'x', codeModeEngaged: true }), stderr: '' };
  assert.deepEqual(readOpenclaw(code), { ok: true, toolCalls: 1, usage: null, text: 'x', reason: 'used code mode engaged' });
  const used = { code: 0, stdout: JSON.stringify({ ok: true, status: 'ok', final: 'listed', toolSummary: { calls: 3, tools: ['tool_search', 'read'] } }), stderr: '' };
  assert.deepEqual(readOpenclaw(used), { ok: true, toolCalls: 3, usage: null, text: 'listed', reason: 'used 3 tool call(s): tool_search, read' });
  const err = { code: 1, stdout: JSON.stringify({ ok: false, status: 'error', final: '', error: { message: 'No model is configured.' } }), stderr: 'x' };
  assert.deepEqual(readOpenclaw(err), { ok: false, toolCalls: 0, usage: null, text: '', reason: 'status=error No model is configured.' });
  const timeout = { code: 2, stdout: JSON.stringify({ ok: false, status: 'timeout', final: '' }), stderr: '' };
  assert.equal(readOpenclaw(timeout).reason, 'status=timeout');
  assert.deepEqual(readOpenclaw({ code: 1, stdout: 'not json', stderr: '' }), { ok: false, toolCalls: 0, usage: null, text: '', reason: 'status=no reply' });
  assert.equal(readOpenclaw({ code: -2, timedOut: true, stdout: '', stderr: '' }).reason, 'status=timeout');
});

test('zcode: plan mode, no tool search, and the disallow list is the last option', () => {
  const args = zcodeArgs({ prompt: 'PROMPT', cwd: '/room/cwd' });
  assert.equal(args[0], '-p');
  assert.equal(args[1], 'PROMPT');
  assert.equal(args.includes('--json'), true);
  assert.equal(after(args, '--mode'), 'plan');
  assert.equal(after(args, '--toolsearch-mode'), 'off');
  assert.equal(after(args, '--cwd'), '/room/cwd');
  const i = args.indexOf('--disallowed-tools');
  assert.ok(i > 0);
  assert.deepEqual(args.slice(i + 1), ZCODE_TOOLS_OFF, 'nothing may follow the list: the option swallows every token after it');
  for (const t of ZCODE_TOOLS_OFF) assert.equal(isOption(t), false);
  assert.equal(new Set(ZCODE_TOOLS_OFF).size, ZCODE_TOOLS_OFF.length, 'no duplicates');
  for (const t of ['Bash', 'Edit', 'Read', 'Write', 'WebSearch', 'WebFetch', 'Agent', 'ExitPlanMode', 'LocalToolSearch']) assert.ok(ZCODE_TOOLS_OFF.includes(t), t);
  assert.equal(args.some((a) => a === '--model'), false, 'the headless CLI has no --model option');
});

test('zcode: prompt budget and environment', () => {
  assert.ok(MAX_PROMPT_BYTES < 128 * 1024, 'must stay under the Linux limit for one argument');
  assert.ok(MAX_PROMPT_CHARS * 3 <= MAX_PROMPT_BYTES, 'three bytes per character must fit the byte budget');
  assert.deepEqual(zcodeEnv('/room/data/zcode-home'), { ZCODE_STORAGE_DIR: '/room/data/zcode-home' });
});

test('zcode: replies', () => {
  const ok = { code: 0, stdout: JSON.stringify({ response: 'OK', usage: { inputTokens: 21194, outputTokens: 103, webFetchRequests: 0, webSearchRequests: 0 } }), stderr: '' };
  assert.deepEqual(readZcode(ok), { ok: true, webCalls: 0, usage: { in: 21194, out: 103 }, text: 'OK', reason: '' });
  const web = { code: 0, stdout: JSON.stringify({ response: 'answer', usage: { webFetchRequests: 1, webSearchRequests: 2 } }), stderr: '' };
  assert.deepEqual(readZcode(web), { ok: true, webCalls: 3, usage: null, text: 'answer', reason: 'used the web 3 time(s)' });
  const empty = { code: 0, stdout: JSON.stringify({ response: '  ' }), stderr: '' };
  assert.deepEqual(readZcode(empty), { ok: false, webCalls: 0, usage: null, text: '', reason: 'status=empty' });
  assert.deepEqual(readZcode({ code: 1, stdout: 'oops', stderr: '' }), { ok: false, webCalls: 0, usage: null, text: '', reason: 'status=no reply' });
  assert.equal(readZcode({ code: -2, timedOut: true, stdout: '', stderr: '' }).reason, 'status=timeout');
});

test('zcode: the newest mounted CLI is picked, old mounts lose', () => {
  const line = (dir, ver) => `1035 33 0:438 / ${dir} ro,nosuid,nodev,relatime shared:919 - fuse.ZCode-${ver}-linux-x64.AppImage ZCode-${ver}-linux-x64.AppImage ro,user_id=1000,group_id=1000`;
  const yes = () => true;
  const text = [line('/tmp/.mount_ZCode.aaaa11', '4.2.1'), line('/tmp/.mount_ZCode.bbbb22', '4.10.0'), line('/tmp/.mount_ZCode.cccc33', '4.9.3')].join('\n');
  assert.deepEqual(findZcode(text, yes, '/usr/bin/node'), { cmd: '/usr/bin/node', args: ['/tmp/.mount_ZCode.bbbb22/resources/glm/zcode.cjs'], ver: [4, 10, 0] });
  assert.equal(findZcode('nothing mounted', yes, '/usr/bin/node'), null);
  assert.equal(findZcode(line('/tmp/.mount_ZCode.aaaa11', '4.2.1'), () => false, '/usr/bin/node'), null, 'a mount without the CLI is skipped');
  assert.equal(findZcode('', yes, '/usr/bin/node'), null);
});

test('generic: the config is filled with defaults and validated', () => {
  assert.deepEqual(genericSpec({ bin: 'muse', args: ['exec'] }), { bin: 'muse', args: ['exec'], promptVia: 'append', out: 'text', maxPromptChars: 120000, timeoutSec: 0 });
  assert.equal(genericSpec({ bin: 'muse', args: ['exec'], out: 'json' }), null, 'json output needs a path');
  assert.equal(genericSpec({ bin: 'muse' }), null, 'args is required');
  assert.equal(genericSpec({ args: ['exec'] }), null, 'bin is required');
  assert.equal(genericSpec(null), null);
  const s = genericSpec({ bin: 'muse', args: ['exec'], promptVia: 'shell', out: 'weird', maxPromptChars: 5, timeoutSec: 60, jsonPath: 'result', out2: 1 });
  assert.equal(s.promptVia, 'append');
  assert.equal(s.out, 'text');
  assert.equal(s.maxPromptChars, 120000);
  assert.equal(s.timeoutSec, 60);
});

test('generic: the prompt is the last argument or goes in on stdin', () => {
  const append = genericSpec({ bin: 'muse', args: ['exec', '--yes'] });
  assert.deepEqual(genericArgs(append, 'PROMPT'), ['exec', '--yes', 'PROMPT']);
  assert.equal(genericInput(append, 'PROMPT'), undefined);
  const stdin = genericSpec({ bin: 'muse', args: ['exec', '-'], promptVia: 'stdin' });
  assert.deepEqual(genericArgs(stdin, 'PROMPT'), ['exec', '-']);
  assert.equal(genericInput(stdin, 'PROMPT'), 'PROMPT');
});

test('generic: replies', () => {
  const text = genericSpec({ bin: 'x', args: [] });
  assert.deepEqual(readGeneric({ code: 0, stdout: 'hello\n', stderr: '' }, text), { ok: true, text: 'hello\n', reason: '' });
  assert.deepEqual(readGeneric({ code: 1, stdout: 'hello', stderr: 'boom' }, text), { ok: false, text: '', reason: '' });
  const json = genericSpec({ bin: 'x', args: [], out: 'json', jsonPath: 'result.text' });
  assert.deepEqual(readGeneric({ code: 0, stdout: JSON.stringify({ result: { text: 'hi' } }), stderr: '' }, json), { ok: true, text: 'hi', reason: '' });
  assert.deepEqual(readGeneric({ code: 0, stdout: JSON.stringify({ other: 1 }), stderr: '' }, json), { ok: false, text: '', reason: 'no "result.text" in the reply' });
  assert.deepEqual(readGeneric({ code: 0, stdout: 'not json', stderr: '' }, json), { ok: false, text: '', reason: 'no "result.text" in the reply' });
});
