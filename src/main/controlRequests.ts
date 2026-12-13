/**
 * EMERGENCY CONTROL: god drops `<queue>/<id>.json`, main executes it and moves the file to
 * `.done/` (with the outcome per agent) or `.failed/` (with the reason); while it runs it sits in `.in-progress/`. Same file-based shape as
 * spawn-requests. Two actions: `hibernate-all` and `wake`. Nothing here deletes or changes an agent: a
 * hibernated agent keeps its session, identity, memory, inbox and worktree. Electron-free; index.ts wires it.
 *
 * Trust: the queue (HiveManager.controlQueueDir) is app-owned, outside the hive root; only god's sandbox
 * lists it as writable. That stops sandboxed writes only, not an agent that runs without a sandbox.
 */
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_REQUEST_BYTES = 64 * 1024;
/** Request files the queue accepts: `<id>.json`, plain characters, no leading dot. */
const REQUEST_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\.json$/;

/** Create `d` (0700) if missing; throw unless it is a real directory, never a link to one. */
export function ownDir(d: string): void {
  try { mkdirSync(d, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  if (!lstatSync(d).isDirectory()) throw new Error(`${d} is not a plain directory: refused`);
  chmodSync(d, 0o700);
}

/** Parse a request without following a link (O_NONBLOCK: a FIFO must not stall the main process). */
function readRequest(path: string): unknown {
  if (!lstatSync(path).isFile()) throw new Error('not a regular file of a sane size');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_REQUEST_BYTES) throw new Error('not a regular file of a sane size');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

export interface ControlDeps {
  /** Every non-archived agent in the registry. */
  agents(): { id: string; isGod: boolean; isWorker: boolean }[];
  /** Why `force: false` leaves this agent awake (mid-turn, doing card, ...), or null. */
  softHold(id: string): string | null;
  /** Put to sleep now. Null = done, otherwise why not. */
  hibernate(id: string): string | null;
  /** Wake a sleeper. Null = started, otherwise why not. */
  wake(id: string): Promise<string | null>;
  log(event: Record<string, unknown>): void;
}

export interface AgentOutcome { id: string; result: 'hibernated' | 'woken' | 'skipped'; reason?: string }

const ids = (v: unknown, name: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`"${name}" must be a list of agent ids`);
  return v as string[];
};

export async function runControl(raw: unknown, deps: ControlDeps): Promise<AgentOutcome[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the request must be a JSON object');
  const r = raw as Record<string, unknown>;
  const roster = deps.agents();
  if (r.action === 'hibernate-all') {
    const except = new Set(ids(r.except, 'except'));
    if (r.force !== undefined && typeof r.force !== 'boolean') throw new Error('"force" must be true or false');
    return roster.map(({ id, isGod, isWorker }): AgentOutcome => {
      // God runs the emergency; a worker whose process is gone would be reaped as finished.
      const why = isGod ? 'god' : isWorker ? 'worker' : except.has(id) ? 'excepted'
        : (r.force === true ? null : deps.softHold(id)) ?? deps.hibernate(id);
      return why ? { id, result: 'skipped', reason: why } : { id, result: 'hibernated' };
    });
  }
  if (r.action === 'wake') {
    const wanted = ids(r.agents, 'agents');
    if (!wanted.length) throw new Error('"agents" must name at least one agent');
    const known = new Set(roster.map((a) => a.id));
    return Promise.all(wanted.map(async (id): Promise<AgentOutcome> => {
      const why = known.has(id) ? await deps.wake(id) : 'unknown';
      return why ? { id, result: 'skipped', reason: why } : { id, result: 'woken' };
    }));
  }
  throw new Error('"action" must be "hibernate-all" or "wake"');
}

/** Write the outcome atomically. False = not written (the request stays in `.in-progress/`). */
function finish(dir: string, f: string, body: { request: unknown; error?: string; results?: AgentOutcome[] }): boolean {
  const out = join(dir, body.error ? '.failed' : '.done');
  try {
    ownDir(out);
    const tmp = join(out, `.${f}.tmp`);
    try { unlinkSync(tmp); } catch { /* none left over */ }
    writeFileSync(tmp, JSON.stringify({ ...body, finishedAt: new Date().toISOString() }, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, join(out, f));
  } catch { return false; }
  try { unlinkSync(join(dir, '.in-progress', f)); } catch { /* already gone */ }
  return true;
}

const list = (dir: string): string[] => {
  try { return readdirSync(dir).filter((f) => REQUEST_NAME.test(f)).sort(); } catch { return []; }
};

let lastRefusal = '';

/** One pass over the queue; the caller never runs two at once. A request is moved to `.in-progress/` BEFORE
 *  it runs, so it never runs twice and is never lost: it leaves that folder only when its outcome is written.
 *  One found there at the start of a pass was cut off (crash, quit, failed write) and is reported as failed,
 *  not re-run: an emergency order must not act hours later. */
export async function processControlRequests(dir: string, deps: ControlDeps): Promise<void> {
  const busy = join(dir, '.in-progress');
  try {
    for (const d of [dir, busy, join(dir, '.done'), join(dir, '.failed')]) ownDir(d);
  } catch (e) {
    const error = (e as Error).message;
    if (error !== lastRefusal) deps.log({ kind: 'control-request', refused: error });
    lastRefusal = error;
    return; // nothing runs while the queue is not what it should be
  }
  lastRefusal = '';
  for (const f of list(busy)) {
    const id = f.replace(/\.json$/, '');
    let request: unknown = null;
    try { request = readRequest(join(busy, f)); } catch { /* unreadable */ }
    if (finish(dir, f, { request, error: 'interrupted before the outcome was written: check log.jsonl and fleet.json, then send it again if still needed' })) {
      deps.log({ kind: 'control-request', id, error: 'interrupted' });
    }
  }
  for (const f of list(dir)) {
    const from = join(busy, f);
    try {
      renameSync(join(dir, f), from);
    } catch { continue; } // cannot claim it: do not run it
    let raw: unknown; let error: string | null = null;
    try { raw = readRequest(from); } catch (e) { error = (e as Error).message; }
    let results: AgentOutcome[] = [];
    if (!error) {
      try { results = await runControl(raw, deps); } catch (e) { error = (e as Error).message; }
    }
    const written = finish(dir, f, { request: raw ?? null, ...(error ? { error } : { results }) });
    deps.log({ kind: 'control-request', id: f.replace(/\.json$/, ''), ...(written ? {} : { outcomeNotWritten: true }), ...(error ? { error } : { action: (raw as { action: string }).action, done: results.filter((x) => x.result !== 'skipped').length, skipped: results.filter((x) => x.result === 'skipped').length }) });
  }
}

/** Agents put to sleep by an emergency: the mail already in their inbox must not wake them again at once.
 *  New mail, a click or typing still does. In memory: an app restart drops it. */
export class MassHold {
  private held = new Map<string, Set<string>>();
  hold(agentId: string, inboxIds: string[]): void { this.held.set(agentId, new Set(inboxIds)); }
  release(agentId: string): void { this.held.delete(agentId); }
  /** Mail that may wake this agent. */
  freshMail(agentId: string, inboxIds: string[]): number {
    const old = this.held.get(agentId);
    return old ? inboxIds.filter((i) => !old.has(i)).length : inboxIds.length;
  }
  /** A queued renderer message is old business for a held agent unless new mail arrived too. */
  blocks(agentId: string, reason: string, inboxIds: string[]): boolean {
    return reason === 'queued-message' && this.held.has(agentId) && this.freshMail(agentId, inboxIds) === 0;
  }
}
