// Hermes CLI adapter: one `hermes chat --oneshot` turn that is given no toolset.
//
// --toolsets names the toolsets a turn gets. Given an empty value the turn starts with none,
// where the user's own Hermes starts with the saved set of its platform (terminal, file,
// code execution, browser, ...). Hermes 1.1.2 has no name for "no tools" (an unknown name is
// refused), so the empty value is the one. Checked on 1.1.2: asked to read the files of its
// folder, the turn answered without a tool call (tools/verify-tools-off.mjs), and its request
// stayed the size of one with nothing to run. --max-turns 1 bounds the turn to one model call.
// A Hermes update can change what the empty value means, so the turn is judged by what it did
// rather than by this argument: readHermes counts the tool events of the stream, and the room
// rejects a turn that made any. Run the check again after an update.
// No --resume / --continue: a fresh session each turn. The prompt goes in as a file, so its
// length is not limited by the command line.
// Unlike Muse, the member gets no settings folder of its own: it runs on the user's Hermes,
// model and persona included.

// The two flags that keep the turn from using anything.
export const TOOLS_OFF = ['--toolsets', '', '--max-turns', '1'];

// model: the member's model, when it has one of its own; without it Hermes uses its own default.
export function hermesArgs({ promptFile, cwd, model }) {
  const args = ['chat', '--oneshot', '--query-file', promptFile, '--format', 'stream-json', '--quiet', ...TOOLS_OFF, '--in', cwd];
  if (model) args.push('--model', model);
  return args;
}

// Parses one `hermes chat --oneshot --format stream-json` reply. Returns {ok, toolCalls, usage, text, reason}.
// The reply is one JSON record per line: system, text deltas, tool_use / tool_result, and
// last a result. ok: the result carries the turn's answer. toolCalls: the tool events of the
// stream, 0 when there are none. usage: {in, out} tokens of the turn, when reported.
export function readHermes(r) {
  let text = '';
  let usage = null;
  let toolCalls = 0;
  let exit = null;
  for (const line of String(r.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; } // not a record
    if (event.type === 'tool_use' || event.type === 'tool_result') toolCalls++;
    else if (event.type === 'result') {
      text = String(event.text || '').trim();
      exit = Number(event.exit_code) || 0;
      if (event.tokens && Number.isFinite(Number(event.tokens.input))) usage = { in: Number(event.tokens.input), out: Number(event.tokens.output) || 0 };
    }
  }
  if (!text) {
    // What went wrong is on stderr, between the session lines ("Error: invalid_params ...").
    const why = String(r.stderr || '').split('\n').map((l) => l.trim()).find((l) => /^error\b/i.test(l))
      || (exit ? `exit=${exit}` : 'no response text');
    return { ok: false, toolCalls, usage: null, text: '', reason: `status=${r.timedOut ? 'timeout' : exit ? 'error' : 'empty'}: ${why}` };
  }
  return { ok: true, toolCalls, usage, text, reason: '' };
}
