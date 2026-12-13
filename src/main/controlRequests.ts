/**
 * EMERGENCY CONTROL: god drops `<hive>/control-requests/<id>.json`, main executes it and moves the file to
 * `.done/` (with the outcome per agent) or `.failed/` (with the reason). Same file-based shape as
 * spawn-requests. Two actions: `hibernate-all` and `wake`. Nothing here deletes or changes an agent: a
 * hibernated agent keeps its session, identity, memory, inbox and worktree. Electron-free; index.ts wires it.
 *
 * Trust: like spawn-requests, anything that can write the hive root can write a request. The worst a forged
 * one does is put agents to sleep or wake them.
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_REQUEST_BYTES = 64 * 1024;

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

/** One pass over the queue. The request is taken out of the queue BEFORE it runs, so it never runs twice. */
export async function processControlRequests(dir: string, deps: ControlDeps): Promise<void> {
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { return; }
  for (const f of files) {
    const from = join(dir, f);
    let raw: unknown; let error: string | null = null;
    try {
      const st = lstatSync(from);
      if (!st.isFile() || st.size > MAX_REQUEST_BYTES) throw new Error('not a regular file of a sane size');
      raw = JSON.parse(readFileSync(from, 'utf8'));
    } catch (e) { error = (e as Error).message; }
    try { unlinkSync(from); } catch { continue; } // cannot consume it: do not run it
    let results: AgentOutcome[] = [];
    if (!error) {
      try { results = await runControl(raw, deps); } catch (e) { error = (e as Error).message; }
    }
    const out = join(dir, error ? '.failed' : '.done');
    try {
      mkdirSync(out, { recursive: true });
      const tmp = join(out, `.${f}.tmp`);
      writeFileSync(tmp, JSON.stringify({ request: raw ?? null, ...(error ? { error } : { results }), finishedAt: new Date().toISOString() }, null, 2), { flag: 'w' });
      renameSync(tmp, join(out, f));
    } catch { /* the log line below still records it */ }
    deps.log({ kind: 'control-request', id: f.replace(/\.json$/, ''), ...(error ? { error } : { action: (raw as { action: string }).action, done: results.filter((x) => x.result !== 'skipped').length, skipped: results.filter((x) => x.result === 'skipped').length }) });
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
