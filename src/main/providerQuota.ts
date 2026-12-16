/**
 * Provider plan-quota readings (main process only).
 *
 * READ-ONLY, quota-free: Claude's usage endpoint, Codex's local rollout logs and
 * DeepSeek's balance endpoint, the `qwencloud` CLI and qwen-code's local usage log all report state;
 * none of them runs a model.
 * Credentials (Claude OAuth token, DeepSeek key) are read here, used for the one
 * request and dropped — they are never returned, logged or sent to the renderer.
 * The renderer only gets `QuotaChip`s (percentages, reset times, balances).
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeProviderQuota, parseClaudeUsage, parseCodexRateLimits, parseCodexRollout, parseDeepcodeSettings, parseDeepseekBalance, parseQwenTokenPlan, parseQwenUsage, spentToday,
  type ProviderQuotaConfig, type QuotaChip, type QuotaProvider
} from '../shared/providerQuota';

export interface QuotaDeps {
  now: () => number;
  /** Returns the parsed JSON body, or throws Error(reason) — reason must be secret-free. */
  claudeUsage: () => Promise<unknown>;
  /** Codex app-server `account/rateLimits/read` result, or throws. */
  codexLimits: () => Promise<unknown>;
  codexRollouts: () => string[];
  deepseekBalance: () => Promise<unknown>;
  /** This month's qwen-code usage log ('' when none yet), null when qwen-code has no data dir. */
  qwenUsage: (month: string) => string | null;
  /** `qwencloud subscription tokenplan status` JSON; 'login' when the CLI is not signed in,
   *  null when it is missing or the call failed. */
  qwenPlan: () => Promise<unknown>;
  /** Persisted per-day DeepSeek baseline. */
  loadDay: () => { day: string; first: Record<string, number> } | null;
  saveDay: (v: { day: string; first: Record<string, number> }) => void;
}

const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const na = (provider: QuotaProvider, kind: QuotaChip['kind'], reason: string, now: number): QuotaChip =>
  ({ provider, kind, ok: false, reason, fetchedAt: now });

/** One pass over the enabled providers. Never throws; a failing source is an n/d chip. */
export async function collectQuota(cfgIn: Partial<ProviderQuotaConfig> | undefined, deps: QuotaDeps, prev: QuotaChip[] = []): Promise<QuotaChip[]> {
  const cfg = normalizeProviderQuota(cfgIn);
  const now = deps.now();
  const chips: QuotaChip[] = [];

  if (cfg.claude) {
    try {
      const windows = parseClaudeUsage(await deps.claudeUsage(), now);
      chips.push(windows ? { provider: 'claude', kind: 'percent', ok: true, windows, fetchedAt: now }
        : na('claude', 'percent', 'unexpected-response', now));
    } catch (e) {
      const msg = (e as Error).message || 'error';
      // Expired keychain token: Claude Code renews it on its next API call, so keep the last good reading (old fetchedAt) instead of asking for a login.
      const last = prev.find((c) => c.provider === 'claude' && c.ok);
      if (msg === 'claude-login-expired') chips.push(last ? { ...last, renewing: true } : na('claude', 'percent', 'waiting for Claude Code to renew the token', now));
      else chips.push(na('claude', 'percent', msg, now));
    }
  }

  if (cfg.codex) {
    let live: ReturnType<typeof parseCodexRateLimits> = null;
    try { live = parseCodexRateLimits(await deps.codexLimits(), now); } catch { /* daemon/login unavailable → rollout fallback */ }
    let best: ReturnType<typeof parseCodexRollout> = null;
    if (!live) try {
      for (const text of deps.codexRollouts()) {
        const r = parseCodexRollout(text, now);
        if (r && (!best || r.at > best.at)) best = r;
      }
    } catch { /* unreadable sessions dir → n/d */ }
    if (live) chips.push({ provider: 'codex', kind: 'percent', ok: true, windows: live, fetchedAt: now });
    else chips.push(best ? { provider: 'codex', kind: 'percent', ok: true, windows: best.windows, fetchedAt: best.at }
      : na('codex', 'percent', 'no-rate-limit-data', now));
  }

  if (cfg.deepseek) {
    try {
      const balances = parseDeepseekBalance(await deps.deepseekBalance());
      if (!balances) chips.push(na('deepseek', 'balance', 'unexpected-response', now));
      else {
        const day = localDay(now);
        let base = deps.loadDay();
        if (!base || base.day !== day) {
          base = { day, first: Object.fromEntries(balances.map((b) => [b.currency, b.total])) };
          deps.saveDay(base);
        }
        chips.push({ provider: 'deepseek', kind: 'balance', ok: true, balances, spentToday: spentToday(base.first, balances), fetchedAt: now });
      }
    } catch (e) { chips.push(na('deepseek', 'balance', (e as Error).message || 'error', now)); }
  }

  if (cfg.qwen) {
    // The official residual when the CLI gives one, else this machine's own count.
    let plan: unknown = null;
    try { plan = await deps.qwenPlan(); } catch { /* local count below */ }
    const needsLogin = plan === 'login' || undefined;
    const windows = parseQwenTokenPlan(plan, now);
    // A failed call (offline, service down) keeps the last official reading, dated by its fetchedAt.
    const last = plan === null ? prev.find((c) => c.provider === 'qwen' && c.kind === 'percent' && c.ok) : undefined;
    if (windows) chips.push({ provider: 'qwen', kind: 'percent', ok: true, windows, fetchedAt: now });
    else if (last) chips.push(last);
    else try {
      const text = deps.qwenUsage(localDay(now).slice(0, 7));
      const month = text === null ? null : parseQwenUsage(text, now);
      chips.push({ ...(month ? { provider: 'qwen', kind: 'tokens', ok: true, month, fetchedAt: now }
        : na('qwen', 'tokens', text === null ? 'no-qwen-data' : 'unexpected-response', now)), needsLogin });
    } catch { chips.push({ ...na('qwen', 'tokens', 'unreadable', now), needsLogin }); }
  }
  return chips;
}

// ─── real sources ───────────────────────────────────────────────────────────

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  let res: Response;
  try { res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) }); }
  catch { throw new Error('network'); }
  if (!res.ok) throw new Error(`http-${res.status}`);
  try { return await res.json(); } catch { throw new Error('unexpected-response'); }
}

const run = (cmd: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 5000 }, (err, out) => resolve(err ? null : out)));

/** The CLI keeps its own OAuth login (`qwencloud auth login`); no key passes through here.
 *  `env.PATH` must be the login shell's: the CLI is a node script installed by npm. */
function qwenPlan(bin: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve) => execFile(bin, ['subscription', 'tokenplan', 'status', '--format', 'json'], { env, timeout: 30_000 }, (err, out, errOut) => {
    // Signed out: exit 2 with `{ error: { code: 'AUTH_REQUIRED' } }`.
    if (err) return resolve(`${out}${errOut}`.includes('AUTH_REQUIRED') ? 'login' : null);
    try { resolve(JSON.parse(out)); } catch { resolve(null); }
  }));
}

/** The Claude Code OAuth access token: env override, then the macOS keychain item
 *  Claude Code itself writes, then its credentials file. Not refreshed here (a
 *  refresh rotates the token Claude Code holds) — an expired token waits for Claude Code to renew it. */
async function claudeToken(): Promise<string> {
  const env = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (env) return env;
  let raw: string | null = null;
  if (process.platform === 'darwin') raw = await run('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
  if (!raw) {
    const file = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '.credentials.json');
    try { raw = readFileSync(file, 'utf8'); } catch { raw = null; }
  }
  if (!raw) throw new Error('no-claude-login');
  try {
    const o = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } }).claudeAiOauth;
    if (typeof o?.accessToken !== 'string' || !o.accessToken) throw new Error('no-claude-login');
    if (typeof o.expiresAt === 'number' && o.expiresAt <= Date.now()) throw new Error('claude-login-expired');
    return o.accessToken;
  } catch (e) {
    throw new Error((e as Error).message.startsWith('claude') || (e as Error).message.startsWith('no-') ? (e as Error).message : 'no-claude-login');
  }
}

/** Codex's own interface: `codex app-server` over stdio, `initialize` + `account/rateLimits/read`.
 *  Reads the account's usage (what /status shows); no model request, no quota used. */
function codexLimits(bin: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let done = false;
    const p = spawn(bin, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'], env });
    const end = (err: Error | null, v?: unknown): void => {
      if (done) return; done = true; clearTimeout(timer); p.kill();
      err ? reject(err) : resolve(v);
    };
    const timer = setTimeout(() => end(new Error('codex-timeout')), 10_000);
    let buf = '';
    p.stdout.on('data', (d: Buffer) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try {
          const o = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
          if (o.id === 2) o.error ? end(new Error('codex-rpc-error')) : end(null, o.result);
        } catch { /* not a JSON line */ }
      }
    });
    p.on('error', () => end(new Error('codex-not-found')));
    p.on('exit', () => end(new Error('codex-exited')));
    const send = (o: unknown): void => { p.stdin.write(JSON.stringify(o) + '\n'); };
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'munder-quota', version: '1' } } });
    send({ method: 'initialized' });
    send({ id: 2, method: 'account/rateLimits/read' });
  });
}

/** Newest few Codex rollout files' tails (rate_limits ride on token_count events, so the tail suffices). */
function codexRollouts(): string[] {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  if (!existsSync(root)) return [];
  const files: { p: string; m: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[] = [];
    try { names = readdirSync(dir).sort().reverse(); } catch { return; }
    for (const n of names) {
      const p = join(dir, n);
      if (depth < 3) { if (files.length < 5) walk(p, depth + 1); }
      else if (n.endsWith('.jsonl')) { try { files.push({ p, m: statSync(p).mtimeMs }); } catch { /* gone */ } }
    }
  };
  walk(root, 0);
  return files.sort((a, b) => b.m - a.m).slice(0, 5).map(({ p }) => {
    const TAIL = 512 * 1024;
    let fd = -1;
    try {
      fd = openSync(p, 'r');
      const size = statSync(p).size, len = Math.min(size, TAIL), buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } catch { return ''; } finally { if (fd >= 0) closeSync(fd); }
  });
}

function deepseekKey(): string | null {
  const k = process.env.DEEPSEEK_API_KEY?.trim();
  return k || null;
}

function deepcodeSettings(): ReturnType<typeof parseDeepcodeSettings> {
  try { return parseDeepcodeSettings(readFileSync(join(homedir(), '.deepcode', 'settings.json'), 'utf8')); } catch { return null; }
}

/** ponytail: re-reads the whole month file each refresh; tail it if it ever grows large. */
function qwenUsage(dir: string, month: string): string | null {
  if (!existsSync(dir)) return null;
  const file = join(dir, 'usage', `token-usage-${month}.jsonl`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

export function realDeps(
  userDataDir: string, loginShellEnv: (name: string) => string | null,
  codex: { bin: string; env: NodeJS.ProcessEnv }, storedDeepseekKey: () => string | null, qwencloudBin: string
): QuotaDeps {
  const dayFile = join(userDataDir, 'provider-quota-day.json');
  return {
    now: Date.now,
    claudeUsage: async () => getJson('https://api.anthropic.com/api/oauth/usage', {
      authorization: `Bearer ${await claudeToken()}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json'
    }),
    codexLimits: () => codexLimits(codex.bin, codex.env),
    codexRollouts,
    deepseekBalance: async () => {
      const env = storedDeepseekKey() ?? deepseekKey() ?? loginShellEnv('DEEPSEEK_API_KEY');
      const dc = env ? null : deepcodeSettings();
      const key = env ?? dc?.key;
      if (!key) throw new Error('no-deepseek-key: configure the key in Settings → AI Engines or in deepcode');
      return getJson(`${dc?.base ?? 'https://api.deepseek.com'}/user/balance`, { authorization: `Bearer ${key}`, accept: 'application/json' });
    },
    qwenUsage: (month) => qwenUsage(
      process.env.QWEN_RUNTIME_DIR || loginShellEnv('QWEN_RUNTIME_DIR') || process.env.QWEN_HOME || loginShellEnv('QWEN_HOME') || join(homedir(), '.qwen'), month),
    qwenPlan: () => qwenPlan(qwencloudBin, codex.env),
    loadDay: () => { try { return JSON.parse(readFileSync(dayFile, 'utf8')); } catch { return null; } },
    saveDay: (v) => { try { writeFileSync(dayFile, JSON.stringify(v)); } catch { /* best effort */ } }
  };
}
