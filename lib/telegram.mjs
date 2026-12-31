// Telegram side of the room: telegram-gateway.mjs lets the owner read and write the room from
// the Telegram app. The gateway talks to the room the way the browser does — the local
// listener's /api/send, /api/state and the /events stream — and to Telegram through the
// official Bot API, so the room itself is left as it is and nothing new listens on a port.
//
// config.json "telegram":
//   botToken   (required) the bot that receives what the owner writes and, unless the member
//                        has a bot of its own, posts what the room says
//   chatId     (required) the chat the gateway serves. A private chat is a positive number, a
//                        group a negative one. Anything from another chat is dropped.
//   bots                  optional: { memberId: token }, a bot of its own per member, so each
//                        one speaks under its own name and picture
// The tokens are secrets: they are read from config.json (never committed) and not logged.
// Room text goes to Telegram's servers, so use this only for rooms whose content may leave
// the PC.

export const API = 'https://api.telegram.org';
export const TELEGRAM_LIMIT = 4096;   // characters per message, formatting included
export const CHUNK = 3200;            // room text per message before it is split
export const PER_CHAT_GAP_MS = 1100;  // Telegram asks for about one message a second per chat
const PHOTO_MAX_BYTES = 2 * 1024 * 1024; // the room's limit for an upload
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('stopped')); }, { once: true });
});

// config.json "telegram" checked and filled in, or a string saying what is wrong with it.
export function telegramConfig(user = {}) {
  const t = user.telegram;
  if (!t || typeof t !== 'object') return 'config.json has no "telegram" section';
  const token = typeof t.botToken === 'string' ? t.botToken.trim() : '';
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) return '"telegram.botToken" is missing or not a bot token';
  const chatId = Number(t.chatId);
  if (!Number.isInteger(chatId) || chatId === 0) return '"telegram.chatId" is missing (a private chat is positive, a group negative)';
  const bots = {};
  for (const [id, bt] of Object.entries(t.bots && typeof t.bots === 'object' ? t.bots : {})) {
    if (typeof bt === 'string' && /^\d+:[A-Za-z0-9_-]{20,}$/.test(bt.trim())) bots[id] = bt.trim();
  }
  return { token, chatId, bots };
}

// One update from getUpdates, as the gateway uses it, or null when it carries nothing to act on.
//   kind: 'text' | 'photo' | 'other'
export function parseUpdate(u) {
  const m = u && u.message;
  if (!m || !m.chat) return null;
  const base = { updateId: u.update_id, chatId: m.chat.id, tgId: m.message_id, replyTo: m.reply_to_message?.message_id ?? null };
  const text = typeof m.text === 'string' ? m.text.trim() : (typeof m.caption === 'string' ? m.caption.trim() : '');
  const photo = Array.isArray(m.photo) && m.photo.length ? m.photo[m.photo.length - 1] : null;
  const doc = m.document && /^image\/(png|jpe?g|gif|webp)$/.test(String(m.document.mime_type)) ? m.document : null;
  const file = photo || doc;
  if (!file) return text ? { ...base, kind: 'text', text } : null;
  return { ...base, kind: 'photo', text, fileId: file.file_id, bytes: Number(file.file_size) || 0 };
}

export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// One room message as the texts Telegram gets: the member's name, then what it said, in
// chunks that fit. System messages go in italics without a name.
export function render(msg, name) {
  const text = String(msg.text || '');
  if (msg.from === 'system') return split(text).map((part) => ({ text: `<i>${escapeHtml(part)}</i>` }));
  const head = `<b>${escapeHtml(name)}</b>\n`;
  return split(text, CHUNK - head.length).map((part) => ({ text: head + escapeHtml(part) }));
}

// Cuts text into pieces of at most max characters, on line ends where it can. Put back
// together, the pieces are the text again.
export function split(text, max = CHUNK) {
  const out = [];
  let rest = String(text);
  while (rest.length > max) {
    const nl = rest.lastIndexOf('\n', max);
    const cut = nl >= max / 2 ? nl + 1 : max; // the line end stays with the piece before it
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out.length ? out : [''];
}

// The Bot API, with the waiting Telegram asks for (429 retry_after) and a few retries when the
// network hiccups. The token is only ever used in the request line, which is never logged.
export class Telegram {
  constructor(token, { api = API, fetch: f = fetch, log = () => {} } = {}) {
    this.token = token; this.api = api; this.fetch = f; this.log = log;
  }
  async call(method, params = {}, tries = 4) {
    for (let i = 0; ; i++) {
      let res;
      try {
        res = await this.fetch(`${this.api}/bot${this.token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(65000) });
      } catch (e) {
        if (i + 1 >= tries) throw new Error(`${method}: network (${e.name})`);
        await sleep(1000 * (i + 1));
        continue;
      }
      const j = await res.json().catch(() => ({}));
      if (j.ok) return j.result;
      if (j.error_code === 429) { await sleep(Math.min(Number(j.parameters?.retry_after) || 1, 60) * 1000); continue; }
      if (res.status >= 500 && i + 1 < tries) { await sleep(1000 * (i + 1)); continue; }
      throw new Error(`${method}: ${j.error_code || res.status} ${String(j.description || '').slice(0, 120)}`);
    }
  }
  async file(filePath) {
    const res = await this.fetch(`${this.api}/file/bot${this.token}/${filePath}`, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`file: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

// Sends one at a time, about a second apart, so a chatty room does not run into Telegram's
// limit of twenty messages a minute per chat. A message that keeps failing is dropped, not
// retried forever: the room goes on, and the gap is visible in the chat.
export class Outbox {
  constructor(send, { gapMs = PER_CHAT_GAP_MS, log = () => {} } = {}) {
    this.send = send; this.gapMs = gapMs; this.log = log;
    this.queue = []; this.busy = false; this.lastAt = 0;
  }
  push(job) {
    this.queue.push(job);
    this.drain();
    return this.queue.length;
  }
  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const wait = this.lastAt + this.gapMs - Date.now();
        if (wait > 0) await sleep(wait);
        const job = this.queue.shift();
        try { this.lastAt = Date.now(); await this.send(job); } catch (e) { this.log(`not sent (${e.message})`); }
      }
    } finally {
      this.busy = false;
    }
  }
}

// The room, as the browser reaches it: the local listener only.
export class Room {
  constructor(base) { this.base = base; }
  async state() { return (await fetch(`${this.base}/api/state`, { signal: AbortSignal.timeout(10000) })).json(); }
  async send(body) {
    const r = await fetch(`${this.base}/api/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error ? String(j.error) : `HTTP ${r.status}`);
    return j;
  }
  async running(on) {
    const r = await fetch(`${this.base}/api/room`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ running: on }), signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  }
  async image(rel) {
    const r = await fetch(`${this.base}/ws/${rel.split('/').map(encodeURIComponent).join('/')}`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const type = r.headers.get('content-type') || 'image/webp';
    return new File([await r.arrayBuffer()], `image.${(type.split('/')[1] || 'webp').replace('jpeg', 'jpg')}`, { type });
  }
}

// The room's event stream (server-sent events), reconnected when it drops. Yields
// { event: 'open' } each time it is (re)connected — the stream has no replay, so that is the
// moment to fetch what was missed — then { event, data } with data parsed.
export async function* events(base, signal) {
  while (!signal.aborted) {
    try {
      const res = await fetch(`${base}/events`, { signal, headers: { Accept: 'text/event-stream' } });
      if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
      yield { event: 'open' };
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = 'message', data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          try { yield { event, data: JSON.parse(data) }; } catch { /* a torn frame; the next one is whole */ }
        }
      }
    } catch (e) {
      if (signal.aborted) return;
    }
    try { await sleep(2000, signal); } catch { return; }
  }
}

// The owner's commands. Anything else that starts with "/" is the room's business (the room
// has "/boost" of its own) and goes through.
const status = (s) => {
  const r = s.room || {};
  return `방: ${r.running ? (r.sleeping ? '잠듦' : '켜짐') : '꺼짐'}\n` + (s.members || []).map((m) => `${m.enabled ? '●' : '○'} ${m.name}${m.available === false ? ' (오프라인)' : ''}`).join('\n');
};

// Runs the gateway until stop(). config is what telegramConfig() returned, room the base URL
// of the local listener. Returns { stop, sent }.
export async function runGateway({ config, room, api = API, fetch: f = fetch, log = () => {}, names: initialNames = {} }) {
  const main = new Telegram(config.token, { api, fetch: f, log });
  const bots = new Map(Object.entries(config.bots).map(([id, t]) => [id, new Telegram(t, { api, fetch: f, log })]));
  const home = new Room(room);
  const control = new AbortController();
  const names = { ...initialNames };
  const sent = [];        // Telegram messages as they went out (tests read this)
  const tgToRoom = new Map(); // Telegram message id -> room message id it carried
  let lastId = 0;         // the newest room message already forwarded

  const textOut = (tg, chatId, text, replyTo) => tg.call('sendMessage', {
    chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
  });
  const outbox = new Outbox(async (job) => {
    const tg = bots.get(job.from) || main;
    let res;
    if (job.photo) {
      const form = new FormData();
      form.append('chat_id', String(config.chatId));
      form.append('photo', job.photo);
      if (job.text) { form.append('caption', job.text.slice(0, TELEGRAM_LIMIT)); form.append('parse_mode', 'HTML'); }
      if (job.replyTo) form.append('reply_parameters', JSON.stringify({ message_id: job.replyTo, allow_sending_without_reply: true }));
      const r = await f(`${tg.api}/bot${tg.token}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
      res = await r.json().catch(() => ({}));
      if (!res.ok) throw new Error(`sendPhoto: ${res.error_code || r.status}`);
    } else {
      res = await textOut(tg, config.chatId, job.text, job.replyTo);
    }
    sent.push({ from: job.from, text: job.text, photo: !!job.photo });
    if (job.roomId != null) tgToRoom.set(res.message_id, job.roomId);
  }, { log });

  // Room -> Telegram. A message is forwarded once: the stream and the catch-up below can both
  // bring it, and anything at or below lastId has gone out already.
  const forward = async (msg) => {
    if (!msg || msg.id <= lastId) return;
    lastId = msg.id;
    if (msg.from === 'user') return; // the owner wrote it in Telegram already
    const parts = render(msg, names[msg.from] || (msg.from === 'system' ? '' : msg.from));
    let first = true;
    for (const part of parts) {
      outbox.push({ from: msg.from, text: part.text, roomId: first ? msg.id : undefined });
      first = false;
    }
    if (msg.attach && msg.attach.path) {
      if (msg.attach.sticker) { outbox.push({ from: msg.from, text: '<i>[스티커]</i>', roomId: msg.id }); return; }
      try { outbox.push({ from: msg.from, photo: await home.image(msg.attach.path), roomId: msg.id }); } catch (e) { log(`image not sent (${e.message})`); }
    }
  };
  // The stream has no replay: on every (re)connection read the room and send what came in
  // while it was down. The first time, that is nothing: the chat starts from now, not from
  // the history.
  let opened = false;
  const catchUp = async () => {
    const s = await home.state();
    for (const m of s.members || []) names[m.id] = m.name;
    const msgs = (s.messages || []).filter((m) => m.id > lastId);
    if (!opened) { opened = true; lastId = Math.max(0, ...msgs.map((m) => m.id)); return; }
    for (const m of msgs) await forward(m);
  };

  // Room -> Telegram
  const stream = (async () => {
    for (;;) {
      try {
        for await (const ev of events(room, control.signal)) {
          if (ev.event === 'open') { try { await catchUp(); } catch (e) { log(`room unreachable (${e.message})`); } continue; }
          if (ev.event === 'members') for (const m of ev.data || []) names[m.id] = m.name;
          if (ev.event === 'msg' && ev.data) await forward(ev.data);
        }
      } catch { /* the stream ended */ }
      if (control.signal.aborted) return;
      await sleep(2000).catch(() => {});
    }
  })();

  // Telegram -> room
  let offset = 0;
  const poll = (async () => {
    for (;;) {
      if (control.signal.aborted) return;
      let updates;
      try { updates = await main.call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }); } catch (e) {
        // 401/404: the token is not a bot's. 409: something else is already polling this bot.
        if (/ (401|404|409) /.test(e.message)) { log(`stopping: ${e.message}`); control.abort(); return; }
        log(`telegram (${e.message})`);
        await sleep(5000).catch(() => {});
        continue;
      }
      for (const u of Array.isArray(updates) ? updates : []) {
        offset = Math.max(offset, u.update_id + 1);
        const m = parseUpdate(u);
        if (!m) continue;
        if (m.chatId !== config.chatId) { log(`dropped a message from chat ${m.chatId}`); continue; }
        try {
          if (m.kind === 'text') {
            if (m.text === '/status') { outbox.push({ from: 'system', text: `<i>${escapeHtml(status(await home.state()))}</i>` }); continue; }
            if (m.text === '/on' || m.text === '/off') { await home.running(m.text === '/on'); outbox.push({ from: 'system', text: `<i>${m.text === '/on' ? '방을 켰습니다' : '방을 껐습니다'}</i>` }); continue; }
            await home.send({ text: m.text.slice(0, 4000), replyTo: tgToRoom.get(m.replyTo) });
          } else {
            if (m.bytes > PHOTO_MAX_BYTES) { outbox.push({ from: 'system', text: '<i>사진이 2MB보다 커서 보내지 못했습니다</i>' }); continue; }
            const file = await main.call('getFile', { file_id: m.fileId });
            const buf = await main.file(file.file_path);
            await home.send({ text: m.text.slice(0, 4000), image: { data: `data:image/jpeg;base64,${buf.toString('base64')}` } });
          }
        } catch (e) { log(`not delivered (${e.message})`); outbox.push({ from: 'system', text: `<i>보내지 못했습니다: ${escapeHtml(e.message)}</i>` }); }
      }
    }
  })();

  log(`gateway on: room ${room}, chat ${config.chatId}`);
  // done settles when neither side runs any more (stop(), or a token Telegram refuses).
  const done = Promise.all([stream, poll]).then(() => {});
  return {
    sent,
    done,
    stop: async () => { control.abort(); await done; },
  };
}
