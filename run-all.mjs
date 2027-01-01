#!/usr/bin/env node
// Unified launcher: starts the room server + Telegram gateway + SNS gateway together.
// Usage:
//   node run-all.mjs           # starts all (needs config.json with telegram/sns)
//   node run-all.mjs --server  # server only
//   node run-all.mjs --telegram # telegram gateway only
//   node run-all.mjs --sns     # sns gateway only

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.CHATROOM_CONFIG ? path.resolve(process.env.CHATROOM_CONFIG) : path.join(ROOT, 'config.json');

let user = {};
try { user = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { /* no config */ }

const args = process.argv.slice(2);
const runServer = !args.length || args.includes('--server');
const runTelegram = !args.length || args.includes('--telegram');
const runSNS = !args.length || args.includes('--sns');

const port = Number(user.port) || 8321;
const roomUrl = process.env.CHATROOM_URL || `http://127.0.0.1:${port}`;

const children = [];

function start(name, script, env = {}) {
  const child = spawn('node', [script], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CHATROOM_URL: roomUrl, ...env },
  });
  child.stdout.on('data', d => console.log(`[${name}] ${d.toString().trim()}`));
  child.stderr.on('data', d => console.error(`[${name}] ${d.toString().trim()}`));
  child.on('exit', code => console.log(`[${name}] exited with ${code}`));
  children.push({ name, child });
  return child;
}

async function main() {
  console.log('=== AI 단톡방 통합 런처 ===');
  console.log(`설정: ${CONFIG}`);
  console.log(`룸 URL: ${roomUrl}`);
  console.log(`실행: ${[runServer && '서버', runTelegram && '텔레그램', runSNS && 'SNS'].filter(Boolean).join(', ')}`);

  // Wait for server to be ready if we're running gateways
  let serverReady = false;
  if (runServer) {
    start('서버', 'server.mjs');
    // Wait for server to respond
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`${roomUrl}/api/state`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) { serverReady = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 1000));
    }
    if (!serverReady) console.log('[런처] 서버 준비 대기 중... (게이트웨이는 나중에 연결 재시도)');
  }

  if (runTelegram) {
    const { telegramConfig } = await import('./lib/telegram.mjs');
    const t = telegramConfig(user);
    if (typeof t === 'string') {
      console.log('[런처] 텔레그램 설정 없음 (config.json "telegram" 섹션 확인) — 건너뜀');
    } else {
      start('텔레그램', 'telegram-gateway.mjs');
    }
  }

  if (runSNS) {
    const { snsConfig } = await import('./lib/sns.mjs');
    const s = snsConfig(user);
    if (!s.enabled) {
      console.log('[런처] SNS 설정 없음 또는 비활성 (config.json "sns.enabled: true" 확인) — 건너뜀');
    } else {
      start('SNS', 'sns-gateway.mjs');
    }
  }

  // Handle shutdown
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      console.log('\n[런처] 종료 신호 수신, 자식 프로세스 정리 중...');
      for (const { name, child } of children) {
        child.kill('SIGTERM');
      }
      // Wait a bit for graceful shutdown
      await new Promise(r => setTimeout(r, 2000));
      for (const { child } of children) {
        if (!child.killed) child.kill('SIGKILL');
      }
      process.exit(0);
    });
  }

  // Keep alive until all children exit
  await Promise.all(children.map(({ child }) => new Promise(r => child.on('exit', r))));
  console.log('[런처] 모든 프로세스 종료');
}

main().catch(e => { console.error('[런처] 치명적 오류:', e); process.exit(1); });