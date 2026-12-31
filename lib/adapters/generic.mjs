// Generic CLI adapter: a member whose CLI is not one of the presets, described in config.json
// members.<id>.cli:
//   bin              executable name or full path (required)
//   args             fixed arguments (required)
//   promptVia        "append" (default: the prompt becomes the last argument) or "stdin"
//   out              "text" (default: stdout as is) or "json" (the field at jsonPath)
//   jsonPath         dot-separated path into the JSON reply, e.g. "result"
//   maxPromptChars   longest prompt accepted (default 120000)
//   timeoutSec       per-turn limit (default: the room's turnTimeoutSec)
// It only assembles what the config says, so keeping that CLI's tools off is the config
// author's job: run tools/verify-tools-off.mjs before switching the member on. Nothing runs
// through a shell.

export const DEFAULTS = { promptVia: 'append', out: 'text', maxPromptChars: 120000, timeoutSec: 0 };

// Members.<id>.cli with its defaults filled in, or null when it is not usable.
export function genericSpec(cli) {
  if (!cli || typeof cli !== 'object' || typeof cli.bin !== 'string' || !cli.bin.trim() || !Array.isArray(cli.args)) return null;
  const spec = { ...DEFAULTS, ...cli };
  if (!['append', 'stdin'].includes(spec.promptVia)) spec.promptVia = 'append';
  if (!['text', 'json'].includes(spec.out)) spec.out = 'text';
  if (spec.out === 'json' && (typeof spec.jsonPath !== 'string' || !spec.jsonPath.trim())) return null;
  if (!Number.isFinite(spec.maxPromptChars) || spec.maxPromptChars < 1000) spec.maxPromptChars = DEFAULTS.maxPromptChars;
  return spec;
}

export function genericArgs(spec, prompt) {
  const args = spec.args.map(String);
  if (spec.promptVia === 'append') args.push(prompt);
  return args;
}

// What goes in on stdin, or undefined when the prompt is an argument.
export function genericInput(spec, prompt) {
  return spec.promptVia === 'stdin' ? prompt : undefined;
}

const dig = (obj, dotted) => dotted.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);

// Parses one reply. Returns {ok, text, reason}.
export function readGeneric(r, spec) {  let text = r.stdout;
  if (spec.out === 'json') {
    try {
      const v = dig(JSON.parse(r.stdout), spec.jsonPath);
      text = typeof v === 'string' ? v : (v == null ? '' : JSON.stringify(v));
    } catch {
      text = '';
    }
  }
  if (r.code === 0 && text.trim()) return { ok: true, text, reason: '' };
  return { ok: false, text: '', reason: spec.out === 'json' && !text.trim() && r.code === 0 ? `no "${spec.jsonPath}" in the reply` : '' };
}
