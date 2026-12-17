/**
 * Turn file references in card markdown (prose and `inline code`) into links whose
 * target is `#cth-file:<ref>`. A fragment URL passes react-markdown's sanitiser and
 * goes nowhere by itself; the preview decides what it opens, and only if it exists.
 */
import { isPathToken, stripPathToken, terminalLinkSpans } from '../../../shared/terminalPaths';

export const FILE_REF_PREFIX = '#cth-file:';

interface Node { type: string; value?: string; url?: string; children?: Node[] }

const link = (ref: string, child: Node): Node =>
  ({ type: 'link', url: FILE_REF_PREFIX + encodeURIComponent(ref), children: [child] });

/** `value` cut into plain stretches and file references, as markdown nodes. */
function split(value: string): Node[] {
  const out: Node[] = [];
  let done = 0;
  for (const s of terminalLinkSpans(value)) {
    if (s.kind !== 'path' || !isPathToken(stripPathToken(s.raw))) continue;
    if (s.start > done) out.push({ type: 'text', value: value.slice(done, s.start) });
    out.push(link(s.raw, { type: 'text', value: s.raw }));
    done = s.end;
  }
  if (done < value.length) out.push({ type: 'text', value: value.slice(done) });
  return out;
}

function walk(node: Node): void {
  if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text') return split(child.value ?? '');
    if (child.type === 'inlineCode') {
      const v = (child.value ?? '').trim();
      // The whole span is one reference; a command line with a path in it stays code.
      return !/\s/.test(v) && isPathToken(stripPathToken(v)) ? [link(v, child)] : [child];
    }
    walk(child);
    return [child];
  });
}

export function remarkFileRefs() {
  return (tree: Node): void => walk(tree);
}
