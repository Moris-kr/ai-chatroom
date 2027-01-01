#!/usr/bin/env node
// SNS Gateway entry point: posts room messages to configured SNS platforms.
// Runs alongside the room server (node server.mjs).
// Config: config.json "sns" section.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { snsConfig, runSNSGateway } from './lib/sns.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.CHATROOM_CONFIG ? path.resolve(process.env.CHATROOM_CONFIG) : path.join(ROOT, 'config.json');

let user = {};
try { user = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { /* no config */ }

const s = snsConfig(user);
if (!s.enabled) {
  console.error('sns-gateway: config.json "sns.enabled"이 true가 아니거나 플랫폼이 없습니다.');
  console.error('예: "sns": { "enabled": true, "platforms": { "webhook": { "enabled": true, "url": "https://..." } } }');
  process.exit(2);
}

const room = process.env.CHATROOM_URL || `http://127.0.0.1:${Number(user.port) || 8321}`;
const log = (line) => console.log(`[sns] ${line}`);

log(`SNS 게이트웨이 시작: 룸 ${room}, 플랫폼 ${Object.keys(s.platforms).join(', ')}`);

const gw = await runSNSGateway({ config: s, room, log });

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await gw.stop(); process.exit(0); });

await new Promise(() => {}); // run forever