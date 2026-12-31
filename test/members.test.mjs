// Member table: built-ins, config.json "members" merging, and the helpers that read it.
// Run with: node --test test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../lib/i18n.mjs';
import { AI_IDS, MEMBERS, BUILTIN_IDS, ADAPTERS, initMembers, defaultLook, displayName, mentions, atMentions, withJosa } from '../lib/members.mjs';

// Every test starts from the plain four-member room.
function reset(members) {
  const r = initMembers(members);
  return r;
}

test('without config.json members the room is the original four, in the original order', () => {
  setLang('ko');
  const r = reset();
  assert.deepEqual([...BUILTIN_IDS], ['claude', 'gpt', 'grok', 'gemini']);
  assert.deepEqual([...AI_IDS], ['claude', 'gpt', 'grok', 'gemini']);
  assert.deepEqual(r, { added: [], skipped: [] });
  assert.equal(displayName('gpt', '방장'), 'ChatGPT');
  assert.equal(MEMBERS.gpt.maker, 'OpenAI');
  assert.equal(MEMBERS.gpt.imageGen, true);
  assert.equal(MEMBERS.claude.imageGen, false);
  assert.equal(MEMBERS.gpt.enabled, true);
  assert.equal('adapter' in MEMBERS.gpt, false);
});

test('a new member is added after the built-ins and starts switched off', () => {
  setLang('ko');
  const r = reset({ openclaw: { adapter: 'openclaw', name: 'OpenClaw', maker: 'OpenClaw', aliases: ['오픈클로우'] } });
  assert.deepEqual(r, { added: ['openclaw'], skipped: [] });
  assert.deepEqual([...AI_IDS], ['claude', 'gpt', 'grok', 'gemini', 'openclaw']);
  const m = MEMBERS.openclaw;
  assert.equal(m.adapter, 'openclaw');
  assert.equal(m.maker, 'OpenClaw');
  assert.equal(m.enabled, false, 'a new member is off until it is switched on');
  assert.equal(m.autoTalk, true, 'a new member chats on its own unless told otherwise');
  assert.equal(m.imageGen, false);
  assert.equal(m.batchim, false);
  assert.equal(m.look, null);
  assert.deepEqual(m.aliases, ['오픈클로우', 'openclaw'], 'the given alias, then the id and the lower-cased name');
  assert.ok(m.color, 'a new member gets a color');
  assert.ok(displayName('openclaw', '방장') === 'OpenClaw');
});

test('a member can be set to answer only when it is called', () => {
  reset({ quiet: { adapter: 'openclaw', name: 'Quiet', autoTalk: false }, chatty: { adapter: 'openclaw', name: 'Chatty', autoTalk: true } });
  assert.equal(MEMBERS.quiet.autoTalk, false);
  assert.equal(MEMBERS.chatty.autoTalk, true);
  assert.equal(MEMBERS.claude.autoTalk, true, 'built-ins chat on their own by default');
});

test('new members follow the order they are written in', () => {
  reset({ zcode: { adapter: 'zcode', name: 'ZCode' }, openclaw: { adapter: 'openclaw', name: 'OpenClaw' } });
  assert.deepEqual([...AI_IDS].slice(4), ['zcode', 'openclaw']);
});

test('a new member without adapter or without a name is skipped and reported', () => {
  const r = reset({
    noname: { adapter: 'openclaw' },
    noadapter: { name: 'NoAdapter' },
    badadapter: { adapter: 'claude', name: 'BadAdapter' },
    fine: { adapter: 'generic', name: 'Fine', cli: {} },
  });
  assert.deepEqual(r.added, ['fine']);
  assert.deepEqual(r.skipped.map((s) => s.id), ['noname', 'noadapter', 'badadapter']);
  assert.ok(r.skipped.every((s) => typeof s.reason === 'string' && s.reason.length > 0));
  assert.deepEqual([...AI_IDS], ['claude', 'gpt', 'grok', 'gemini', 'fine']);
  assert.deepEqual(MEMBERS.fine.cli, {}, 'a new member keeps its cli setting: the generic adapter reads it');
  assert.ok(ADAPTERS.length >= 3);
});

test('ids must follow the id rule and cannot be a reserved word', () => {
  const longId = 'a'.repeat(40);
  const r = reset({
    User: { adapter: 'openclaw', name: 'X' },
    '1abc': { adapter: 'openclaw', name: 'X' },
    'has-dash': { adapter: 'openclaw', name: 'X' },
    [longId]: { adapter: 'openclaw', name: 'X' },
    user: { adapter: 'openclaw', name: 'X' },
    system: { adapter: 'openclaw', name: 'X' },
    dev: { adapter: 'openclaw', name: 'X' },
    ok_id1: { adapter: 'openclaw', name: 'X' },
  });
  assert.deepEqual(r.added, ['ok_id1']);
  assert.equal(r.skipped.length, 7);
});

test('a non-object members setting does not break the room', () => {
  assert.deepEqual(reset(null), { added: [], skipped: [] });
  assert.deepEqual(reset('nope'), { added: [], skipped: [] });
  assert.deepEqual([...AI_IDS], ['claude', 'gpt', 'grok', 'gemini']);
});

test('config can override a built-in member but not turn it into another adapter', () => {
  setLang('en');
  reset({
    grok: { name: '그록', color: '#111111', aliases: ['grok', '그록'], look: 'short hair', enabled: false },
    claude: { adapter: 'openclaw' },
  });
  assert.equal(MEMBERS.grok.name, '그록');
  assert.equal(MEMBERS.grok.color, '#111111');
  assert.equal(MEMBERS.grok.enabled, false);
  assert.equal(defaultLook('grok'), 'short hair');
  assert.equal(MEMBERS.grok.imageGen, true, 'facts not given keep their built-in values');
  assert.equal(MEMBERS.grok.batchim, true);
  assert.equal('adapter' in MEMBERS.claude, false);
  assert.equal(MEMBERS.claude.name, 'Claude');
  assert.deepEqual([...AI_IDS], ['claude', 'gpt', 'grok', 'gemini']);
});

test('look can be one string or per language', () => {
  setLang('ko');
  reset({ one: { adapter: 'generic', name: 'One', look: '둥근 안경' } });
  assert.equal(defaultLook('one'), '둥근 안경');
  setLang('ja');
  reset({ one: { adapter: 'generic', name: 'One', look: { ko: '안경', en: 'glasses', ja: 'メガネ' } } });
  assert.equal(defaultLook('one'), 'メガネ');
  setLang('en');
  assert.equal(defaultLook('one'), 'glasses');
  assert.equal(defaultLook('nobody'), '');
});

test('withJosa reads the batchim fact for members and the last character for other words', () => {
  setLang('ko');
  reset({ zcode: { adapter: 'zcode', name: 'ZCode' }, openclaw: { adapter: 'openclaw', name: 'OpenClaw', batchim: true } });
  assert.equal(withJosa('grok', '방장', '이/가'), 'Grok이');
  assert.equal(withJosa('claude', '방장', '이/가'), 'Claude가');
  assert.equal(withJosa('zcode', '방장', '이/가'), 'ZCode가');
  assert.equal(withJosa('openclaw', '방장', '이/가'), 'OpenClaw이');
  assert.equal(withJosa('방장', '방장', '이/가'), '방장이');
  assert.equal(withJosa('user', '방장', '은/는'), '방장은');
});

test('the name and the aliases both call a member', () => {
  setLang('ko');
  reset({ openclaw: { adapter: 'openclaw', name: 'OpenClaw', aliases: ['오픈클로우'] } });
  assert.equal(mentions('@OpenClaw 안녕', 'openclaw'), true);
  assert.equal(mentions('오픈클로우 뭐 해?', 'openclaw'), true);
  assert.equal(mentions('@오픈클로우 뭐 해?', 'openclaw'), true);
  assert.equal(atMentions('오픈클로우 뭐 해?', 'openclaw'), false);
  assert.equal(atMentions('@openclaw 뭐 해?', 'openclaw'), true);
  assert.equal(mentions('openclaws', 'openclaw'), false, 'a Latin alias must stand alone');
  assert.equal(mentions('안녕', 'nobody'), false);
});
