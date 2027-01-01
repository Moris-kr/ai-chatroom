#!/usr/bin/env node
// One chat app on an Android phone, driven over ADB: an experiment.
//
// A phone app has no command line to call, so a turn is done the way a person would: open the
// app, put the prompt in, send it, wait for the answer and read it off the screen. The phone
// must be unlocked with the screen on, and plugged into the computer running the room.
//
//   node tools/phone-bridge.mjs inspect [--serial ID]         what is on the screen now
//   node tools/phone-bridge.mjs type --text "..." [--via input|adbkey|share] [--app pickle|muse]
//                                                             try a way to put text in
//   node tools/phone-bridge.mjs turn --app pickle|muse         one room turn: the prompt on stdin,
//                                                             the answer on stdout
// Exit codes: 0 answer printed; 2 wrong use; 3 the phone is locked or asleep; 4 the app left the
// foreground (it did something on the phone); 5 no answer in time; 6 text could not be entered.
//
// Nothing is tapped outside the app, and the turn stops the moment another app comes to the
// front: a phone agent that acts on what it reads must not be steered by a chat room.

import { spawnSync } from 'node:child_process';

export const APPS = {
  pickle: { pkg: 'com.pickle.client', activity: 'com.pickle.client/.app.MainActivity' },
  muse: { pkg: 'com.facebook.aura', activity: 'com.facebook.aura/.main.AuraMainActivity' },
};

const argv = process.argv.slice(2);
const value = (name, d) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const has = (name) => argv.includes(name);
const serial = value('--serial');
const app = APPS[value('--app')];
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'inspect';

const adb = (args, input) => {
  const r = spawnSync('adb', [...(serial ? ['-s', serial] : []), ...args], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 90000 });
  return { out: (r.stdout || '').replace(/\r/g, ''), err: (r.stderr || '').replace(/\r/g, ''), code: r.status };
};
// The device shell reads one string: quote for it.
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const shell = (s) => adb(['shell', s]);

export function screen() {
  const w = shell('dumpsys window').out;
  const focus = (w.match(/mCurrentFocus=Window\{[^}]* u0 ([^}]+)\}/) || [])[1] || '';
  const power = shell('dumpsys power').out;
  const wakefulness = (power.match(/mWakefulness=(\w+)/) || [])[1] || '';
  return {
    awake: wakefulness === 'Awake',
    locked: /mDreamingLockscreen=true/.test(w) || /isStatusBarKeyguard=true/.test(w),
    focus,
    pkg: focus.includes('/') ? focus.split('/')[0] : '',
  };
}

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attr = (s, k) => { const m = s.match(new RegExp(` ${k}="([^"]*)"`)); return m ? decode(m[1]) : ''; };

// The nodes of the screen that say or do something, top to bottom.
export function dump() {
  shell('uiautomator dump /sdcard/window_dump.xml');
  const xml = adb(['exec-out', 'cat', '/sdcard/window_dump.xml']).out;
  const nodes = [];
  const re = /<node ([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const s = m[1];
    const b = (attr(s, 'bounds').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/) || []).map(Number);
    nodes.push({
      text: attr(s, 'text'), desc: attr(s, 'content-desc'), id: attr(s, 'resource-id').split('/').pop(),
      cls: attr(s, 'class').split('.').pop(), clickable: attr(s, 'clickable') === 'true', focused: attr(s, 'focused') === 'true',
      editable: attr(s, 'class') === 'android.widget.EditText', x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2),
    });
  }
  return nodes;
}

const inspect = () => {
  const s = screen();
  console.log(`기기 ${serial || '(기본)'}: ${s.awake ? '화면 켜짐' : '화면 꺼짐'} · ${s.locked ? '잠금' : '잠금 해제'} · 포커스 ${s.focus || '(없음)'}`);
  if (!s.awake || s.locked) return 3;
  const nodes = dump();
  let n = 0;
  for (const [i, o] of nodes.entries()) {
    if (!o.text && !o.desc && !o.clickable && !o.editable) continue;
    const what = [o.text ? `text="${o.text.slice(0, 120)}"` : '', o.desc ? `desc="${o.desc.slice(0, 80)}"` : '', o.id ? `id=${o.id}` : '', o.editable ? '입력창' : '', o.clickable ? '누름가능' : '', o.focused ? '포커스' : ''].filter(Boolean).join(' ');
    console.log(`[${String(n++).padStart(2)}] ${o.cls.padEnd(10)} (${o.x},${o.y}) ${what}`);
  }
  console.log(`(화면 요소 ${nodes.length}개 중 보이는 것 ${n}개)`);
  return 0;
};

const type = () => {
  const text = value('--text');
  const via = value('--via', 'input');
  if (text == null) { console.error('--text is required'); return 2; }
  const s = screen();
  if (!s.awake || s.locked) { console.error('the phone is locked or asleep'); return 3; }
  if (via === 'input') {
    const r = shell(`input text ${q(text.replace(/ /g, '%s'))}`);
    console.log(`input text → exit ${r.code} ${r.err.trim()}`);
  } else if (via === 'adbkey') {
    const r = shell(`am broadcast -a ADB_INPUT_B64 --es msg ${Buffer.from(text, 'utf8').toString('base64')}`);
    console.log(`ADB Keyboard → exit ${r.code} ${r.err.trim()}`);
  } else if (via === 'share') {
    if (!app) { console.error('--app is required for --via share'); return 2; }
    const r = shell(`am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT ${q(text)} -p ${app.pkg}`);
    console.log(`share to ${app.pkg} → exit ${r.code} ${r.out.trim().slice(0, 200)} ${r.err.trim()}`);
  } else { console.error(`unknown --via ${via}`); return 2; }
  return 0;
};

if (has('--help') || argv.length === 0) {
  console.log('usage: phone-bridge.mjs inspect | type --text "..." [--via input|adbkey|share] [--app pickle|muse] | turn --app pickle|muse   [--serial ID]');
  process.exit(cmd === 'inspect' ? inspect() : 2);
}
process.exit(cmd === 'inspect' ? inspect() : cmd === 'type' ? type() : (console.error(`unknown command ${cmd}`), 2));
