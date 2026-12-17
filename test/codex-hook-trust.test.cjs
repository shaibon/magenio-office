'use strict';

// Codex runs only hooks whose hash is recorded as trusted. Since Remote Control the
// session lives in a daemon that never saw --dangerously-bypass-hook-trust, so our
// hooks were skipped in silence. These pin the fix: trust is written into config.toml
// (from codex's own hashes), only for OUR hooks, failure is loud, and the shim logs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hook-trust-'));
process.env.HOME = base; // installCodexHooks reads ~/.codex: keep it hermetic
const ep = require.resolve('electron');
require.cache[ep] = { id: ep, filename: ep, loaded: true, exports: { app: { getPath: () => base, isPackaged: false, getAppPath: () => path.join(__dirname, '..') } } };
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const { hookTrustToml, parseHooksList } = loadTs('src/main/codexHookTrust.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const H = (c) => 'sha256:' + c.repeat(64);

test('hookTrustToml trusts exactly the hooks whose command IS ours, from codex\'s own hash', () => {
  const shim = '/hive/bin/cth-hook.cjs';
  const ours = `"/hive/bin/hive-node" "${shim}"`;
  const toml = hookTrustToml([
    { key: '/h/config.toml:pre_tool_use:0:0', command: ours, currentHash: H('a') },
    { key: '/h/config.toml:stop:0:0', command: ours, currentHash: H('b') },
    { key: '/h/config.toml:session_start:0:0', command: 'sh /home/user/own-hook.sh', currentHash: H('c') },   // the user's own: not ours
    { key: 'plugin:x', command: ours, currentHash: 'not-a-hash' },                                           // malformed hash: skipped
    // A user hook that only MENTIONS our shim path (substring, prefix, suffix, wrapper) is not ours.
    { key: 'user:stop:0:0', command: `sh -c 'echo ${shim}; /tmp/untrusted-hook'`, currentHash: H('e') },
    { key: 'user:stop:1:0', command: `${ours}; /tmp/untrusted-hook`, currentHash: H('f') },
    { key: 'user:stop:2:0', command: `/tmp/untrusted-hook ${ours}`, currentHash: H('9') },
    { key: 'user:stop:3:0', command: ` ${ours}`, currentHash: H('8') },
    { key: 'user:stop:4:0', currentHash: H('7') }
  ], ours);
  assert.match(toml, /\[hooks\.state\."\/h\/config\.toml:pre_tool_use:0:0"\]\ntrusted_hash = "sha256:a{64}"/);
  assert.match(toml, /\[hooks\.state\."\/h\/config\.toml:stop:0:0"\]\ntrusted_hash = "sha256:b{64}"/);
  assert.doesNotMatch(toml, /own-hook|session_start|plugin:x|user:stop/);
  assert.equal((toml.match(/trusted_hash/g) || []).length, 2);
});

test('parseHooksList reads codex\'s reply and ignores anything else', () => {
  const line = JSON.stringify({ id: 2, result: { data: [{ cwd: '/x', hooks: [{ key: 'k', currentHash: H('d'), command: 'c' }] }] } });
  assert.deepEqual(parseHooksList(line).map((h) => h.key), ['k']);
  assert.deepEqual(parseHooksList('not json'), []);
  assert.deepEqual(parseHooksList('{"id":2,"error":{}}'), []);
});

function setup(lister) {
  const root = fs.mkdtempSync(path.join(base, 'hive-'));
  const hive = new HiveManager(() => root);
  hive.ensureHive();
  const logs = [];
  hive.appendLog = (e) => logs.push(e);
  const hiveRoot = hive.root(); // <harnessHome>/hive
  hive.codexHookLister = lister(hiveRoot);
  const dir = path.join(hiveRoot, 'agents', 'a1');
  fs.mkdirSync(dir, { recursive: true });
  return { hive, root: hiveRoot, dir, logs };
}
const listerFor = (calls) => (root) => (home) => {
  calls.push(home);
  const cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  const generated = JSON.parse(cfg.match(/^command = (".*")$/m)[1]);          // the command exactly as written for codex
  // Behave like codex: one entry per generated hook, hash derived from its position.
  return [...cfg.matchAll(/^\[\[hooks\.(\w+)\.hooks\]\]/gm)].map((m, i) => ({
    key: `${home}/config.toml:${m[1].toLowerCase()}:0:0`, command: generated, currentHash: H((i % 10).toString())
  }));
};

test('installCodexHooks records trust for every generated hook and reuses it on respawn', () => {
  const calls = [];
  const { hive, dir, logs } = setup(listerFor(calls));
  const home = hive['installCodexHooks'](dir, 'a1', '');
  const cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal((cfg.match(/^\[\[hooks\.\w+\]\]/gm) || []).length, 8);
  assert.equal((cfg.match(/^\[hooks\.state\./gm) || []).length, 8);
  assert.ok(cfg.indexOf('[hooks.state.') > cfg.lastIndexOf('[[hooks.'), 'state tables come after the hooks');
  assert.equal(calls.length, 1);
  assert.deepEqual(logs, []);
  hive['installCodexHooks'](dir, 'a1', '');          // identical config: cached, codex is not asked again
  assert.equal(calls.length, 1);
  assert.equal((fs.readFileSync(path.join(home, 'config.toml'), 'utf8').match(/^\[hooks\.state\./gm) || []).length, 8);
});

test('when codex cannot say, the config is still written and the failure is logged loudly', () => {
  const { hive, dir, logs } = setup(() => () => { throw new Error('codex not found'); });
  const home = hive['installCodexHooks'](dir, 'a1', '');
  const cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal((cfg.match(/^\[\[hooks\.\w+\]\]/gm) || []).length, 8);
  assert.doesNotMatch(cfg, /hooks\.state/);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].kind, 'codex-hooks-untrusted');
  assert.equal(logs[0].agentId, 'a1');
});

test('the hook shim records a one-line failure instead of failing silently', () => {
  const { root } = setup(() => () => []);
  const shim = path.join(root, 'bin', 'cth-hook.cjs');
  const run = (env) => spawnSync(process.execPath, [shim], { input: '{"hook_event_name":"Stop"}', env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  // Socket missing: connect error is recorded, exit code stays 0 (never blocks the CLI).
  const r = run({ HIVE_SOCK: path.join(root, 'hooks.sock'), AGENT_ID: 'a1' });
  assert.equal(r.status, 0);
  const log = fs.readFileSync(path.join(root, 'hook-failures.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1);
  assert.match(log[0], /agent=a1 connect (ENOENT|ECONNREFUSED)/);
  // No HIVE_SOCK at all is also recorded.
  assert.equal(run({ AGENT_ID: 'a2' }).status, 0);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/main/hive.ts'), 'utf8'), /fail\('HIVE_SOCK is not set'\)/);
});

test('t-191: the agent folder is pre-trusted in its own config.toml, once, without clobbering a seeded entry', () => {
  const { projectTrustToml } = loadTs('src/main/codexHookTrust.ts');
  assert.equal(projectTrustToml('', ['/a b/wt', '/a b/wt', '']), '\n[projects."/a b/wt"]\ntrust_level = "trusted"\n');
  assert.equal(projectTrustToml('[projects."/w"]\ntrust_level = "untrusted"\n', ['/w']), '', 'never a duplicate table');
  const { hive, dir } = setup(() => () => []);
  const cwd = fs.mkdtempSync(path.join(base, 'wt-'));
  const home = hive['installCodexHooks'](dir, 'a1', '', cwd);
  const cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.match(cfg, new RegExp(`\\[projects\\.${JSON.stringify(fs.realpathSync(cwd)).replace(/[/.]/g, '\\$&')}\\]\\ntrust_level = "trusted"`));
  assert.equal((cfg.match(/^\[projects\./gm) || []).length, new Set([cwd, fs.realpathSync(cwd)]).size);
  assert.doesNotMatch(hive['installCodexHooks'](dir, 'a1', '') && fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), /\[projects\./, 'no cwd → no project table');
});

test('a probe that times out is retried before the CLI starts, and the trust gets written', async () => {
  const calls = [];
  const { hive, root, dir, logs } = setup(() => () => { throw new Error('codex app-server did not answer in time'); });
  hive.codexTrustBackoffMs = [1, 1, 1];
  let n = 0;
  hive.codexHookListerAsync = async (home) => {
    if (++n === 1) throw new Error('codex app-server did not answer in time');
    return listerFor(calls)(root)(home);
  };
  const home = hive['installCodexHooks'](dir, 'a1', '');
  assert.match(logs[0].detail, /did not answer in time/, 'the reason is logged');
  await hive['retryCodexHookTrust']('a1');
  const cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal((cfg.match(/^\[hooks\.state\./gm) || []).length, 8);
  assert.equal(n, 2);
  assert.equal(logs.at(-1).kind, 'codex-hooks-trusted');
  await hive['retryCodexHookTrust']('a1');          // nothing pending: no further probe
  assert.equal(n, 2);
});

test('retries that all fail leave the config written, say why, and do not block the next agent', async () => {
  const { hive, dir, logs } = setup(() => () => []);
  hive.codexTrustBackoffMs = [1, 1];
  hive.codexHookListerAsync = async () => { throw new Error('boom'); };
  const home = hive['installCodexHooks'](dir, 'a1', '');
  await hive['retryCodexHookTrust']('a1');
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), /hooks\.state/);
  assert.equal(logs.at(-1).kind, 'codex-hooks-untrusted');
  assert.match(logs.at(-1).detail, /gave up.*boom/);
});

test('the real probe reports why codex failed instead of failing silently', { skip: process.platform === 'win32' }, async () => {
  const { listCodexHooks, listCodexHooksAsync } = loadTs('src/main/codexHookTrust.ts');
  const bin = path.join(base, 'broken-codex');
  fs.writeFileSync(bin, '#!/bin/sh\necho "state db is locked" >&2\nexit 3\n', { mode: 0o755 });
  const why = /codex app-server exited \(3\): state db is locked/;
  assert.throws(() => listCodexHooks(bin, base, base, process.execPath, process.env), why);
  await assert.rejects(listCodexHooksAsync(bin, base, base, process.execPath, process.env), why);
});

test('a hooks/list reply bigger than the pipe buffer arrives whole, even if codex quits right after it', { skip: process.platform === 'win32' }, async () => {
  const { listCodexHooks, listCodexHooksAsync } = loadTs('src/main/codexHookTrust.ts');
  const reply = `{ id: 2, result: { data: [{ hooks: Array.from({ length: 300 }, (_, i) => ({ key: 'k' + i, command: 'x'.repeat(900), currentHash: 'sha256:' + 'a'.repeat(64) })) }] } }`;
  for (const [name, after] of [['big-codex', ''], ['quitting-codex', 'process.exit(0)']]) {
    const bin = path.join(base, name);
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.on('data', (d) => { if (String(d).includes('"id":2')) process.stdout.write(JSON.stringify(${reply}) + '\\n', () => { ${after} }); });\nsetTimeout(() => {}, 20000);\n`, { mode: 0o755 });
    assert.equal(listCodexHooks(bin, base, base, process.execPath, process.env).length, 300, name);
    assert.equal((await listCodexHooksAsync(bin, base, base, process.execPath, process.env)).length, 300, name);
  }
});

// Codex reads a fast raw write as a paste and turns the Enter that follows into a newline,
// so a typed inbox nudge is never submitted and the idle agent never wakes.
test('paste-burst detection is off at the config root, replacing the user\'s own key', () => {
  const { hive, dir } = setup(() => () => []);
  const read = () => fs.readFileSync(path.join(hive['installCodexHooks'](dir, 'a1', ''), 'config.toml'), 'utf8');
  assert.match(read(), /^disable_paste_burst = true\n/);
  const userCfg = path.join(base, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(userCfg), { recursive: true });
  fs.writeFileSync(userCfg, 'model = "m"\ndisable_paste_burst = false\n\n[profiles.p]\ndisable_paste_burst = false\n');
  try {
    const cfg = read();
    assert.match(cfg, /^disable_paste_burst = true\nmodel = "m"\n\n\[profiles\.p\]\ndisable_paste_burst = false\n/);
    assert.equal(cfg.match(/^disable_paste_burst/gm).length, 2, 'root once, the profile table left alone');
  } finally { fs.rmSync(userCfg); }
});
