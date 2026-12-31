// ZCode CLI adapter: one `zcode -p` turn with every tool removed.
//
// The CLI ships inside the ZCode desktop app: an AppImage mounted at
// /tmp/.mount_ZCode.<random>/resources/glm/zcode.cjs, run with a plain Node. The mount name
// changes every time the app starts and old mounts can stay behind, so findZcode() picks the
// highest version. On Windows there is no AppImage: give the executable in config.json
// "bins.zcode" instead.
//
// Tools:
//   --disallowed-tools names every built-in tool (ZCode matches whole names only, there is
//     no wildcard) and --toolsearch-mode off keeps the deferred ones from loading.
//   --mode plan is required: in yolo and guarded mode ZCode allows a tool call before it
//     even looks at the disallow list.
//   The user's setup (plugins, MCP servers, skills) cannot be switched off with a flag or
//     with a project config file, and their tools would still be offered to the model. So
//     the turn runs with ZCODE_STORAGE_DIR pointed at a room-only folder: none of that
//     loads, while the login (kept outside the folder) still works.
// The reply carries no tool-call count, so the per-turn check is what it does report: web
// use. The room's optional web search is not available to this preset.

// Every built-in tool name found in the CLI bundle. Naming a tool this CLI version does
// not have is harmless.
export const TOOLS_OFF = [
  'Agent', 'AskUserQuestion', 'Bash', 'Edit', 'Read', 'Write', 'WebSearch', 'WebFetch',
  'Skill', 'TodoWrite', 'TodoRead', 'Glob', 'Grep', 'LocalToolSearch', 'ExitPlanMode',
  'CreateSession', 'SendToSession', 'ForkSession', 'InterruptSession', 'OpenSession', 'ListSessions',
  'ListProjects', 'ReadSession', 'RenameSession', 'SetSessionArchived', 'SetSessionPinned',
  'CronCreate', 'CronUpdate', 'CronDelete', 'CronList', 'CronPauseSelf', 'OffPeakCreate', 'OffPeakList',
  'WaitSessions',
];

// The prompt travels as one command-line argument, and Linux caps a single argument at
// 128 KiB. Korean takes three bytes per character, so the budget is counted in bytes.
export const MAX_PROMPT_BYTES = 100000;
// The same budget as a character count, for the caller that trims the history.
export const MAX_PROMPT_CHARS = 30000;

export function zcodeArgs({ prompt, cwd }) {
  return [
    '-p', prompt, '--json', '--mode', 'plan', '--toolsearch-mode', 'off', '--cwd', cwd, '--surface', 'terminal', '--no-color',
    '--silent-turn-reminder', 'off', '--total-tokens-reminder', 'off', '--agent-always-background', 'off',
    // Last option: this one swallows every following token until the next "--".
    '--disallowed-tools', ...TOOLS_OFF,
  ];
}

// The environment of one turn: only the storage folder is redirected.
export function zcodeEnv(storageDir) {
  return { ZCODE_STORAGE_DIR: storageDir };
}

// Parses one `zcode -p --json` reply. Returns {ok, webCalls, usage, text, reason}.
// webCalls: web fetches + searches the turn made (the only tool use the reply reports).
// usage: {in, out} tokens of the turn, when reported.
export function readZcode(r) {
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    return { ok: false, webCalls: 0, usage: null, text: '', reason: `status=${r.timedOut ? 'timeout' : 'no reply'}` };
  }
  const text = String(j.response || '').trim();
  const webCalls = (Number(j.usage?.webFetchRequests) || 0) + (Number(j.usage?.webSearchRequests) || 0);
  const usage = j.usage && Number.isFinite(Number(j.usage.inputTokens)) ? { in: Number(j.usage.inputTokens), out: Number(j.usage.outputTokens) || 0 } : null;
  if (!text) return { ok: false, webCalls, usage: null, text: '', reason: 'status=empty' };
  return { ok: true, webCalls, usage, text, reason: webCalls ? `used the web ${webCalls} time(s)` : '' };
}

// "/proc/self/mountinfo": "... /tmp/.mount_ZCode.XXXX ro,... - fuse.ZCode-4.2.4-linux-x64.AppImage ..."
const MOUNT_RE = / (\S+) \S+ \S+ - fuse\.ZCode-(\d[\d.]*)-linux-x64\.AppImage /;
const cmp = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
};

// The newest mounted ZCode CLI, as {cmd, args, ver}, or null when the app is not running.
export function findZcode(mountinfo, exists, node) {
  let best = null;
  for (const line of String(mountinfo || '').split('\n')) {
    const m = MOUNT_RE.exec(line);
    if (!m) continue;
    const cli = `${m[1]}/resources/glm/zcode.cjs`;
    if (!exists(cli)) continue;
    const ver = m[2].split('.').map(Number);
    if (!best || cmp(ver, best.ver) > 0) best = { cmd: node, args: [cli], ver };
  }
  return best;
}
