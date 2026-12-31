// Muse Code CLI adapter (Meta): one `muse exec` turn with every tool the CLI can switch off
// switched off, and any turn that still reached for a tool rejected.
//
// Checked against Muse Code 1.5.5 (muse exec --help and runs with its echo provider):
//   --json                  one JSON record per line on stdout; the reply is read from it
//   --prompt-file PATH      the prompt is a file in the member's folder, not an argument
//   --disable-shell, --disable-write      no shell, no file writes
//   --disable-web-tools, --disable-request-user-input, --disable-reminders
//                          no web, nobody to ask, no reminder agents behind the turn
//   --approval-mode untrusted   whatever is left stops for a review nobody answers
//   --approval-judge off   and no LLM judge to approve it either
//   --no-foreign-personal-context
//                          Muse otherwise puts the user's Claude Code and Codex rules and
//                          skills into the prompt
//   --no-session-log        nothing about the turn is kept on disk
// --permission-profile is not used: it names profiles the user has to define first.
// No flag switches off the read-only tools (file reads in the workspace), so the turn is
// also judged by what it did. readMuse() counts every tool record, every approval request
// and every task that is not the model answering; chat() rejects the turn when there is
// one. The member's folder holds nothing but the prompt file and is not a trusted
// workspace, so no project rules, skills or MCP servers load.
// The room's optional web search and photo viewing are not available to this preset.

export const TOOLS_OFF = [
  '--disable-shell', '--disable-write', '--disable-web-tools', '--disable-request-user-input',
  '--disable-reminders', '--no-foreign-personal-context', '--no-session-log',
];
export const APPROVAL_MODE = 'untrusted';

// model: Muse model id (agents.<id>.model; empty is Muse's own default).
// effort: --reasoning-effort. maxSteps: --max-model-steps, a bound on a turn that keeps
// going instead of answering; 0 leaves it to Muse.
export function museArgs({ promptFile, cwd, model, effort, maxSteps }) {
  const args = ['exec', '--json', '--prompt-file', promptFile, '--workspace', cwd,
    '--approval-mode', APPROVAL_MODE, '--approval-judge', 'off', ...TOOLS_OFF];
  if (model) args.push('--model', model);
  if (effort) args.push('--reasoning-effort', effort);
  if (Number(maxSteps) > 0) args.push('--max-model-steps', String(Math.floor(Number(maxSteps))));
  return args;
}

// The environment of one turn. configHome: a room-only folder that Muse takes as its
// settings folder (XDG_CONFIG_HOME), so the user's own Muse settings (MCP servers, skills,
// hooks) do not load; null keeps the user's. The launcher that runs the binary updates it
// on its own after a while, which would put an unverified binary behind a verified room, so
// the update is switched off for every call.
export function museEnv(configHome) {
  return { ...(configHome ? { XDG_CONFIG_HOME: configHome } : {}), MUSE_NO_AUTO_UPDATE: '1' };
}

// The task the model runs as when it answers. Anything else a turn proposes is a tool, a
// subagent or a reminder agent.
const MODEL_TASK = /^model\.[\w.-]+\.response$/;
// Record types that are a tool call or a request to make one. The names are not documented;
// the task rule below catches what a new Muse version may call them.
const TOOL_RECORD = /tool|approval/i;

const isTool = (x) => {
  const t = String(x.payload_type || '');
  if (TOOL_RECORD.test(t)) return true;
  if (t === 'task.lifecycle.proposed') {
    const kind = String(x.payload?.event?.task_kind || '');
    return kind !== '' && !MODEL_TASK.test(kind);
  }
  return false;
};

// Parses one `muse exec --json` reply. Returns {ok, toolCalls, usage, text, reason}.
// ok: the turn answered. toolCalls: tool calls, approval requests and non-model tasks the
// turn made. usage: {in, out} tokens of the turn, when reported.
// Exit codes: 0 ok, 1 error, 2 wrong options.
export function readMuse(r) {
  const records = [];
  for (const line of String(r.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* not a record */ }
  }
  const toolCalls = records.filter(isTool).length;
  const usageRec = records.filter((x) => x.payload_type === 'run.usage').pop()?.payload;
  const models = Array.isArray(usageRec?.models) ? usageRec.models : [];
  const sum = (k) => models.reduce((n, m) => n + (Number(m?.[k]) || 0), 0);
  const usage = models.length && Number.isFinite(Number(models[0].input_tokens)) ? { in: sum('input_tokens'), out: sum('output_tokens') + sum('reasoning_tokens') } : null;
  const last = records.filter((x) => String(x.payload_type || '').startsWith('run.terminal')).pop();
  const text = String(last?.payload?.text ?? records.filter((x) => x.payload_type === 'run.output.delta').map((x) => x.payload?.text || '').join('')).trim();
  const state = String(last?.payload?.terminal || '');
  if (!records.length) return { ok: false, toolCalls, usage: null, text: '', reason: `status=${r.timedOut ? 'timeout' : 'no reply'}` };
  if (!text || state !== 'completed') {
    return { ok: false, toolCalls, usage, text: '', reason: `status=${state || 'incomplete'}${last?.payload?.reason ? ` ${String(last.payload.reason).trim()}` : ''}`.trim() };
  }
  return { ok: true, toolCalls, usage, text, reason: toolCalls ? `used tools or agents ${toolCalls} time(s)` : '' };
}
