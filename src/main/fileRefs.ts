/**
 * Turn a file reference from agent text into a file on disk, and into the command
 * that opens it in an external editor. The reference is hostile input: nothing
 * here runs it, and a relative one may not climb out of the folder it was found in.
 */
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { expandTilde } from './fs';
import { parsePathRef } from '../shared/terminalPaths';

export interface FileRefHit {
  path: string;
  line?: number;
  col?: number;
  isFile: boolean;
  /** The workspace to show it in: the base it was found under, else its folder. */
  root: string;
}

export type ExternalEditor = 'system' | 'vscode' | 'phpstorm';

/** `bases` are tried in order; the first one holding the file wins. */
export async function resolveFileRef(raw: string, bases: readonly unknown[]): Promise<FileRefHit | null> {
  const ref = parsePathRef(raw);
  if (!ref) return null;
  const roots = [...new Set(bases
    .filter((b): b is string => typeof b === 'string' && !b.includes('\0'))
    .map((b) => expandTilde(b))
    .filter((b) => isAbsolute(b))
    .map((b) => resolve(b)))];
  const inside = (root: string, p: string) => p.startsWith(root.endsWith(sep) ? root : root + sep);
  const hit = async (path: string, root: string): Promise<FileRefHit | null> => {
    try {
      const s = await stat(path);
      return { path, line: ref.line, col: ref.col, isFile: s.isFile(), root };
    } catch { return null; }
  };
  const p = expandTilde(ref.path);
  if (isAbsolute(p)) {
    const abs = resolve(p);
    return hit(abs, roots.find((r) => inside(r, abs)) ?? dirname(abs));
  }
  for (const root of roots) {
    const abs = resolve(root, p);
    if (!inside(root, abs)) continue;
    const found = await hit(abs, root);
    if (found) return found;
  }
  return null;
}

/** argv for the configured editor, or null when this platform has no safe way to
 *  open a text file (the caller reveals it instead). `path` is absolute, so it
 *  can never be read as a flag. */
export function editorCommand(
  editor: unknown, path: string, line?: number, col?: number, platform: NodeJS.Platform = process.platform
): { bin: string; args: string[] } | null {
  const l = Number.isInteger(line) && (line as number) > 0 ? line as number : undefined;
  const c = l && Number.isInteger(col) && (col as number) > 0 ? col as number : undefined;
  if (editor === 'vscode') return { bin: 'code', args: ['-g', [path, l, c].filter(Boolean).join(':')] };
  if (editor === 'phpstorm') {
    return { bin: 'phpstorm', args: [...(l ? ['--line', String(l)] : []), ...(c ? ['--column', String(c)] : []), path] };
  }
  // `open -t` is "the default TEXT editor": it never runs the file.
  return platform === 'darwin' ? { bin: '/usr/bin/open', args: ['-t', path] } : null;
}
