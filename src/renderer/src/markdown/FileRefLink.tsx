import { useEffect, useState, type ReactNode } from 'react';
import { classifyPathToken, stripPathToken, terminalLinkSpans, isPathToken } from '@shared/terminalPaths';
import { openFileRef, type FileRefHit } from '@/components/openFileRef';

/** A file reference in card text: a link once the file is known to exist, otherwise
 *  just the text. `bases` is a newline-separated list of folders to try first.
 *  Click opens Munder's editor; ⌘/⇧-click opens the external one. */
export function FileRefLink({ refText, bases, children }: { refText: string; bases?: string; children: ReactNode }) {
  const [hit, setHit] = useState<FileRefHit | null>(null);
  useEffect(() => {
    let alive = true;
    setHit(null);
    void window.cth.resolveFileRef(refText, bases ? bases.split('\n') : [])
      .then((h) => { if (alive) setHit(h); })
      .catch(() => { /* stays plain text */ });
    return () => { alive = false; };
  }, [refText, bases]);
  if (!hit) return <>{children}</>;
  return (
    <a
      href="#"
      title={hit.path}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        openFileRef(hit, classifyPathToken(hit.path), e.shiftKey || e.metaKey || e.ctrlKey);
      }}
      style={{ cursor: 'pointer', textDecoration: 'underline' }}
    >
      {children}
    </a>
  );
}

/** Plain (non-markdown) card text with its file references linked. */
export function FileRefText({ text, bases }: { text: string; bases?: string }) {
  const out: ReactNode[] = [];
  let done = 0;
  for (const s of terminalLinkSpans(text)) {
    if (s.kind !== 'path' || !isPathToken(stripPathToken(s.raw))) continue;
    out.push(text.slice(done, s.start));
    out.push(<FileRefLink key={s.start} refText={s.raw} bases={bases}>{s.raw}</FileRefLink>);
    done = s.end;
  }
  out.push(text.slice(done));
  return <>{out}</>;
}
