// OpenClaw CLI adapter: one `openclaw agent exec` turn with every tool removed.
//
// --isolated is deliberately not used. It drops the user's model providers as well, so on a
// machine whose default model comes from a custom provider the turn fails with "No model is
// configured" or "Unknown model". Instead the ambient config stays (models, credentials) and
// the turn is pinned by an overlay:
//   tools.profile "minimal"      the smallest tool set OpenClaw offers
//   tools.deny ["*", "message"]  blocks whatever the profile still lists; "message", which
//                                sends out to a chat, is named as well
//   tools.alsoAllow []           drops the user's extra allows (e.g. computer, browser)
//   tools.toolSearch false       otherwise the tool_search bridge stays and gets called
//   tools.codeMode false         no code-mode bridge (search / describe / call)
//   agents.defaults.contextInjection "never"
//                                workspace bootstrap files (AGENTS.md ...) are not injected:
//                                the member's brief is the only instruction it gets
// exec runs commands without approval prompts, so a turn that used anything is rejected
// (readOpenclaw) instead of being shown: a change in OpenClaw cannot quietly hand tools back.
// A per-agent tool policy in the user's config (agents.entries.<agent>.tools) would win over
// the overlay, so pin the agent the member runs as (agents.<id>.agent) if the config has one.
// The one thing the preset does not get is the room's optional web search.

// The tool overlay described above.
export const TOOLS_OFF = { profile: 'minimal', deny: ['*', 'message'], alsoAllow: [], toolSearch: false, codeMode: false };
export const NO_CONTEXT = { contextInjection: 'never' };

export function openclawOverlay() {
  return { tools: TOOLS_OFF, agents: { defaults: NO_CONTEXT } };
}

// The model must be given: without it exec has none (see the note on --isolated above).
// agent: the OpenClaw agent to run as, when the config names one.
export function openclawArgs({ cwd, thinking = 'low', timeoutSec, model, agent }) {
  const args = ['agent', 'exec', '--json', '--cwd', cwd, '--thinking', thinking, '--timeout', String(timeoutSec)];
  if (agent) args.push('--agent', agent);
  if (model) args.push('--model', model);
  args.push('--message-file', '-', '--config-override', JSON.stringify(openclawOverlay()));
  return args;
}

// The prompt goes in on stdin, so its length is not limited by the command line.
export function openclawPrompt(brief, turn) {
  return `${brief}\n\n=====\n\n${turn}`;
}

// Parses one `openclaw agent exec --json` reply. Returns {ok, toolCalls, usage, text, reason}.
// ok: the turn answered. toolCalls: tool calls plus bridge calls (tool search, describe,
// call) the turn made, and 1 if code mode engaged; 0 when the reply reports none. A reply
// only carries toolSummary / bridgeCalls / codeModeEngaged when something happened.
// usage: {in, out} tokens of the turn, when reported.
// Exit codes: 0 ok, 1 error / incomplete, 2 timeout.
export function readOpenclaw(r) {
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    return { ok: false, toolCalls: 0, usage: null, text: '', reason: `status=${r.timedOut ? 'timeout' : 'no reply'}` };
  }
  const text = j.ok === true && j.status === 'ok' ? String(j.final || '') : '';
  const usage = j.usage && Number.isFinite(Number(j.usage.input)) ? { in: Number(j.usage.input), out: Number(j.usage.output) || 0 } : null;
  const bridge = j.bridgeCalls || {};
  const bridgeCalls = ['search', 'describe', 'call'].reduce((n, k) => n + (Number(bridge[k]) || 0), 0);
  const calls = Number(j.toolSummary?.calls) || 0;
  const toolCalls = calls + bridgeCalls + (j.codeModeEngaged === true ? 1 : 0);
  if (!text.trim()) {
    return { ok: false, toolCalls, usage: null, text: '', reason: `status=${j.status || '?'} ${String(j.error?.message || '').trim()}`.trim() };
  }
  const what = [
    calls ? `${calls} tool call(s)${j.toolSummary?.tools?.length ? `: ${j.toolSummary.tools.join(', ')}` : ''}` : '',
    bridgeCalls ? `${bridgeCalls} bridge call(s)` : '',
    j.codeModeEngaged === true ? 'code mode engaged' : '',
  ].filter(Boolean);
  return { ok: true, toolCalls, usage, text, reason: toolCalls ? `used ${what.join(', ')}` : '' };
}
