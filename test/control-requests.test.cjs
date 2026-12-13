'use strict';
// t-munder-god-mass-hibernate: god's file-based emergency hibernate / wake.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { emergencyHold, holdReason } = loadTs('src/main/hibernation.ts');
const { runControl, processControlRequests, MassHold } = loadTs('src/main/controlRequests.ts');

function deps() {
  const st = { slept: [], woken: [], logs: [] };
  const d = {
    agents: () => [['god', true], ['w', false, true], ['busy'], ['idle'], ['keep'], ['gone']].map(([id, isGod, isWorker]) => ({ id, isGod: !!isGod, isWorker: !!isWorker })),
    softHold: (id) => (id === 'busy' ? 'mid-turn' : null),
    hibernate: (id) => { if (id === 'gone') return 'not-running'; st.slept.push(id); return null; },
    wake: async (id) => { if (id !== 'idle') return 'not-asleep'; st.woken.push(id); return null; },
    log: (e) => st.logs.push(e)
  };
  return { d, st };
}
const byId = (r) => Object.fromEntries(r.map((x) => [x.id, x.reason ?? x.result]));

test('hibernate-all: soft rules without force, everybody but god/except/workers with force', async () => {
  const a = deps();
  assert.deepEqual(byId(await runControl({ action: 'hibernate-all', except: ['keep'] }, a.d)),
    { god: 'god', w: 'worker', busy: 'mid-turn', idle: 'hibernated', keep: 'excepted', gone: 'not-running' });
  assert.deepEqual(a.st.slept, ['idle']);
  const b = deps();
  await runControl({ action: 'hibernate-all', force: true }, b.d);
  assert.deepEqual(b.st.slept, ['busy', 'idle', 'keep']);
});

test('wake by list, and invalid requests are refused', async () => {
  const { d, st } = deps();
  assert.deepEqual(byId(await runControl({ action: 'wake', agents: ['idle', 'busy', 'nope'] }, d)), { idle: 'woken', busy: 'not-asleep', nope: 'unknown' });
  assert.deepEqual(st.woken, ['idle']);
  for (const bad of [null, [], { action: 'kill-all' }, { action: 'wake' }, { action: 'hibernate-all', except: 'x' }, { action: 'hibernate-all', force: 'yes' }]) {
    await assert.rejects(runControl(bad, d), undefined, JSON.stringify(bad));
  }
  assert.equal(st.slept.length, 0);
});

test('queue: each request runs once, moves to .done or .failed with the outcome; symlinks are not followed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { d, st } = deps();
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ action: 'hibernate-all', force: true }));
  fs.writeFileSync(path.join(dir, 'b.json'), '{ not json');
  const secret = path.join(dir, 'secret.txt'); fs.writeFileSync(secret, JSON.stringify({ action: 'wake', agents: ['idle'] }));
  fs.symlinkSync(secret, path.join(dir, 'c.json'));
  await processControlRequests(dir, d);
  await processControlRequests(dir, d);
  assert.deepEqual(st.slept, ['busy', 'idle', 'keep']);
  assert.deepEqual(st.woken, []);
  const done = JSON.parse(fs.readFileSync(path.join(dir, '.done', 'a.json'), 'utf8'));
  assert.equal(done.results.find((x) => x.id === 'idle').result, 'hibernated');
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, '.failed', 'b.json'), 'utf8')).error);
  assert.ok(fs.existsSync(path.join(dir, '.failed', 'c.json')) && fs.existsSync(secret));
  assert.equal(st.logs.filter((l) => l.kind === 'control-request').length, 3);
});

test('emergency sleepers: old mail and queued lines do not wake them, new mail does', () => {
  const h = new MassHold();
  h.hold('pam', ['m1']);
  assert.equal(h.freshMail('pam', ['m1']), 0);
  assert.equal(h.blocks('pam', 'queued-message', ['m1']), true);
  assert.equal(h.blocks('pam', 'select', ['m1']), false, 'a click still wakes');
  assert.equal(h.freshMail('pam', ['m1', 'm2']), 1);
  assert.equal(h.blocks('pam', 'queued-message', ['m1', 'm2']), false);
  h.release('pam');
  assert.equal(h.freshMail('pam', ['m1']), 1);
});

test('force:false never closes an open turn, however long it has been silent', () => {
  const NOW = 10_000_000;
  const min = 60_000;
  const facts = { agentId: 'a', isGod: false, isWorker: false, onHold: false, autoDeliveryPaused: false, paused: false, halted: false,
    ptyId: 'p', hasRecipe: true, hasSession: true, spawnedAt: NOW - 120 * min, lastOutputAt: NOW - 16 * min,
    lastTurnWasStop: false, lastTurnAt: NOW - 30 * min, hooksSeen: true, hitlRecently: false, inboxCount: 0, doingCards: 0 };
  assert.equal(holdReason(facts, { minutes: Number.MIN_VALUE, optOut: [] }, NOW), null, 'the reaper would call it wedged');
  assert.equal(emergencyHold(facts, NOW), 'mid-turn');
  assert.equal(emergencyHold({ ...facts, hooksSeen: false, lastTurnAt: 0 }, NOW), 'mid-turn', 'no hook channel: never known to be over');
  assert.equal(emergencyHold({ ...facts, lastTurnWasStop: true }, NOW), null, 'stopped');
  assert.equal(emergencyHold({ ...facts, lastTurnAt: 0 }, NOW), null, 'hooked and never took a turn');
});

test('queue failures: an outcome that cannot be written keeps the request; a leftover is failed, never re-run', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { d, st } = deps();
  fs.writeFileSync(path.join(dir, '.done'), 'a file where the folder should be'); // the write fails
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ action: 'wake', agents: ['idle'] }));
  await processControlRequests(dir, d);
  assert.ok(fs.existsSync(path.join(dir, '.in-progress', 'a.json')), 'input kept');
  assert.equal(st.logs.at(-1).outcomeNotWritten, true);
  // next pass (or next app start): reported, not executed again
  await processControlRequests(dir, d);
  assert.deepEqual(st.woken, ['idle']);
  assert.match(JSON.parse(fs.readFileSync(path.join(dir, '.failed', 'a.json'), 'utf8')).error, /interrupted/);
  assert.equal(fs.existsSync(path.join(dir, '.in-progress', 'a.json')), false);
  // a crash mid-run leaves only the claimed file behind
  fs.writeFileSync(path.join(dir, '.in-progress', 'b.json'), JSON.stringify({ action: 'hibernate-all', force: true }));
  await processControlRequests(dir, d);
  assert.deepEqual(st.slept, []);
  assert.ok(fs.existsSync(path.join(dir, '.failed', 'b.json')));
});
