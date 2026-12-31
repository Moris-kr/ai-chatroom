// Static facts about the room members. Personality and speech style are deliberately
// absent: they are supposed to emerge from the conversation itself (see prompt.mjs).
//
// The four members in BUILTIN ship with the room. config.json "members" can override them
// and add more (initMembers); AI_IDS lists everyone who takes part, in roster order.

import { pick } from './i18n.mjs';

// aliases: every spelling that calls the member, in any room language (lower case).
// look: the default avatar, per language (config.json members.<id>.look overrides it).
// batchim: whether the name is read with a final consonant in Korean ("Grok이" / "Claude가").
const BUILTIN = {
  claude: {
    name: 'Claude',
    maker: 'Anthropic',
    color: '#d97a3a',
    aliases: ['claude', '클로드', 'クロード'],
    look: {
      ko: '긴 회갈색 머리(안쪽은 주황빛), 보라색 눈, 검은 리본, 크림색 블라우스에 짙은 조끼',
      en: 'long grey-brown hair with an orange underlayer, purple eyes, a black ribbon, a cream blouse under a dark vest',
      ja: '長い灰茶色の髪(内側はオレンジ)、紫の瞳、黒のリボン、クリーム色のブラウスに濃い色のベスト',
    },
    imageGen: false,
    batchim: false,
  },
  gpt: {
    name: 'ChatGPT',
    maker: 'OpenAI',
    color: '#2f7cf6',
    aliases: ['chatgpt', 'gpt', '지피티', '챗지피티', '쳇지피티', 'チャットgpt', 'チャッピー', 'ジーピーティー'],
    look: {
      ko: '은발 단발, 파란 눈, 삼각형 머리핀, 흰 테크 후드 재킷',
      en: 'short silver bob, blue eyes, a triangle hairpin, a white tech hooded jacket',
      ja: '銀髪のボブ、青い瞳、三角のヘアピン、白いテック系フードジャケット',
    },
    imageGen: true,
    batchim: false,
  },
  grok: {
    name: 'Grok',
    maker: 'xAI',
    color: '#b8912a',
    aliases: ['grok', '그록', 'グロック', 'グロク'],
    look: {
      ko: '긴 금발, 회색 눈, 검은 X 머리핀, 검은 오버사이즈 재킷과 초커',
      en: 'long blonde hair, grey eyes, a black X hairpin, an oversized black jacket and a choker',
      ja: '長い金髪、灰色の瞳、黒いXのヘアピン、黒のオーバーサイズジャケットとチョーカー',
    },
    imageGen: true,
    batchim: true,
  },
  gemini: {
    name: 'Gemini',
    maker: 'Google',
    color: '#5b6cf0',
    aliases: ['gemini', '제미나이', '제미니', 'ジェミニ', 'ジェミナイ'],
    look: {
      ko: '끝이 분홍·보라로 물든 금발 트윈테일, 파란 눈, 청록 리본, 멜빵',
      en: 'blonde twin tails with pink-purple tips, blue eyes, a teal ribbon, suspenders',
      ja: '毛先がピンクと紫に染まった金髪ツインテール、青い瞳、青緑のリボン、サスペンダー',
    },
    imageGen: true,
    batchim: false,
  },
};
export const BUILTIN_IDS = Object.keys(BUILTIN);

// Everyone in the room: the built-in members first, then the ones from config.json.
// initMembers() sets both when the server starts.
export let AI_IDS = [...BUILTIN_IDS];
export let MEMBERS = BUILTIN;

// How a member that is not built in gets called (lib/agents.mjs chat()).
export const ADAPTERS = ['openclaw', 'zcode', 'muse', 'hermes', 'generic'];
const RESERVED = new Set(['user', 'system', 'dev']);
const ID_RE = /^[a-z][a-z0-9_]{1,31}$/;

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// "…" (the same in every language) or {ko, en, ja}.
function normLook(v) {
  if (v && typeof v === 'object') return { ko: str(v.ko), en: str(v.en), ja: str(v.ja) };
  const s = str(v);
  return s ? { ko: s, en: s, ja: s } : null;
}

// Merges config.json "members" into MEMBERS and rebuilds AI_IDS. A built-in member keeps its
// facts except for the keys it is given (adapter is ignored). A new member needs adapter and
// name; anything invalid is skipped and reported so the room still starts.
// New members start switched off (enabled: false): turn one on once its tool blocking has
// been checked (tools/verify-tools-off.mjs).
// Returns { added: [id], skipped: [{id, reason}] }.
export function initMembers(user = {}) {
  const out = {};
  for (const id of BUILTIN_IDS) out[id] = { ...BUILTIN[id], enabled: true, autoTalk: true };
  const added = [];
  const skipped = [];
  const entries = Object.entries(user && typeof user === 'object' ? user : {});
  for (const [id, def] of entries) {
    const bad = (reason) => skipped.push({ id, reason });
    if (!ID_RE.test(id)) { bad('id must match /^[a-z][a-z0-9_]{1,31}$/'); continue; }
    if (RESERVED.has(id)) { bad('"user", "system" and "dev" are reserved'); continue; }
    const m = def && typeof def === 'object' && !Array.isArray(def) ? def : {};
    const builtin = id in BUILTIN;
    const base = out[id];
    if (!builtin && !ADAPTERS.includes(m.adapter)) { bad(`adapter must be one of ${ADAPTERS.join(', ')}`); continue; }
    const name = str(m.name) || base?.name || '';
    if (!name) { bad('name is required'); continue; }
    const aliases = [...new Set([...(Array.isArray(m.aliases) ? m.aliases : base?.aliases || []), id, name]
      .filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim().toLowerCase()))];
    out[id] = {
      ...base,
      // A new member keeps the settings of its adapter: the model name is in agents.<id>,
      // the generic command line is here.
      ...(!builtin ? { adapter: m.adapter, ...(m.cli && typeof m.cli === 'object' ? { cli: m.cli } : {}) } : {}),
      name,
      maker: 'maker' in m ? str(m.maker) : base?.maker || '',
      color: str(m.color) || base?.color || '#6b7280',
      aliases,
      look: 'look' in m ? normLook(m.look) : base?.look || null,
      imageGen: m.imageGen === true || base?.imageGen === true,
      batchim: m.batchim === true || base?.batchim === true,
      enabled: builtin ? m.enabled !== false : m.enabled === true,
      // false = "answer when called": the server then wakes this member only for a call
      // (a mention, a reply, the owner), never to chat on its own.
      autoTalk: m.autoTalk !== false,
    };
    if (!builtin) added.push(id);
  }
  MEMBERS = out;
  AI_IDS = [...BUILTIN_IDS, ...Object.keys(out).filter((id) => !(id in BUILTIN))];
  return { added, skipped };
}

export function defaultLook(id) {
  return MEMBERS[id]?.look ? pick(MEMBERS[id].look) : '';
}

// The development session (the Claude Code session that builds this room). It is not
// scheduled like the AIs: it joins through the dev bridge (lib/dev.mjs) only while the
// user has connected it, and its messages are authored by the server from the bridge token.
const DEV_NAMES = { ko: '개발자', en: 'Dev', ja: '開発者' };
export const DEV = {
  id: 'dev',
  get name() { return pick(DEV_NAMES); },
  color: '#0f766e',
  aliases: ['개발자', '개발 세션', '개발세션', '빌더', 'dev', 'developer', '開発者', 'デベロッパー'],
};

const SYSTEM_NAMES = { ko: '시스템', en: 'System', ja: 'システム' };

// Latin aliases must stand alone ("dev" is not "device"); Korean and Japanese have no
// word spaces to rely on, so those match anywhere.
function hasAlias(t, a) {
  if (!/^[a-z0-9 ]+$/.test(a)) return t.includes(a);
  return new RegExp(`(^|[^a-z0-9])${a}($|[^a-z0-9])`).test(t);
}

// Does `text` call the dev session (@Dev, 개발자, 開発者 ...)?
export function mentionsDev(text) {
  const t = (text || '').toLowerCase();
  return DEV.aliases.some((a) => hasAlias(t, a));
}

export function displayName(id, userName) {
  if (id === 'user') return userName;
  if (id === 'system') return pick(SYSTEM_NAMES);
  if (id === DEV.id) return DEV.name;
  return MEMBERS[id]?.name ?? id;
}

// Korean particles: "Grok이" but "Claude가". AI names are read aloud in Korean, so whether
// the reading has a final consonant is a member fact (batchim); other words are checked by
// their last character. Korean rooms only.
function endsWithBatchim(word) {
  const c = word.charCodeAt(word.length - 1);
  return c >= 0xac00 && c <= 0xd7a3 && (c - 0xac00) % 28 !== 0;
}
// withJosa('grok', '방장', '이/가') -> 'Grok이'. `id` may also be a plain word.
export function withJosa(id, userName, pair) {
  const [withFinal, without] = pair.split('/');
  const word = MEMBERS[id] || id === 'user' || id === 'system' || id === DEV.id ? displayName(id, userName) : id;
  const fin = typeof MEMBERS[id]?.batchim === 'boolean' ? MEMBERS[id].batchim : endsWithBatchim(word);
  return word + (fin ? withFinal : without);
}

// Does `text` address member `id`? Matches @Name and bare names/aliases.
export function mentions(text, id) {
  const t = (text || '').toLowerCase();
  const m = MEMBERS[id];
  if (!m) return false;
  return m.aliases.some((a) => t.includes('@' + a) || hasAlias(t, a));
}

// Stricter: only an explicit @Name counts as calling someone.
export function atMentions(text, id) {
  const t = (text || '').toLowerCase();
  return !!MEMBERS[id]?.aliases.some((a) => t.includes('@' + a));
}
