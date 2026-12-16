/**
 * Provider plan-quota chips — pure model, parsers and thresholds.
 *
 * Framework-agnostic (no fs, no electron): main fetches, this file parses and
 * classifies, the renderer only ever receives the resulting `QuotaChip`s
 * (percentages, reset times, balances — never a token or key).
 *
 * Three chip kinds so any provider fits the same pill:
 *   - 'percent': subscription windows (Claude 5h/weekly, Codex primary/secondary)
 *   - 'balance': prepaid credit in a currency (DeepSeek)
 *   - 'tokens': tokens used this month, counted locally (Qwen fallback: no key-based
 *     quota API; with the official `qwencloud` CLI logged in, Qwen is a 'percent' chip)
 */

export type QuotaProvider = 'claude' | 'codex' | 'deepseek' | 'qwen';
export const QUOTA_PROVIDERS: readonly QuotaProvider[] = ['claude', 'codex', 'deepseek', 'qwen'];
export type QuotaLevel = 'green' | 'yellow' | 'red';

export interface QuotaWindow {
  /** Window length when the source says it (Codex), else implied by `id`. */
  windowMinutes: number | null;
  id: 'five_hour' | 'seven_day' | 'monthly' | 'primary' | 'secondary';
  usedPercent: number;
  /** Epoch ms, or null when unknown / already elapsed. */
  resetsAt: number | null;
}

export interface QuotaBalance {
  currency: string;
  total: number;
  granted: number;
  toppedUp: number;
}

export interface QuotaChip {
  provider: QuotaProvider;
  kind: 'percent' | 'balance' | 'tokens';
  /** False = show "n/d" with `reason` as the tooltip. Never carries secrets. */
  ok: boolean;
  reason?: string;
  windows?: QuotaWindow[];
  balances?: QuotaBalance[];
  /** DeepSeek: balance drop since the first reading of the local day, per currency. */
  spentToday?: Record<string, number>;
  /** Qwen fallback: what qwen-code recorded on this machine for the calendar month. */
  month?: QwenMonth;
  /** Qwen: the `qwencloud` CLI is installed but not signed in. */
  needsLogin?: boolean;
  /** Claude: the keychain token has expired and Claude Code will renew it; the values are the last good reading. */
  renewing?: boolean;
  /** Epoch ms of the reading. */
  fetchedAt: number;
}

export interface ProviderQuotaConfig {
  claude: boolean;
  codex: boolean;
  deepseek: boolean;
  qwen: boolean;
  /** Percent used at/above which a percent chip turns yellow / red. */
  yellow: number;
  red: number;
  /** Balance (in its own currency) BELOW which a balance chip turns yellow / red. */
  balanceYellow: number;
  balanceRed: number;
  refreshMinutes: number;
  /** Qwen local-count threshold, in millions of tokens (0 = unset: total only). */
  qwenMonthlyMTokens: number;
}

export const DEFAULT_PROVIDER_QUOTA: ProviderQuotaConfig = {
  claude: true, codex: true, deepseek: true, qwen: true,
  yellow: 70, red: 90, balanceYellow: 10, balanceRed: 2, refreshMinutes: 5, qwenMonthlyMTokens: 0
};

const num = (v: unknown, lo: number, hi: number, dflt: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : dflt;

/** Fills defaults and repairs impossible combinations (red must be above yellow
 *  for percent, below it for balance). Never throws. */
export function normalizeProviderQuota(raw: Partial<ProviderQuotaConfig> | undefined): ProviderQuotaConfig {
  const r = raw ?? {};
  const d = DEFAULT_PROVIDER_QUOTA;
  let yellow = num(r.yellow, 1, 100, d.yellow);
  let red = num(r.red, 1, 100, d.red);
  if (red <= yellow) { yellow = d.yellow; red = d.red; }
  let balanceYellow = num(r.balanceYellow, 0, 1e9, d.balanceYellow);
  let balanceRed = num(r.balanceRed, 0, 1e9, d.balanceRed);
  if (balanceRed >= balanceYellow) { balanceYellow = d.balanceYellow; balanceRed = d.balanceRed; }
  return {
    claude: r.claude !== false, codex: r.codex !== false, deepseek: r.deepseek !== false, qwen: r.qwen !== false,
    yellow, red, balanceYellow, balanceRed,
    refreshMinutes: Math.round(num(r.refreshMinutes, 1, 1440, d.refreshMinutes)),
    qwenMonthlyMTokens: num(r.qwenMonthlyMTokens, 0, 1e9, d.qwenMonthlyMTokens)
  };
}

export function percentLevel(usedPercent: number, cfg: Pick<ProviderQuotaConfig, 'yellow' | 'red'>): QuotaLevel {
  return usedPercent >= cfg.red ? 'red' : usedPercent >= cfg.yellow ? 'yellow' : 'green';
}

export function balanceLevel(total: number, cfg: Pick<ProviderQuotaConfig, 'balanceYellow' | 'balanceRed'>): QuotaLevel {
  return total < cfg.balanceRed ? 'red' : total < cfg.balanceYellow ? 'yellow' : 'green';
}

/** Worst level of a chip (green when n/d). */
export function chipLevel(chip: QuotaChip, cfg: ProviderQuotaConfig): QuotaLevel {
  if (!chip.ok) return 'green';
  if (chip.kind === 'tokens') return percentLevel(monthPercent(chip, cfg) ?? 0, cfg);
  if (chip.kind === 'balance') {
    const first = chip.balances?.[0];
    return first ? balanceLevel(first.total, cfg) : 'green';
  }
  const worst = Math.max(0, ...(chip.windows ?? []).map((w) => w.usedPercent));
  return percentLevel(worst, cfg);
}

const SYMBOLS: Record<string, string> = { CNY: '¥', USD: '$', EUR: '€' };

export function formatMoney(amount: number, currency: string): string {
  const c = currency.toUpperCase();
  const n = amount.toFixed(2);
  return SYMBOLS[c] ? `${SYMBOLS[c]}${n}` : `${c} ${n}`;
}

const NAMES: Record<QuotaProvider, string> = { claude: 'Claude', codex: 'Codex', deepseek: 'DeepSeek', qwen: 'Qwen' };

/** 940, "39k", "1.2M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  return n < 999_500 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`;
}

/** Local month count against the configured threshold; null when there is none. */
export function monthPercent(chip: QuotaChip, cfg?: Pick<ProviderQuotaConfig, 'qwenMonthlyMTokens'>): number | null {
  const limit = (cfg?.qwenMonthlyMTokens ?? 0) * 1e6;
  return chip.month && limit > 0 ? (chip.month.tokens / limit) * 100 : null;
}

/** The pill text: "Claude 62%", "DeepSeek ¥42.10", "Codex n/d". */
export function chipLabel(chip: QuotaChip, cfg?: ProviderQuotaConfig): string {
  const name = NAMES[chip.provider];
  if (!chip.ok) return `${name} n/d`;
  if (chip.kind === 'tokens') {
    if (!chip.month) return `${name} n/d`;
    // "~": a local estimate, never to be mistaken for the provider's own figure.
    const used = monthPercent(chip, cfg);
    return used === null ? `${name} ${formatTokens(chip.month.tokens)} tok` : `${name} ~${Math.round(used)}%`;
  }
  if (chip.kind === 'balance') {
    const b = chip.balances?.[0];
    return b ? `${name} ${formatMoney(b.total, b.currency)}` : `${name} n/d`;
  }
  const worst = Math.max(0, ...(chip.windows ?? []).map((w) => w.usedPercent));
  return `${name} ${Math.round(worst)}%`;
}

// ─── parsers ────────────────────────────────────────────────────────────────

const pct = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null;

function isoMs(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Claude Code's OAuth usage endpoint (the one behind /usage):
 *  `{ five_hour: {utilization, resets_at}, seven_day: {...}, ... }`, utilization in percent.
 *  Returns null when neither window is present. */
export function parseClaudeUsage(json: unknown, now = Date.now()): QuotaWindow[] | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as Record<string, unknown>;
  const out: QuotaWindow[] = [];
  for (const [key, id, minutes] of [['five_hour', 'five_hour', 300], ['seven_day', 'seven_day', 10080]] as const) {
    const w = o[key] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    const used = pct(w?.utilization);
    if (used === null) continue;
    const resetsAt = isoMs(w?.resets_at);
    out.push(elapsed({ id, windowMinutes: minutes, usedPercent: used, resetsAt }, now));
  }
  return out.length ? out : null;
}

/** A window whose reset time has passed has reset: report 0% rather than stale usage. */
function elapsed(w: QuotaWindow, now: number): QuotaWindow {
  return w.resetsAt !== null && w.resetsAt <= now ? { ...w, usedPercent: 0, resetsAt: null } : w;
}

/** Newest `rate_limits` event in a Codex rollout (JSONL text). Scans from the end;
 *  `primary`/`secondary` may each be null (a plan with a single window).
 *  `resets_at` is epoch seconds; older builds wrote `resets_in_seconds` relative to the line. */
export function parseCodexRollout(text: string, now = Date.now()): { windows: QuotaWindow[]; at: number } | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"rate_limits"')) continue;
    let ev: { timestamp?: unknown; payload?: { rate_limits?: unknown }; rate_limits?: unknown };
    try { ev = JSON.parse(line); } catch { continue; }
    const rl = (ev.payload?.rate_limits ?? ev.rate_limits) as Record<string, unknown> | null | undefined;
    if (!rl || typeof rl !== 'object') continue;
    const at = isoMs(ev.timestamp) ?? now;
    const windows: QuotaWindow[] = [];
    for (const id of ['primary', 'secondary'] as const) {
      const w = rl[id] as { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown; resets_in_seconds?: unknown } | null | undefined;
      const used = pct(w?.used_percent);
      if (used === null) continue;
      let resetsAt: number | null = null;
      if (typeof w?.resets_at === 'number') resetsAt = w.resets_at * 1000;
      else if (typeof w?.resets_in_seconds === 'number') resetsAt = at + w.resets_in_seconds * 1000;
      windows.push(elapsed({
        id, usedPercent: used, resetsAt,
        windowMinutes: typeof w?.window_minutes === 'number' ? w.window_minutes : null
      }, now));
    }
    if (windows.length) return { windows, at };
  }
  return null;
}

/** Codex app-server `account/rateLimits/read` result (the same data `/status` shows).
 *  Prefers the metered `codex` bucket; a window is skipped when null (Pro has weekly only).
 *  `resetsAt` is epoch seconds, `windowDurationMins` the real window — never assume primary = 5h. */
export function parseCodexRateLimits(result: unknown, now = Date.now()): QuotaWindow[] | null {
  const r = result as { rateLimits?: unknown; rateLimitsByLimitId?: Record<string, unknown> | null } | null;
  const snap = (r?.rateLimitsByLimitId?.codex ?? r?.rateLimits) as Record<string, unknown> | null | undefined;
  if (!snap || typeof snap !== 'object') return null;
  const out: QuotaWindow[] = [];
  for (const id of ['primary', 'secondary'] as const) {
    const w = snap[id] as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null | undefined;
    const used = pct(w?.usedPercent);
    if (used === null) continue;
    out.push(elapsed({
      id, usedPercent: used,
      windowMinutes: typeof w?.windowDurationMins === 'number' ? w.windowDurationMins : null,
      resetsAt: typeof w?.resetsAt === 'number' ? w.resetsAt * 1000 : null
    }, now));
  }
  return out.length ? out : null;
}

export interface QwenMonth {
  tokens: number;
  requests: number;
  /** Month-end total at the pace so far; null in the month's first day. */
  projected: number | null;
}

/** Model ids of the Token Plan Individual (docs.qwencloud.com/token-plan/personal/token-plan-personal-overview).
 *  ponytail: a copy of the published list; a new plan model is not counted until added here. */
const QWEN_PLAN_MODELS = new Set([
  'auto', 'decision-model', 'qwen4-max', 'qwen4-max-preview', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max',
  'qwen3.7-plus', 'qwen3.6-flash', 'glm-5.4', 'glm-5.3', 'glm-5.2', 'deepseek-v4-pro', 'deepseek-v4-pro-0813',
  'deepseek-v4-flash-0731', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214'
]);

/** qwen-code's `usage/token-usage-YYYY-MM.jsonl`, one line per model request:
 *  `{ localDate: 'YYYY-MM-DD', model, authType, totalTokens, … }`. Sums the plan models called
 *  over the OpenAI-compatible endpoint in the local month of `now` (0 when idle). `totalTokens`
 *  includes cached input. Null when the text has lines but none looks like a record. */
export function parseQwenUsage(text: string, now = Date.now()): QwenMonth | null {
  const d = new Date(now);
  const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  let tokens = 0, requests = 0, lines = 0, records = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines++;
    let r: { localDate?: unknown; totalTokens?: unknown; model?: unknown; authType?: unknown } | null;
    try { r = JSON.parse(line); } catch { continue; }
    const t = r?.totalTokens;
    if (typeof r?.localDate !== 'string' || typeof t !== 'number' || !Number.isFinite(t) || t < 0) continue;
    records++;
    if (!r.localDate.startsWith(month) || r.authType !== 'openai' || !QWEN_PLAN_MODELS.has(r.model as string)) continue;
    tokens += t;
    requests++;
  }
  if (lines && !records) return null;
  const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const elapsedMs = now - start;
  const projected = elapsedMs < 86_400_000 ? null
    : Math.round(tokens * (new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - start) / elapsedMs);
  return { tokens, requests, projected };
}

/** `qwencloud subscription tokenplan status --format json` (the official CLI, its own login):
 *  `{ individual: { tiers: [{ windowType, usedPct 0..100, resetAt ISO|null }] } }`.
 *  Null when there is no confirmed Credits window (no plan, or the CLI could not read it). */
export function parseQwenTokenPlan(json: unknown, now = Date.now()): QuotaWindow[] | null {
  const o = json as { individual?: { tiers?: unknown }; tiers?: unknown } | null;
  const tiers = o?.individual?.tiers ?? o?.tiers;
  if (!Array.isArray(tiers)) return null;
  const out: QuotaWindow[] = [];
  for (const t of tiers as ({ windowType?: unknown; usedPct?: unknown; resetAt?: unknown } | null)[]) {
    const used = pct(t?.usedPct);
    if (used === null) continue;
    const id = t?.windowType === 'weekly' ? 'seven_day' : t?.windowType === 'five_hour' ? 'five_hour' : 'monthly';
    out.push(elapsed({ id, windowMinutes: null, usedPercent: used, resetsAt: isoMs(t?.resetAt) }, now));
  }
  return out.length ? out : null;
}

/** `deepcode` CLI settings text (~/.deepcode/settings.json) → key + https base URL, or null
 *  for missing/broken JSON or a missing API_KEY. */
export function parseDeepcodeSettings(text: string | null): { key: string; base: string | null } | null {
  try {
    const e = (JSON.parse(text ?? '') as { env?: { API_KEY?: unknown; BASE_URL?: unknown } } | null)?.env;
    if (typeof e?.API_KEY !== 'string' || !e.API_KEY.trim()) return null;
    const url = typeof e.BASE_URL === 'string' ? e.BASE_URL.trim().replace(/\/+$/, '') : '';
    return { key: e.API_KEY.trim(), base: /^https:\/\/[^\s/]+$/.test(url) ? url : null };
  } catch { return null; }
}

/** A reading older than this is shown with its date instead of as current. */
export const QUOTA_STALE_MS = 6 * 3600_000;

/** GET https://api.deepseek.com/user/balance →
 *  `{ is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }`
 *  (amounts are decimal strings). Null when no usable balance row. */
export function parseDeepseekBalance(json: unknown): QuotaBalance[] | null {
  const infos = (json as { balance_infos?: unknown } | null)?.balance_infos;
  if (!Array.isArray(infos)) return null;
  const out: QuotaBalance[] = [];
  for (const r of infos) {
    const row = r as Record<string, unknown> | null;
    const total = Number(row?.total_balance);
    if (!row || typeof row.currency !== 'string' || !Number.isFinite(total)) continue;
    const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
    out.push({ currency: row.currency.toUpperCase(), total, granted: n(row.granted_balance), toppedUp: n(row.topped_up_balance) });
  }
  return out.length ? out : null;
}

/** Balance drop since the day's first reading, per currency (never negative: a top-up reads as 0). */
export function spentToday(first: Record<string, number>, current: readonly QuotaBalance[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of current) {
    if (typeof first[b.currency] === 'number') out[b.currency] = Math.max(0, +(first[b.currency] - b.total).toFixed(2));
  }
  return out;
}

/** "5h", "7d", "90m" — from the source's window length, or implied by the id. */
export function windowLabel(w: Pick<QuotaWindow, 'id' | 'windowMinutes'>): string {
  const m = w.windowMinutes ?? (w.id === 'five_hour' ? 300 : w.id === 'seven_day' ? 10080 : null);
  if (m === null) return w.id;
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440}d`;
  return m % 60 === 0 ? `${m / 60}h` : `${m}m`;
}
