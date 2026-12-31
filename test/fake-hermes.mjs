#!/usr/bin/env node
// A stand-in for the Hermes CLI, used by test/integration.test.mjs through the "hermes" preset.
// `hermes --version` names itself. `hermes chat --oneshot --query-file PATH --format stream-json
// ...` reads the prompt file and answers the way Hermes does: one JSON record per line, the
// last one carrying the member's reply and the tokens. The reply repeats what the stand-in was
// given, so the test can tell that the prompt file was read and that the call was pinned the
// way the preset says.

import fs from 'node:fs';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('Hermes Agent 0.0.0 (test) · stable · local 0000000');
  console.log('Install directory: /nowhere');
  process.exit(0);
}
if (argv[0] !== 'chat' || !argv.includes('--oneshot')) {
  console.error('fake hermes: only "chat --oneshot" and "--version"');
  process.exit(2);
}
const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : '');

const prompt = fs.readFileSync(after('--query-file'), 'utf8');
const lines = prompt.split('\n').filter((l) => /^#\d+ \d\d:\d\d:\d\d /.test(l));
const last = lines[lines.length - 1] || '(no history)';
const id = (last.match(/^#(\d+)/) || [])[1] || '?';
const who = (last.match(/^#\d+ \d\d:\d\d:\d\d (.+?): /) || [])[1] || '?';

// What the call came with. An empty --toolsets is the "no tools" of the preset; a name would
// be a toolset, and it is reported by that name so the test can tell the two apart.
const toolsets = argv.includes('--toolsets') ? after('--toolsets') : '(absent)';
const seen = [
  `toolsets=${toolsets === '' ? 'none' : toolsets}`,
  `turns=${after('--max-turns') || 'default'}`,
  `fresh=${['--resume', '--continue', '-c'].some((f) => argv.includes(f)) ? 'no' : 'yes'}`,
  `model=${after('--model') || 'default'}`,
].join(' ');

const text = JSON.stringify({ action: 'say', messages: [`FAKE-HERMES seen=#${id} by=${who} promptChars=${prompt.length} ${seen}`] });
const emit = (event) => console.log(JSON.stringify(event));
emit({ type: 'system', subtype: 'init', model: '', session_id: '' });
emit({ type: 'text', text: text.slice(0, 20) });
emit({ type: 'text', text: text.slice(20) });
emit({ type: 'result', session_id: 'local-test', exit_code: 0, text, tokens: { input: 2345, output: 78, total: 2423, cache_read: 0, cache_write: 0 }, duration_ms: 5 });
