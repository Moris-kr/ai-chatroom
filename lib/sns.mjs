// SNS cross-posting gateway: posts room messages to multiple platforms.
// Currently supports: Telegram (via Bot API), extensible for others.
// Runs alongside the room server, reads from /events stream and forwards.

export const SNS_PLATFORMS = ['telegram', 'webhook', 'custom'];

export function snsConfig(user = {}) {
  const s = user.sns;
  if (!s || typeof s !== 'object' || !s.enabled) return { enabled: false, platforms: {} };
  const platforms = {};
  for (const [name, cfg] of Object.entries(s.platforms || {})) {
    if (cfg && typeof cfg === 'object' && cfg.enabled) {
      platforms[name] = { ...cfg, name };
    }
  }
  return { enabled: Object.keys(platforms).length > 0, platforms };
}

// Telegram uses the existing lib/telegram.mjs gateway.
// Webhook: POST JSON to a URL with auth header.
// Custom: user provides a handler function (for future plugins).

export class SNSGateway {
  constructor({ config, room, fetch: f = fetch, log = () => {} }) {
    this.config = config;
    this.room = room;
    this.fetch = f;
    this.log = log;
    this.handlers = new Map();
    this.lastId = 0;
    this.control = new AbortController();
    this._registerBuiltins();
  }

  _registerBuiltins() {
    // Telegram handler - delegates to lib/telegram.mjs runGateway
    this.handlers.set('telegram', {
      async init(cfg) {
        const { runGateway } = await import('./telegram.mjs');
        this.tgGateway = await runGateway({
          config: cfg,
          room: this.room,
          fetch: this.fetch,
          log: this.log,
        });
      },
      async send(msg) {
        // The telegram gateway handles its own outbound via its outbox
        // We just ensure the room message is forwarded to Telegram chat
        // This is handled by the telegram gateway's own stream listener
      },
      async stop() {
        if (this.tgGateway) await this.tgGateway.stop();
      },
    });

    // Webhook handler - generic HTTP POST
    this.handlers.set('webhook', {
      async init(cfg) {
        this.url = cfg.url;
        this.headers = cfg.headers || { 'content-type': 'application/json' };
        this.secret = cfg.secret; // for HMAC signing
      },
      async send(msg) {
        const payload = {
          id: msg.id,
          from: msg.from,
          text: msg.text,
          ts: msg.ts,
          room: msg.roomName || 'AI 단톡방',
        };
        if (msg.attach) payload.attach = { path: msg.attach.path, kind: msg.attach.shot ? 'world' : 'image' };
        const body = JSON.stringify(payload);
        let hdrs = { ...this.headers };
        if (this.secret) {
          const crypto = await import('node:crypto');
          const sig = crypto.createHmac('sha256', this.secret).update(body).digest('hex');
          hdrs['x-sns-signature'] = sig;
        }
        const res = await this.fetch(this.url, { method: 'POST', headers: hdrs, body, signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`webhook: HTTP ${res.status}`);
      },
      async stop() {},
    });

    // Custom handler - for user-defined platforms
    this.handlers.set('custom', {
      async init(cfg) {
        if (cfg.handler && typeof cfg.handler === 'function') {
          this.handler = cfg.handler;
        } else if (cfg.module) {
          const mod = await import(cfg.module);
          this.handler = mod.default || mod.handler;
        }
      },
      async send(msg) {
        if (this.handler) await this.handler(msg);
      },
      async stop() {},
    });
  }

  async start() {
    for (const [name, cfg] of Object.entries(this.config.platforms)) {
      const handler = this.handlers.get(name);
      if (!handler) {
        this.log(`SNS: unknown platform "${name}", skipping`);
        continue;
      }
      try {
        await handler.init(cfg);
        this.log(`SNS: ${name} initialized`);
      } catch (e) {
        this.log(`SNS: ${name} init failed (${e.message})`);
      }
    }

    // Room event stream -> SNS
    const { events } = await import('./telegram.mjs');
    for await (const ev of events(this.room, this.control.signal)) {
      if (ev.event === 'open') continue;
      if (ev.event === 'msg' && ev.data) await this._forward(ev.data);
    }
  }

  async _forward(msg) {
    if (!msg || msg.id <= this.lastId) return;
    if (msg.from === 'system' && !msg.text?.includes('🧱')) return; // skip most system msgs
    this.lastId = msg.id;

    for (const [name, handler] of this.handlers) {
      const cfg = this.config.platforms[name];
      if (!cfg?.enabled) continue;
      try {
        await handler.send(msg);
      } catch (e) {
        this.log(`SNS: ${name} send failed (${e.message})`);
      }
    }
  }

  async stop() {
    this.control.abort();
    for (const handler of this.handlers.values()) {
      if (handler.stop) await handler.stop();
    }
  }
}

export async function runSNSGateway({ config, room, fetch = fetch, log = () => {} }) {
  const gw = new SNSGateway({ config, room, fetch, log });
  await gw.start();
  return { stop: () => gw.stop() };
}