#!/usr/bin/env node
// A stand-in for the Muse Code CLI, used by test/integration.test.mjs through the "muse"
// preset. `muse --version` names itself. `muse exec --json --prompt-file PATH ...` reads the
// prompt file and answers the way Muse does: one JSON record per line, the last one carrying
// the member's reply. The reply repeats what the stand-in was given, so the test can tell
// that the prompt file was read and that the call was pinned the way the preset says.

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('Muse Code 0.0.0 (test)');
  process.exit(0);
}
if (argv[0] !== 'exec' || !argv.includes('--json')) {
  console.error('fake muse: only "exec --json" and "--version"');
  process.exit(2);
}
const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : '');

const prompt = fs.readFileSync(after('--prompt-file'), 'utf8');
const lines = prompt.split('\n').filter((l) => /^#\d+ \d\d:\d\d:\d\d /.test(l));
const last = lines[lines.length - 1] || '(no history)';
const id = (last.match(/^#(\d+)/) || [])[1] || '?';
const who = (last.match(/^#\d+ \d\d:\d\d:\d\d (.+?): /) || [])[1] || '?';

// What the call came with. The login should be the only thing that reaches the stand-in from
// the user's real Muse folder: a link to it inside the room's own settings folder.
const xdg = process.env.XDG_CONFIG_HOME || '';
const link = path.join(xdg, 'muse', 'auth.json');
let auth = 'no-xdg';
try { auth = fs.lstatSync(link).isSymbolicLink() && fs.readFileSync(link, 'utf8').includes('login') ? 'auth=linked' : 'auth=not-linked'; } catch { auth = 'auth=missing'; }
const seen = [
  `approval=${after('--approval-mode') || 'default'}`,
  `judge=${after('--approval-judge') || 'default'}`,
  `update=${process.env.MUSE_NO_AUTO_UPDATE === '1' ? 'off' : 'on'}`,
  xdg ? (fs.existsSync(path.join(xdg, 'muse', 'settings.json')) ? 'settings=user' : 'settings=isolated') : 'settings=user',
  auth,
  `tools=${['--disable-shell', '--disable-write', '--disable-web-tools', '--disable-reminders', '--no-foreign-personal-context'].every((f) => argv.includes(f)) ? 'off' : 'ON'}`,
  `model=${after('--model') || 'default'}`,
  `effort=${after('--reasoning-effort') || 'default'}`,
  `steps=${after('--max-model-steps') || 'none'}`,
].join(' ');

const text = JSON.stringify({ action: 'say', messages: [`FAKE-MUSE seen=#${id} by=${who} promptChars=${prompt.length} ${seen}`] });
const rec = (seq, payload_type, payload) => console.log(JSON.stringify({ schema_version: 1, sequence: seq, record_type: 'event', payload_type, payload_schema_version: 1, payload }));
rec(3, 'turn.input.user', { kind: 'turn_input_user', prompt });
rec(6, 'task.lifecycle.proposed', { kind: 'task_lifecycle', event: { kind: 'proposed', task_kind: 'model.muse-spark.response' } });
rec(10, 'run.output.delta', { kind: 'run_output_delta', text });
rec(1, 'run.usage', { kind: 'run_usage', models: [{ model: 'muse-spark-test', input_tokens: 1234, cached_tokens: 0, output_tokens: 56, reasoning_tokens: 7, calls: 1 }], calls: 1 });
rec(18, 'run.terminal.completed', { kind: 'run_terminal', terminal: 'completed', text, reason: null });
