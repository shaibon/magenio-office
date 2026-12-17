/** What a click on a resolved file reference does, shared by the terminal and the
 *  card text. A text file opens in Munder's editor, or with `external` in the
 *  configured editor; anything else is only revealed in the file browser. */
import type { PathAction } from '@shared/terminalPaths';

export interface FileRefHit { path: string; line?: number; col?: number; isFile: boolean; root: string }

interface StoreShape {
  getState: () => {
    openFileInIde: (absPath: string, at?: { line?: number; col?: number; root?: string }) => void;
  };
}
// Loaded lazily for the same reason terminalPool does: the node test harness has no zustand/react.
let store: StoreShape | null = null;
void import('@/store/store')
  .then((m) => { store = (m as unknown as { useStore: StoreShape }).useStore; })
  .catch(() => { /* tests */ });

export function openFileRef(hit: FileRefHit, action: PathAction, external: boolean): void {
  if (action === 'reveal' || !hit.isFile) {
    void window.cth.revealPath(hit.path).catch(() => { /* file browser refused */ });
  } else if (external) {
    void window.cth.openInEditor(hit.path, hit.line, hit.col).catch(() => { /* opener refused */ });
  } else {
    store?.getState().openFileInIde(hit.path, hit);
  }
}
