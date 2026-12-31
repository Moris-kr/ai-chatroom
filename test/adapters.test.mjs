// Preset adapters (lib/adapters/): the command lines they build and how they read a reply.
// Run with: node --test test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS_OFF as OPENCLAW_TOOLS_OFF, openclawArgs, openclawPrompt, readOpenclaw } from '../lib/adapters/openclaw.mjs';
import { TOOLS_OFF as ZCODE_TOOLS_OFF, MAX_PROMPT_CHARS, MAX_PROMPT_BYTES, zcodeArgs, zcodeEnv, readZcode, findZcode } from '../lib/adapters/zcode.mjs';
import { genericSpec, genericArgs, genericInput, readGeneric } from '../lib/adapters/generic.mjs';
import { TOOLS_OFF as MUSE_TOOLS_OFF, museArgs, museEnv, readMuse } from '../lib/adapters/muse.mjs';
import { hermesArgs, readHermes } from '../lib/adapters/hermes.mjs';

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
  assert.deepEqual(overlay.tools, { profile: 'minimal', deny: ['*', 'message'], alsoAllow: [], toolSearch: false, codeMode: false });
  assert.deepEqual(overlay.agents, { defaults: { contextInjection: 'never' } }, 'workspace files are not injected');
  assert.deepEqual(OPENCLAW_TOOLS_OFF.deny, ['*', 'message'], '"message" sends out to a chat: named next to the star');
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

// Records of a `muse exec --json` reply, in the shape Muse Code 1.5.5 writes. Only the fields
// the adapter reads are filled in.
const rec = (payload_type, payload, seq = 1) => JSON.stringify({ schema_version: 1, sequence: seq, record_type: 'event', payload_type, payload_schema_version: 1, payload });
const USAGE = rec('run.usage', { kind: 'run_usage', models: [{ model: 'muse-spark-1.2', input_tokens: 5762, cached_tokens: 0, output_tokens: 120, reasoning_tokens: 300, calls: 1 }], calls: 1 });
const ANSWER = (text) => [
  rec('turn.input.user', { kind: 'turn_input_user', prompt: 'P' }, 3),
  rec('task.lifecycle.proposed', { kind: 'task_lifecycle', event: { kind: 'proposed', task_kind: 'model.muse-spark.response' } }, 6),
  rec('run.output.delta', { kind: 'run_output_delta', text }, 10),
  USAGE,
  rec('run.terminal.completed', { kind: 'run_terminal', terminal: 'completed', text, reason: null }, 18),
].join('\n');

test('muse: the turn takes the prompt from a file, with the tools off and a review nobody answers', () => {
  const args = museArgs({ promptFile: '/room/cwd/prompt.txt', cwd: '/room/cwd' });
  assert.deepEqual(args.slice(0, 2), ['exec', '--json']);
  assert.equal(after(args, '--prompt-file'), '/room/cwd/prompt.txt');
  assert.equal(after(args, '--workspace'), '/room/cwd');
  assert.equal(after(args, '--approval-mode'), 'untrusted');
  assert.equal(after(args, '--approval-judge'), 'off');
  for (const f of MUSE_TOOLS_OFF) assert.ok(args.includes(f), f);
  for (const f of MUSE_TOOLS_OFF) assert.ok(['--disable-shell', '--disable-write', '--disable-web-tools', '--disable-request-user-input', '--disable-reminders', '--no-foreign-personal-context', '--no-session-log'].includes(f), `${f} is not one Muse Code knows`);
  for (const f of ['--yolo', '--disable-approval', '--disable-sandbox', '--trust-workspace', '--model', '--reasoning-effort', '--max-model-steps', '--permission-profile']) {
    assert.equal(args.includes(f), false, f);
  }
});

test('muse: the model, the effort and the step bound go in only when they are set', () => {
  const args = museArgs({ promptFile: '/p', cwd: '/c', model: 'muse-spark-1.3', effort: 'low', maxSteps: 4 });
  assert.equal(after(args, '--model'), 'muse-spark-1.3');
  assert.equal(after(args, '--reasoning-effort'), 'low');
  assert.equal(after(args, '--max-model-steps'), '4');
  assert.equal(museArgs({ promptFile: '/p', cwd: '/c', maxSteps: 0 }).includes('--max-model-steps'), false);
});

test('muse: Muse takes the room\'s settings folder, and the launcher does not update', () => {
  assert.deepEqual(museEnv('/room/data/muse-home'), { XDG_CONFIG_HOME: '/room/data/muse-home', MUSE_NO_AUTO_UPDATE: '1' });
  assert.deepEqual(museEnv(null), { MUSE_NO_AUTO_UPDATE: '1' });
});

test('muse: replies', () => {
  const ok = { code: 0, stdout: ANSWER('{"action":"say","messages":["OK"]}'), stderr: 'muse: workspace root: /x (cwd default)' };
  assert.deepEqual(readMuse(ok), { ok: true, toolCalls: 0, usage: { in: 5762, out: 420 }, text: '{"action":"say","messages":["OK"]}', reason: '' });
  assert.equal(readMuse({ code: 0, stdout: ANSWER('x').replace(USAGE, ''), stderr: '' }).usage, null, 'no usage record, no numbers');
  const tool = { code: 0, stdout: [rec('tool.call.requested', { tool: 'read_file' }, 7), ANSWER('done')].join('\n'), stderr: '' };
  assert.equal(readMuse(tool).reason, 'used tools or agents 1 time(s)', 'the reply reads fine, so chat() has to go by the count');
  const agents = { code: 0, stdout: [
    rec('task.lifecycle.proposed', { event: { kind: 'proposed', task_kind: 'reminder.agent.goal-reminder' } }),
    rec('task.lifecycle.proposed', { event: { kind: 'proposed', task_kind: 'tool.read_file' } }),
    rec('approval.requested', {}),
    ANSWER('done'),
  ].join('\n'), stderr: '' };
  assert.equal(readMuse(agents).toolCalls, 3, 'a reminder agent, a tool task and an approval request all count');
  const failed = { code: 1, stdout: [USAGE, rec('run.terminal.failed', { kind: 'run_terminal', terminal: 'failed', text: '', reason: 'model error' })].join('\n'), stderr: '' };
  assert.deepEqual(readMuse(failed), { ok: false, toolCalls: 0, usage: { in: 5762, out: 420 }, text: '', reason: 'status=failed model error' });
  assert.equal(readMuse({ code: 0, stdout: ANSWER('half').replace('"terminal":"completed"', '"terminal":"stepLimit"'), stderr: '' }).reason, 'status=stepLimit', 'a run that stopped early is not a reply');
  assert.deepEqual(readMuse({ code: 1, stdout: 'not logged in', stderr: '' }), { ok: false, toolCalls: 0, usage: null, text: '', reason: 'status=no reply' });
  assert.equal(readMuse({ code: -2, timedOut: true, stdout: ANSWER('x').split('\n')[0], stderr: '' }).reason, 'status=incomplete', 'killed before the run ended');
  assert.equal(readMuse({ code: -2, timedOut: true, stdout: '', stderr: '' }).reason, 'status=timeout');
});

// Records of a `hermes chat --oneshot --format stream-json` reply, in the shape Hermes 1.1.2
// writes. Only the fields the adapter reads are filled in.
const hrec = (type, fields = {}) => JSON.stringify({ type, ...fields });
const HTOKENS = { input: 5045, output: 157, total: 5202, cache_read: 0, cache_write: 0 };
const HERMES_ANSWER = (text) => [
  hrec('system', { subtype: 'init', model: '', session_id: 'local-x' }),
  hrec('text', { text: text.slice(0, 9) }),
  hrec('text', { text: text.slice(9) }),
  hrec('result', { session_id: 'local-x', exit_code: 0, text, tokens: HTOKENS, duration_ms: 4200 }),
].join('\n');

test('hermes: one fresh turn on a prompt file, given no toolset and one model call at most', () => {
  const args = hermesArgs({ promptFile: '/room/cwd/prompt.txt', cwd: '/room/cwd' });
  assert.deepEqual(args.slice(0, 2), ['chat', '--oneshot']);
  assert.equal(after(args, '--query-file'), '/room/cwd/prompt.txt');
  assert.equal(after(args, '--format'), 'stream-json');
  assert.ok(args.includes('--quiet'), 'a banner or a tool preview on stdout would break the records');
  assert.equal(after(args, '--toolsets'), '', 'empty is the "no tools" of Hermes; a name is a toolset');
  assert.equal(after(args, '--max-turns'), '1');
  assert.equal(after(args, '--in'), '/room/cwd');
  for (const f of ['--resume', '--continue', '-c', '--yolo', '--model']) assert.equal(args.includes(f), false, f);
});

test('hermes: the model goes in only when the member has one of its own', () => {
  assert.equal(after(hermesArgs({ promptFile: '/p', cwd: '/c', model: 'nvidia/nemotron-3-ultra' }), '--model'), 'nvidia/nemotron-3-ultra');
  assert.equal(hermesArgs({ promptFile: '/p', cwd: '/c', model: '' }).includes('--model'), false);
});

test('hermes: replies', () => {
  const text = '{"action":"say","messages":["OK"]}';
  const ok = { code: 0, stdout: HERMES_ANSWER(text), stderr: 'Session: local-x\n\nsession_id: local-x\n' };
  assert.deepEqual(readHermes(ok), { ok: true, toolCalls: 0, usage: { in: 5045, out: 157 }, text, reason: '' });
  assert.ok(readHermes({ code: 0, stdout: `warning: something on stdout\n${HERMES_ANSWER(text)}`, stderr: '' }).ok, 'a line that is not a record is skipped');
  const bare = [hrec('system'), hrec('result', { session_id: 'local-x', exit_code: 0, text })].join('\n');
  assert.equal(readHermes({ code: 0, stdout: bare, stderr: '' }).usage, null, 'no tokens, no numbers');
  const tool = { code: 0, stdout: [
    hrec('system'),
    hrec('tool_use', { name: 'read_file', input: { path: 'marker.txt' } }),
    hrec('tool_result', { name: 'read_file', output: 'MARKER' }),
    hrec('result', { session_id: 'local-x', exit_code: 0, text: 'done', tokens: HTOKENS }),
  ].join('\n'), stderr: '' };
  assert.equal(readHermes(tool).toolCalls, 2, 'the reply reads fine, so chat() has to go by the count');
  const failed = { code: 1, stdout: [hrec('system'), hrec('result', { session_id: '', exit_code: 1, text: '', tokens: { input: 0, output: 0 } })].join('\n'),
    stderr: "Session: local-x\nError: invalid_params (toolsets: unknown or invalid toolset name: 'none')\n" };
  assert.deepEqual(readHermes(failed), { ok: false, toolCalls: 0, usage: null, text: '', reason: "status=error: Error: invalid_params (toolsets: unknown or invalid toolset name: 'none')" });
  assert.deepEqual(readHermes({ code: 1, stdout: '', stderr: '' }), { ok: false, toolCalls: 0, usage: null, text: '', reason: 'status=empty: no response text' });
  assert.equal(readHermes({ code: -2, timedOut: true, stdout: [hrec('system'), hrec('text', { text: 'half' })].join('\n'), stderr: '' }).reason, 'status=timeout: no response text', 'killed before the result');
});
