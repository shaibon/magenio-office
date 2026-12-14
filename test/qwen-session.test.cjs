'use strict';

// A qwen agent woken (or restarted) must continue its own chat: the id is read from the
// files qwen writes, never from the proxy bridge's synthetic `proxy-…` id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-qwen-session-'));
const ep = require.resolve('electron');
require.cache[ep] = { id: ep, filename: ep, loaded: true, exports: { app: { getPath: () => base, isPackaged: false, getAppPath: () => path.join(__dirname, '..') } } };
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const { latestQwenSession, ownQwenSession } = loadTs('src/main/qwenSession.ts');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function chats(runtime, cwd, files) {
  const dir = path.join(runtime, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'chats');
  fs.mkdirSync(dir, { recursive: true });
  files.forEach(([name, at]) => { fs.writeFileSync(path.join(dir, name), '{}\n'); fs.utimesSync(path.join(dir, name), at, at); });
}

test('the newest chat of the agent folder is the session; sidecar files and other folders are not', () => {
  const rt = path.join(base, 'rt'), cwd = '/nowhere/work_trees/andy.1';
  assert.equal(latestQwenSession(cwd, rt), undefined);
  chats(rt, cwd, [[`${A}.jsonl`, 100], [`${B}.jsonl`, 200], [`${A}.title.json`, 300], ['notes.jsonl', 400]]);
  chats(rt, '/nowhere/other', [['33333333-3333-4333-8333-333333333333.jsonl', 900]]);
  assert.equal(latestQwenSession(cwd, rt), B);
});

test('two qwen agents in one folder are never given a chat; an archived or non-qwen neighbour does not count', () => {
  const rt = path.join(base, 'rt2'), cwd = '/nowhere/shared';
  chats(rt, cwd, [[`${A}.jsonl`, 100]]);
  const me = { id: 'a1', provider: 'qwen', cwd };
  assert.equal(ownQwenSession('a1', cwd, [me, { id: 'a2', provider: 'qwen', cwd }], rt), undefined);
  assert.equal(ownQwenSession('a1', cwd, [me, { id: 'a2', provider: 'claude', cwd }, { id: 'a3', provider: 'qwen', cwd, archived: true }], rt), A);
});

test('hibernate then wake resumes the same qwen chat, whatever the proxy bridge reports meanwhile', () => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const { providerPreset } = loadTs('src/shared/agentProvider.ts');
  const hive = new HiveManager(() => fs.mkdtempSync(path.join(base, 'hive-')));
  const root = hive.root();
  hive.root = () => root;
  hive.ensureHive();
  hive.commit = () => {};
  const reg = hive.registry();
  reg.agents.a1 = { id: 'a1', provider: 'qwen', cwd: '/nowhere/w' };
  hive.atomicWriteJson(path.join(root, 'registry.json'), reg);
  hive.recordSession('a1', A);
  assert.equal(hive.setHibernated('a1', true, { sessionId: A }).ok, true);
  hive.recordSession('a1', 'proxy-a1-0123456789ab');
  assert.equal(hive.lastSession('a1', 'qwen'), A);
  assert.equal(providerPreset('qwen').resumeFlag, '--resume');
});
