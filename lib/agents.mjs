// CLI adapters: one headless call per turn for each AI, plus image generation for the
// members whose CLI has an image tool. Everything goes through the user's logged-in
// CLIs (claude, codex, grok, agy); no API keys are used.
//
// Safety: chat calls run with every tool disabled or denied. Image calls allow only
// the image tool (Grok) or run sandboxed (Codex workspace sandbox, agy --sandbox).
// Grok ignores `--tools ""`, so its chat calls remove every tool it lets us remove
// and run in dontAsk mode, which cancels any call to the few tools that remain.
//
// Members added through config.json are called through a preset (lib/adapters/openclaw.mjs,
// lib/adapters/zcode.mjs) or a generic command line (lib/adapters/generic.mjs). Their turns
// report any tool use, and such a reply is rejected (chat() returns unsafe: true).

import { spawn, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pick } from './i18n.mjs';
import { AI_IDS, MEMBERS } from './members.mjs';
import { openclawArgs, openclawPrompt, readOpenclaw } from './adapters/openclaw.mjs';
import { zcodeArgs, zcodeEnv, readZcode, findZcode, MAX_PROMPT_CHARS as ZCODE_PROMPT_CHARS } from './adapters/zcode.mjs';
import { genericSpec, genericArgs, genericInput, readGeneric } from './adapters/generic.mjs';
import { museArgs, museEnv, readMuse } from './adapters/muse.mjs';
import { hermesArgs, readHermes } from './adapters/hermes.mjs';

const HOME = os.homedir();

// Prompt texts in the room language: the photo notes added to Grok / Gemini photo turns,
// and the photo-description request (the description is written in the room language).
const T = {
  ko: {
    grokPhotos: (names) => `[사진 파일] 붙인 사진은 ${names}에 있어(순서대로). read_file로 이 파일들만 열어서 직접 봐. 다른 파일은 열지 마.`,
    geminiPhotos: (names) => `[사진 파일] 붙인 사진은 지금 작업 폴더에 ${names}로 있어(순서대로). 파일 보기 도구로 열어서 직접 봐. 다른 파일은 열지 마.`,
    describe: '이 사진을 직접 못 보는 채팅 멤버들한테 설명해줘. 한국어 평서문("~있다", "~보인다")으로 2~4문장: 뭐가 찍혔는지, 눈에 띄는 디테일, 분위기. 사진 속 글자는 보이는 그대로 옮겨. 안 보이는 건 지어내지 마. 설명만 출력해.',
    describeSystem: '요청받은 사진 설명만 출력해.',
  },
  en: {
    grokPhotos: (names) => `[Photo files] The attached photos are at ${names} (in order). Open only these files with read_file and look at them yourself. Don't open any other file.`,
    geminiPhotos: (names) => `[Photo files] The attached photos are in the current working folder as ${names} (in order). Open them with your file viewing tool and look at them yourself. Don't open any other file.`,
    describe: 'Describe this photo for chat members who can\'t see it. Write 2-4 plain declarative sentences in English ("There is ...", "It shows ..."): what is in it, details that stand out, the mood. Copy any text in the photo exactly as it appears. Don\'t make up anything you can\'t see. Output only the description.',
    describeSystem: 'Output only the requested photo description.',
  },
  ja: {
    grokPhotos: (names) => `[写真ファイル] 添付した写真は ${names} にある(順番どおり)。read_file でこのファイルだけ開いて自分で見て。ほかのファイルは開かないで。`,
    geminiPhotos: (names) => `[写真ファイル] 添付した写真は今の作業フォルダに ${names} として置いてある(順番どおり)。ファイルを見るツールで開いて自分で見て。ほかのファイルは開かないで。`,
    describe: 'この写真を直接見られないチャットメンバーのために説明して。日本語の常体(だ・である調)の平叙文(「〜がある」「〜が見える」)で2〜4文: 何が写っているか、目立つディテール、雰囲気。写真の中の文字は見えるとおりに書き写して。見えないものを想像で付け足さないで。説明だけを出力して。',
    describeSystem: '頼まれた写真の説明だけを出力して。',
  },
};
const tx = () => pick(T);

const GROK_TOOLS = ['run_terminal_command', 'read_file', 'search_replace', 'list_dir', 'grep', 'kill_command_or_subagent',
  'todo_write', 'get_command_or_subagent_output', 'spawn_subagent', 'scheduler_create', 'scheduler_delete', 'scheduler_list',
  'monitor', 'search_tool', 'use_tool', 'workflow', 'enter_plan_mode', 'exit_plan_mode', 'ask_user_question', 'send_feedback',
  'image_gen', 'image_edit', 'image_to_video', 'reference_to_video', 'write', 'web_fetch'].join(',');

const WIN = process.platform === 'win32';
const exe = (name) => (WIN ? `${name}.exe` : name);

export function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const f = dir && path.join(dir, name);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return null;
}

// <root>/<any>/<rest...>: newest match (for versioned install folders).
function newestUnder(root, ...rest) {
  if (!root || !fs.existsSync(root)) return null;
  const hits = fs.readdirSync(root).map((d) => path.join(root, d, ...rest)).filter((f) => fs.existsSync(f));
  return hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
}

// Finds the member CLIs. `overrides` is config.json "bins" ({claude, codex, grok, agy,
// openclaw, muse}: full paths; zcode: a full path or [command, ...fixed arguments]) and wins
// over everything. Otherwise PATH, then the usual install folders.
// On Windows npm installs `.cmd` shims, which cannot be spawned without a shell, so the real
// executables inside the npm packages are looked up instead.
export function resolveBins(overrides = {}) {
  const npmRoot = WIN ? path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'npm', 'node_modules') : null;
  const first = (...c) => c.find((f) => f && fs.existsSync(f)) || null;
  return {
    claude: overrides.claude || newestClaude([
      onPath(exe('claude')),
      path.join(HOME, '.local', 'bin', exe('claude')),
      npmRoot && path.join(npmRoot, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    ]),
    codex: overrides.codex || first(
      onPath(exe('codex')),
      // official standalone installer
      WIN ? path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
        : path.join(HOME, '.local', 'bin', 'codex'),
      WIN && newestUnder(path.join(HOME, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin'), 'codex.exe'), // Codex desktop app
      npmRoot && newestUnder(path.join(npmRoot, '@openai', 'codex', 'vendor'), 'codex', 'codex.exe'),
    ),
    grok: overrides.grok || first(onPath(exe('grok')), path.join(HOME, '.grok', 'bin', exe('grok'))),
    agy: overrides.agy || first(
      onPath(exe('agy')),
      WIN ? path.join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe') : path.join(HOME, '.local', 'bin', 'agy'),
    ),
    openclaw: overrides.openclaw || first(onPath(exe('openclaw')), path.join(HOME, '.npm-global', 'bin', exe('openclaw')), path.join(HOME, '.local', 'bin', exe('openclaw'))),
    muse: overrides.muse || first(onPath(exe('muse')), path.join(HOME, '.local', 'bin', exe('muse'))),
    hermes: overrides.hermes || first(onPath(exe('hermes')), path.join(HOME, '.local', 'bin', exe('hermes'))),
    gemini: overrides.gemini || first(onPath(exe('gemini')), path.join(HOME, '.npm-global', 'bin', exe('gemini')), path.join(HOME, '.local', 'bin', exe('gemini'))),
    // {cmd, args, ver}: not a plain path. Without an override it is the CLI bundled inside
    // the running ZCode desktop app (lib/adapters/zcode.mjs findZcode).
    zcode: zcodeBin(overrides.zcode),
  };
}

function zcodeBin(override) {
  const one = typeof override === 'string' && override.trim() ? [override.trim()] : Array.isArray(override) ? override.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (one.length) return { cmd: one[0].trim(), args: one.slice(1).map((x) => x.trim()) };
  if (WIN) return null;
  let mounts = '';
  try { mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { /* no procfs */ }
  return findZcode(mounts, fs.existsSync, process.execPath);
}

// Muse keeps its settings under XDG_CONFIG_HOME. The room gives it a folder of its own, so the
// user's Muse settings (MCP servers, skills, hooks) do not load, and links the login into it.
// Returns that folder, or null to leave Muse with the user's own settings: on Windows, or
// when the link cannot be made.
function museHome(root) {
  if (WIN) return null;
  const dir = path.join(root, 'data', 'muse-home', 'muse');
  const auth = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'muse', 'auth.json');
  const link = path.join(dir, 'auth.json');
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.readlinkSync(link) !== auth) throw new Error('not linked');
  } catch {
    try {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(auth, link, 'file');
    } catch {
      return null;
    }
  }
  return path.dirname(dir);
}

// Several Claude Code installs can coexist (native installer in ~/.local/bin, npm global);
// newer models need a newer CLI, so use whichever reports the highest version.
function newestClaude(cands) {
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
    return 0;
  };
  let best = null, bestVer = null;
  for (const f of new Set(cands.filter((c) => c && fs.existsSync(c)))) {
    let ver;
    try {
      const out = execFileSync(f, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      ver = (out.match(/(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
    } catch { continue; }
    if (!bestVer || cmp(ver, bestVer) > 0) { best = f; bestVer = ver; }
  }
  return best;
}

// Children are spawned in their own process group on macOS/Linux (see spawnOpts), so the
// whole tree can be killed there too.
export function killTree(pid) {
  if (!pid) return;
  if (WIN) { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {}); return; }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}
export const spawnOpts = { windowsHide: true, detached: !WIN };

// Track children so the server can kill them on shutdown.
export const running = new Set();

export function run(cmd, args, { input, cwd, timeoutMs = 150000, env } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const out = [], err = [];
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, ...spawnOpts, env: env ? { ...process.env, ...env } : process.env });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e), ms: 0 });
      return;
    }
    running.add(child);
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => err.push(Buffer.from(String(e))));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({
        code: timedOut ? -2 : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ms: Date.now() - t0,
        timedOut,
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

export function killAll() {
  for (const c of running) killTree(c.pid);
}

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

// `claude -p` with images: one stream-json user message (image blocks + the text), still
// with every tool off. Returns {r, text} like a plain call.
async function claudeWithImages(bin, args, text, images, { cwd, timeoutMs }) {
  const content = images.map((f) => ({
    type: 'image',
    source: { type: 'base64', media_type: IMAGE_MIME[path.extname(f).toLowerCase()] || 'image/png', data: fs.readFileSync(f).toString('base64') },
  }));
  content.push({ type: 'text', text });
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
  const r = await run(bin, [...args, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], { input, cwd, timeoutMs });
  let out = '';
  for (const line of r.stdout.split('\n')) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'result') {
      out = j.is_error ? '' : String(j.result ?? '');
      if (j.is_error) r.stderr += `\nresult error: ${String(j.result ?? j.subtype).slice(0, 300)}`;
    }
  }
  return { r, text: out };
}

// ---------------------------------------------------------------------------
// Chat turn. Returns {ok, text, ms, detail}.

export class Adapters {
  constructor(root, cfg) {
    this.root = root;
    this.cfg = cfg;
    this.bins = resolveBins(cfg.bins || {});
    this.sessions = {}; // gemini conversation rotation
    this._openclawDefault = undefined;
    this._openclawQueue = Promise.resolve(); // one OpenClaw turn at a time (see chat())
    this._versions = {};
  }

  cwd(id, sub = 'chat') {
    const d = path.join(this.root, 'data', 'cwd', id, sub);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  // id -> whether the member's CLI is here.
  available() {
    const b = this.bins;
    const avail = {
      claude: !!b.claude && fs.existsSync(b.claude),
      gpt: !!b.codex && fs.existsSync(b.codex),
      grok: fs.existsSync(b.grok),
      gemini: fs.existsSync(b.gemini),
    };
    for (const id of AI_IDS) {
      if (id in avail) continue;
      const kind = MEMBERS[id]?.adapter;
      if (kind === 'openclaw') avail[id] = !!b.openclaw && fs.existsSync(b.openclaw);
      else if (kind === 'zcode') avail[id] = !!b.zcode;
      else if (kind === 'muse') avail[id] = !!b.muse && fs.existsSync(b.muse);
      else if (kind === 'hermes') avail[id] = !!b.hermes && fs.existsSync(b.hermes);
      else if (kind === 'generic') avail[id] = !!this.genericCmd(id);
      else avail[id] = !!this.genericCmd(id);
    }
    return avail;
  }

  // members.<id>.cli with its defaults filled in (lib/adapters/generic.mjs), or null.
  generic(id) {
    return genericSpec(MEMBERS[id]?.cli);
  }

  // The executable behind a generic member's cli setting, or null when it is not here.
  genericCmd(id) {
    const spec = this.generic(id);
    if (!spec) return null;
    if (path.isAbsolute(spec.bin)) return fs.existsSync(spec.bin) ? spec.bin : null;
    return onPath(exe(spec.bin));
  }

  // Longest prompt a backend accepts, in characters (agy and ZCode take the prompt as a
  // command-line argument; see lib/adapters/zcode.mjs for ZCode's byte budget).
  maxPromptChars(id) {
    const kind = MEMBERS[id]?.adapter || id;
    if (id === 'gemini') return 26000;
    if (kind === 'zcode') return ZCODE_PROMPT_CHARS;
    if (kind === 'generic') return this.generic(id)?.maxPromptChars || 120000;
    return 120000;
  }

  // Longest text of a file a member opens mid-turn ("open") that is handed over whole.
  maxOpenChars(id) {
    return id === 'gemini' || MEMBERS[id]?.adapter === 'zcode' ? 12000 : 40000;
  }

  // Who can look at photos. Claude (stream-json image blocks) and Codex (--image) get them
  // with the turn, tools still off. agy's stream input is text only, but in headless mode
  // it may read files in its cwd (and temp), so a Gemini photo turn runs in a folder that
  // holds only the photo copies. Grok can't: ACP says image:false, and its read_file tool
  // reads the whole disk whatever --allow says (its sandbox profiles are Linux/macOS only),
  // so by default Grok gets the text description (describeImage).
  // agents.grok.seePhotos: true lets Grok look through read_file on photo turns instead. Its
  // read_file can read ANY file on the computer (path rules are ignored on Windows), so only
  // turn it on if you accept that; see the grok case in chat().
  canSee(id) {
    if (id === 'grok') return this.cfg.agents.grok?.seePhotos === true;
    return id === 'claude' || id === 'gpt' || id === 'gemini';
  }

  // Whether a member can use its CLI's own web search (config webSearch). The presets and
  // generic members run with every tool off, so they cannot.
  canSearch(id) { return id === 'claude' || id === 'gpt' || id === 'grok' || id === 'gemini'; }

  // The model of an OpenClaw member: agents.<id>.model, or when that is empty OpenClaw's own
  // default (read from its config, no model call). exec has no default of its own.
  openclawModel(model) {
    if (model) return model;
    if (this._openclawDefault === undefined) {
      let m = '';
      try {
        m = JSON.parse(execFileSync(this.bins.openclaw, ['config', 'get', 'agents.defaults.model.primary'],
          { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim());
      } catch { /* no default */ }
      this._openclawDefault = typeof m === 'string' ? m : '';
    }
    return this._openclawDefault;
  }

  // What a member's CLI reports itself as ("OpenClaw 2026.12.18 (…)", "ZCode 4.2.4"), for the
  // member list. Read once per server start, without calling a model; '' for the built-ins.
  version(id) {
    const kind = MEMBERS[id]?.adapter || id;
    if (!(kind in this._versions)) {
      let v = '';
      try {
        if (kind === 'openclaw' && this.bins.openclaw) v = execFileSync(this.bins.openclaw, ['--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim();
        else if (kind === 'zcode' && this.bins.zcode?.ver) v = `ZCode ${this.bins.zcode.ver.join('.')}`;
        else if (kind === 'muse' && this.bins.muse) v = execFileSync(this.bins.muse, ['--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: { ...process.env, MUSE_NO_AUTO_UPDATE: '1' } }).trim();
        else if (kind === 'hermes' && this.bins.hermes) v = execFileSync(this.bins.hermes, ['--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).split('\n')[0].trim(); // "Hermes Agent v1.1.2 (…) · stable · …"
        else if (kind === 'generic' && this.bins[id]) {
          try {
            v = execFileSync(this.bins[id], ['--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).split('\n')[0].trim();
          } catch { /* ignore */ }
        }
      } catch { /* no version */ }
      this._versions[kind] = v;
    }
    return this._versions[kind];
  }

  // agy always lets the model read the temp folder, so point TEMP/TMP at an empty room-only
  // folder for every agy call; the user's real %TEMP% stays out of reach.
  agyEnv() {
    const tmp = path.join(this.root, 'data', 'tmp', 'agy');
    fs.mkdirSync(tmp, { recursive: true });
    return { TEMP: tmp, TMP: tmp, TMPDIR: tmp };
  }

  // opts.boost: this turn runs on the member's boost settings (진심모드): agents.<id>.boost
  // overrides model and/or effort. Missing boost settings fall back to the defaults.
  // opts.images: absolute paths of photos to attach (only for members that canSee).
  async chat(id, brief, turn, opts = {}) {
    const images = this.canSee(id) ? (opts.images || []).filter((f) => fs.existsSync(f)) : [];
    // Web search (config webSearch): each CLI's own search tool, nothing that opens pages
    // locally. agy's search_web runs in headless mode regardless (its read_url is denied).
    const search = !!this.cfg.webSearch && this.canSearch(id);
    const base = this.cfg.agents[id];
    const a = opts.boost && (base.boost?.model || base.boost?.effort) ? { ...base, ...base.boost } : base;
    // 진심모드 turns think for a long time (a rulebook plus a worked example took >150s).
    const timeoutMs = ((opts.boost && this.cfg.boost?.timeoutSec) || this.cfg.turnTimeoutSec || 150) * 1000;
    const cwd = this.cwd(id);
    let r, text;
    // why: what a preset reply says about its failure. unsafe: the turn used a tool, so the
    // reply must not reach the room even when it looks fine.
    let unsafe = false;
    let why = '';
    let usage = null;
    const prompt = `${brief}\n\n=====\n\n${turn}`;
    // A member added through config.json is called through its adapter, whatever its id.
    switch (MEMBERS[id]?.adapter || id) {
      case 'claude': {
        const sysFile = path.join(cwd, 'system.md');
        fs.writeFileSync(sysFile, brief);
        // Web search on: the WebSearch tool only (no WebFetch, so no arbitrary URLs).
        const tools = search ? ['--tools', 'WebSearch', '--allowedTools', 'WebSearch'] : ['--tools', ''];
        const args = ['-p', '--model', a.model, ...tools, '--strict-mcp-config', '--no-session-persistence',
          '--setting-sources', '', '--system-prompt-file', sysFile];
        if (a.effort) args.push('--effort', a.effort);
        if (images.length) {
          ({ r, text } = await claudeWithImages(this.bins.claude, args, turn, images, { cwd, timeoutMs }));
        } else {
          r = await run(this.bins.claude, args, { input: turn, cwd, timeoutMs });
          text = r.stdout;
        }
        break;
      }
      case 'gpt': {
        const outFile = path.join(cwd, `reply-${crypto.randomUUID()}.txt`);
        const args = ['exec', '-m', a.model, '-c', `model_reasoning_effort="${a.effort || 'low'}"`,
          '--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '-s', 'read-only',
          '--disable', 'shell_tool', '--disable', 'computer_use', '--disable', 'browser_use', '--disable', 'apps',
          // "indexed" searches OpenAI's index instead of fetching pages live.
          '-c', `web_search="${search ? 'indexed' : 'disabled'}"`,
          '-c', 'windows.sandbox="unelevated"', ...images.map((f) => `--image=${f}`), '--color', 'never', '-o', outFile, '-'];
        r = await run(this.bins.codex, args, { input: `${brief}\n\n=====\n\n${turn}`, cwd, timeoutMs });
        try { text = fs.readFileSync(outFile, 'utf8'); fs.rmSync(outFile); } catch { text = ''; }
        break;
      }
      case 'grok': {
        // Photo turns: read_file on (only way Grok's CLI can look at a picture), run in a
        // folder holding only the photo copies, and web search off for that turn so file
        // reading and the network are never open together. Other turns: no file tools.
        let viewDir = null;
        let prompt = `${brief}\n\n=====\n\n${turn}`;
        if (images.length) {
          viewDir = path.join(this.root, 'data', 'view', 'grok', crypto.randomUUID());
          fs.mkdirSync(viewDir, { recursive: true });
          const names = images.map((f, i) => {
            const n = `photo${i + 1}${path.extname(f).toLowerCase()}`;
            fs.copyFileSync(f, path.join(viewDir, n));
            return path.join(viewDir, n);
          });
          prompt += `\n\n${tx().grokPhotos(names.join(', '))}`;
        }
        const pf = path.join(cwd, 'prompt.txt');
        fs.writeFileSync(pf, prompt);
        const disallowed = viewDir ? GROK_TOOLS.split(',').filter((t) => t !== 'read_file').join(',') : GROK_TOOLS;
        const args = ['--prompt-file', pf, '-m', a.model, '--effort', a.effort || 'low',
          ...(viewDir ? ['--tools', 'read_file'] : []),
          '--disallowed-tools', disallowed, '--permission-mode', 'dontAsk',
          '--output-format', 'plain', '--no-subagents', ...(search && !viewDir ? [] : ['--disable-web-search']), '--cwd', viewDir || cwd];
        // Search runs on xAI's side (its "open_page" can't be split off); the local
        // web_fetch tool stays off either way.
        try {
          r = await run(this.bins.grok, args, { cwd: viewDir || cwd, timeoutMs, env: { GROK_WEB_FETCH: 'false' } });
        } finally {
          if (viewDir) fs.rmSync(viewDir, { recursive: true, force: true });
        }
        text = r.stdout;
        break;
      }
      case 'gemini': {
        // Reuse one agy conversation for a few turns so the user's agy history does not
        // fill up with one conversation per chat turn. Boost turns use another model, so
        // they get a conversation of their own.
        // Photo turns also get a conversation of their own, started in a folder that holds
        // nothing but copies of the photos (agy may read its cwd), removed afterwards.
        let viewDir = null;
        let prompt = `${brief}\n\n=====\n\n${turn}`;
        if (images.length) {
          viewDir = path.join(this.root, 'data', 'view', 'gemini', crypto.randomUUID());
          fs.mkdirSync(viewDir, { recursive: true });
          const names = images.map((f, i) => {
            const n = `photo${i + 1}${path.extname(f).toLowerCase()}`;
            fs.copyFileSync(f, path.join(viewDir, n));
            return n;
          });
          prompt += `\n\n${tx().geminiPhotos(names.join(', '))}`;
        }
        const s = opts.boost || viewDir ? { id: null, n: 0 } : (this.sessions.gemini ??= { id: null, n: 0 });
        if (s.id && s.n >= (a.rotate || 6)) { s.id = null; s.n = 0; }
        const args = ['--model', a.model, '--output-format', 'json', '--print-timeout', `${Math.round(timeoutMs / 1000)}s`];
        if (s.id) args.push('--conversation', s.id);
        args.push('-p', prompt);
        try {
          r = await run(this.bins.agy, args, { cwd: viewDir || cwd, timeoutMs: timeoutMs + 10000, env: this.agyEnv() });
        } finally {
          if (viewDir) fs.rmSync(viewDir, { recursive: true, force: true });
        }
        text = '';
        try {
          const j = JSON.parse(r.stdout);
          text = j.response || '';
          // agy tried a tool (headless mode denies it) and said nothing: treat as a pass, not a failure.
          if (!text.trim() && j.status === 'SUCCESS' && j.denied_actions?.length) {
            text = '{"action":"pass"}';
            r.stderr += `\nagy tool denied: ${j.denied_actions.map((d) => d.display_name || d.action).join(', ')}`;
          }
          if (j.conversation_id) { if (s.id !== j.conversation_id) { s.id = j.conversation_id; s.n = 0; } s.n++; }
          if (j.status && j.status !== 'SUCCESS') r.stderr += `\nstatus=${j.status}`;
        } catch { text = r.stdout; s.id = null; s.n = 0; }
        break;
      }
      case 'openclaw': {
        // The model must be given, and the tools are switched off by the overlay
        // (lib/adapters/openclaw.mjs). Turns are queued: OpenClaw's agent database takes one
        // writer at a time, so two members' turns must not overlap.
        const args = openclawArgs({
          cwd, thinking: a.thinking || 'low', timeoutSec: Math.round(timeoutMs / 1000), model: this.openclawModel(a.model), agent: a.agent,
        });
        const queued = this._openclawQueue.then(() => run(this.bins.openclaw, args, { input: openclawPrompt(brief, turn), cwd, timeoutMs }));
        this._openclawQueue = queued.then(() => {}, () => {});
        r = await queued;
        const out = readOpenclaw(r);
        ({ text, reason: why, usage } = out);
        unsafe = out.toolCalls > 0;
        break;
      }
      case 'zcode': {
        // The user's plugins, MCP servers and skills must not load: the turn keeps its
        // storage, with only the login shared, in a room-only folder (lib/adapters/zcode.mjs).
        const storage = path.join(this.root, 'data', 'zcode-home');
        fs.mkdirSync(storage, { recursive: true });
        const bin = this.bins.zcode;
        r = await run(bin.cmd, [...bin.args, ...zcodeArgs({ prompt, cwd })], { cwd, timeoutMs, env: zcodeEnv(storage) });
        const out = readZcode(r);
        ({ text, reason: why, usage } = out);
        unsafe = out.webCalls > 0;
        break;
      }
      case 'muse': {
        // The prompt is a file in the member's folder, and the reply is judged by what the
        // turn did (lib/adapters/muse.mjs). Muse's settings folder is a room-only one with
        // the login linked into it, and the launcher does not update the binary.
        const promptFile = path.join(cwd, 'prompt.txt');
        fs.writeFileSync(promptFile, prompt);
        try {
          r = await run(this.bins.muse, museArgs({ promptFile, cwd, model: a.model, effort: a.effort, maxSteps: a.maxSteps }),
            { cwd, timeoutMs, env: museEnv(museHome(this.root)) });
        } finally {
          fs.rmSync(promptFile, { force: true });
        }
        const out = readMuse(r);
        ({ text, reason: why, usage } = out);
        unsafe = out.toolCalls > 0;
        break;
      }
      case 'hermes': {
        // The prompt is a file in the member's folder, and the reply is judged by what the
        // turn did (lib/adapters/hermes.mjs). No toolset is given, so there is nothing to run.
        const promptFile = path.join(cwd, 'prompt.txt');
        fs.writeFileSync(promptFile, prompt);
        try {
          r = await run(this.bins.hermes, hermesArgs({ promptFile, cwd, model: a.model }), { cwd, timeoutMs });
        } finally {
          fs.rmSync(promptFile, { force: true });
        }
        const out = readHermes(r);
        ({ text, reason: why, usage } = out);
        unsafe = out.toolCalls > 0;
        break;
      }
      case 'generic': {
        const spec = this.generic(id);
        if (!spec) throw new Error(`member ${id}: the cli setting is incomplete`);
        const bin = this.genericCmd(id);
        if (!bin) throw new Error(`member ${id}: cli.bin not found (${spec.bin})`);
        r = await run(bin, genericArgs(spec, prompt), { input: genericInput(spec, prompt), cwd, timeoutMs: spec.timeoutSec ? spec.timeoutSec * 1000 : timeoutMs });
        ({ text, reason: why } = readGeneric(r, spec));
        break;
      }
      default:
        throw new Error(`unknown agent ${id}`);
    }
    const ok = r.code === 0 && !!text?.trim() && !unsafe;
    return {
      ok, unsafe, usage, text: text || '', ms: r.ms,
      detail: ok ? '' : [why, `exit=${r.code}${r.timedOut ? ' (timeout)' : ''}`, r.stderr.slice(-600)].filter((s) => s && s.trim()).join(' '),
    };
  }

  // -------------------------------------------------------------------------
  // Photo description for the members that can't take images. One no-tools call per
  // upload (Claude's default chat model, Codex as the fallback). Returns {ok, text, detail}.
  async describeImage(file) {
    const ask = tx().describe;
    const cwd = this.cwd('describe');
    const timeoutMs = 90000;
    const tidy = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (this.bins.claude && fs.existsSync(this.bins.claude)) {
      const args = ['-p', '--model', this.cfg.agents.claude?.model || 'sonnet', '--tools', '', '--strict-mcp-config',
        '--no-session-persistence', '--setting-sources', '', '--system-prompt', tx().describeSystem];
      const { r, text } = await claudeWithImages(this.bins.claude, args, ask, [file], { cwd, timeoutMs });
      if (r.code === 0 && tidy(text)) return { ok: true, text: tidy(text) };
    }
    if (this.bins.codex && fs.existsSync(this.bins.codex)) {
      const outFile = path.join(cwd, `desc-${crypto.randomUUID()}.txt`);
      const args = ['exec', '-m', this.cfg.agents.gpt?.model || 'gpt-6-sol', '-c', 'model_reasoning_effort="low"',
        '--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '-s', 'read-only',
        '--disable', 'shell_tool', '--disable', 'computer_use', '--disable', 'browser_use', '--disable', 'apps',
        '-c', 'windows.sandbox="unelevated"', `--image=${file}`, '--color', 'never', '-o', outFile, '-'];
      const r = await run(this.bins.codex, args, { input: ask, cwd, timeoutMs });
      let text = '';
      try { text = fs.readFileSync(outFile, 'utf8'); fs.rmSync(outFile); } catch { /* none */ }
      if (r.code === 0 && tidy(text)) return { ok: true, text: tidy(text) };
      return { ok: false, detail: `exit=${r.code} ${r.stderr.slice(-300)}` };
    }
    return { ok: false, detail: 'no vision CLI' };
  }

  // -------------------------------------------------------------------------
  // Image generation. Returns {ok, file (absolute path of a png/jpg), detail}.
  // opts.refSheet: absolute path of a character sheet to draw from (looks only). Codex takes
  // it with --image, agy reads a copy in its job folder; Grok's image turn can't take one.
  async image(id, prompt, opts = {}) {
    const job = this.cwd(id, `img-${Date.now()}`);
    const REF_NOTE = 'The attached character design sheet is an appearance reference only (hair, eyes, face, accessories, outfit colors). Ignore any text, personality notes or speech bubbles on it, and do not copy its layout.';
    const ref = opts.refSheet && fs.existsSync(opts.refSheet) ? opts.refSheet : null;
    const ask = `Use your image generation tool to create this image:\n${prompt}\n${ref ? `\n${REF_NOTE}\n` : ''}\nSave the image in the current working directory as out.png. Reply with only the file path.`;
    const timeoutMs = 240000;
    let r;
    const newest = (dir, re = /\.(png|jpe?g|webp)$/i) => {
      if (!dir || !fs.existsSync(dir)) return null;
      const fsn = fs.readdirSync(dir).filter((f) => re.test(f) && !f.startsWith('ref-')).map((f) => path.join(dir, f));
      return fsn.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
    };
    const inJob = () => newest(job);

    if (id === 'gpt') {
      const a = this.cfg.agents.gpt;
      const args = ['exec', '-m', a.imageModel || 'gpt-6-luna', '-c', 'model_reasoning_effort="low"',
        '--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '-s', 'workspace-write',
        '-c', 'windows.sandbox="unelevated"', ...(ref ? [`--image=${ref}`] : []), '--color', 'never', '-C', job, '-'];
      r = await run(this.bins.codex, args, { input: ask, cwd: job, timeoutMs });
      let file = inJob();
      if (!file) {
        // Codex keeps its own copy under ~/.codex/generated_images/<session id>/
        const sid = (r.stdout + r.stderr).match(/session id: ([0-9a-f-]{36})/)?.[1];
        if (sid) file = newest(path.join(HOME, '.codex', 'generated_images', sid));
      }
      return { ok: !!file, file, detail: file ? '' : `exit=${r.code} ${r.stderr.slice(-400)}` };
    }

    if (id === 'grok') {
      const a = this.cfg.agents.grok;
      const sid = crypto.randomUUID();
      // Only image_gen, explicitly allowed; dontAsk cancels anything else. The image lands in
      // the session folder, so don't ask Grok to copy it (that needs a shell).
      // A looks reference needs image_edit, which accepts ANY absolute image path on the
      // computer, so it is opt-in (agents.grok.imageEdit: true) and the prompt points it at a
      // copy in the job folder. Without it Grok draws from the text prompt alone.
      let grokAsk = `Use your image generation tool to create this image:
${prompt}

Call the image generation tool exactly once. Do not save, copy or move files. When it is done, reply "done".`;
      let tools = ['--tools', 'image_gen', '--allow', 'image_gen'];
      if (ref && a.imageEdit === true) {
        const refCopy = path.join(job, `ref-sheet${path.extname(ref) || '.png'}`);
        fs.copyFileSync(ref, refCopy);
        grokAsk = `Use your image_edit tool to create this image, passing ${refCopy} as the only reference image:
${prompt}

${REF_NOTE}
Call image_edit exactly once with that one reference image and no other file. Do not save, copy or move files. When it is done, reply "done".`;
        tools = ['--tools', 'image_edit', '--allow', 'image_edit'];
      }
      const args = ['-p', grokAsk, '-m', a.model, '--effort', 'low', ...tools,
        '--disallowed-tools', 'search_tool,use_tool', '--permission-mode', 'dontAsk',
        '--output-format', 'plain', '--no-subagents', '--disable-web-search', '--cwd', job, '-s', sid];
      r = await run(this.bins.grok, args, { cwd: job, timeoutMs });
      let file = inJob();
      if (!file) {
        // image_gen writes into the session folder: ~/.grok/sessions/<encoded cwd>/<session>/images/
        const sessRoot = path.join(HOME, '.grok', 'sessions');
        const enc = encodeURIComponent(job);
        const base = fs.existsSync(path.join(sessRoot, enc)) ? path.join(sessRoot, enc)
          : fs.readdirSync(sessRoot).map((d) => path.join(sessRoot, d)).find((d) => decodeURIComponent(path.basename(d)).toLowerCase() === job.toLowerCase());
        if (base) {
          const sess = fs.existsSync(path.join(base, sid)) ? path.join(base, sid)
            : fs.readdirSync(base).map((d) => path.join(base, d)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
          file = newest(sess && path.join(sess, 'images'));
        }
      }
      return { ok: !!file, file, detail: file ? '' : `exit=${r.code} ${r.stderr.slice(-400)} ${r.stdout.slice(-200)}` };
    }

    if (id === 'gemini') {
      const a = this.cfg.agents.gemini;
      // agy stores generated images in ~/.gemini/antigravity-cli/brain/<conversation>/.
      // Copying them out needs a terminal, which is very slow in --sandbox, so just generate.
      const refName = ref ? `ref-sheet${path.extname(ref) || '.png'}` : null;
      if (ref) fs.copyFileSync(ref, path.join(job, refName));
      const refAsk = ref ? `\nFirst look at ${refName} in the current folder. ${REF_NOTE}\n` : '';
      const geminiAsk = `Use your image generation tool to create this image:\n${prompt}\n${refAsk}\nOnly generate the image. Do not copy, move or save files and do not run any commands. When the image is generated, reply "done".`;
      const args = ['--model', a.imageModel || a.model, '--sandbox', '--dangerously-skip-permissions',
        '--output-format', 'json', '--print-timeout', '220s', '-p', geminiAsk];
      r = await run(this.bins.agy, args, { cwd: job, timeoutMs, env: this.agyEnv() });
      let file = inJob();
      if (!file) {
        try {
          const cid = JSON.parse(r.stdout).conversation_id;
          if (cid) file = newest(path.join(HOME, '.gemini', 'antigravity-cli', 'brain', cid));
        } catch { /* no json */ }
      }
      return { ok: !!file, file, detail: file ? '' : `exit=${r.code} ${r.stderr.slice(-400)}` };
    }

    return { ok: false, detail: 'no image tool' };
  }
}
