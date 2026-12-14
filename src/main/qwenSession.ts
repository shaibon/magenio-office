import { readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

const CHAT_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** qwen-code's folder name for a project under `<runtime>/projects/`. */
const qwenProjectDir = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The id of the newest chat qwen-code recorded for `cwd` (`qwen --resume <id>`). Read from disk on
 *  every call: no hook tells us the id, and `/clear` starts a new one. */
export function latestQwenSession(cwd: string, runtimeDir: string): string | undefined {
  const roots = new Set<string>([cwd]);
  try { roots.add(realpathSync(cwd)); } catch { /* the folder may be gone */ }
  let best: { id: string; at: number } | undefined;
  for (const root of roots) {
    const dir = join(runtimeDir, 'projects', qwenProjectDir(root), 'chats');
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const m = CHAT_FILE.exec(n);
      if (!m) continue;
      try {
        const at = statSync(join(dir, n)).mtimeMs;
        if (!best || at > best.at) best = { id: m[1], at };
      } catch { /* vanished */ }
    }
  }
  return best?.id;
}

/** `latestQwenSession` for one agent: none when another qwen agent works in the same folder, because
 *  their chats cannot be told apart and resuming a colleague's is worse than staying awake. */
export function ownQwenSession(
  id: string, cwd: string,
  agents: { id: string; provider?: string; cwd?: string; archived?: boolean }[],
  runtimeDir: string
): string | undefined {
  const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
  const shared = agents.some((a) => a.id !== id && !a.archived && a.provider === 'qwen' && !!a.cwd && real(a.cwd) === real(cwd));
  return shared ? undefined : latestQwenSession(cwd, runtimeDir);
}
