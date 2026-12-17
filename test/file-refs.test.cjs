'use strict';

// File references in agent text: what is a reference, where a relative one is looked up,
// and what gets run to open it. The text is hostile input.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { parsePathRef, terminalLinkSpans } = loadTs('src/shared/terminalPaths.ts');
const { resolveFileRef, editorCommand } = loadTs('src/main/fileRefs.ts');
const { remarkFileRefs, FILE_REF_PREFIX } = loadTs('src/renderer/src/markdown/remarkFileRefs.ts');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-file-refs-')));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const put = (rel) => {
  const p = path.join(base, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
  return p;
};
const agentFile = put('agent/app/head.phtml');
const hiveFile = put('home/hive/artifacts/LEGGIMI.md');
put('home/app/head.phtml');
const outside = put('secret.txt');
const bases = [path.join(base, 'agent'), path.join(base, 'home')];

test('parsePathRef reads lines, columns and file URLs, and refuses other schemes', () => {
  assert.deepEqual(parsePathRef('`src/a.ts:19`,'), { path: 'src/a.ts', line: 19 });
  assert.deepEqual(parsePathRef('src/a.ts:19:4'), { path: 'src/a.ts', line: 19, col: 4 });
  assert.deepEqual(parsePathRef('file:///tmp/a%20b.md#L7'), { path: '/tmp/a b.md', line: 7 });
  assert.deepEqual(parsePathRef('C:\\x\\a.ts:3'), { path: 'C:\\x\\a.ts', line: 3 });
  for (const bad of ['https://a.io/x.ts', 'javascript:alert(1)', 'file://otherhost/x.ts', 'file:///a%00.ts', '']) {
    assert.equal(parsePathRef(bad), null, bad);
  }
});

test('a terminal line underlines file URLs and keeps :line:col in the span', () => {
  const spans = terminalLinkSpans('see file:///tmp/a.md and src/x.ts:12:3 now');
  assert.deepEqual(spans.map((s) => s.raw), ['file:///tmp/a.md', 'src/x.ts:12:3']);
  assert.equal(spans[1].token, 'src/x.ts');
});

test('a relative reference is looked up in each base in order, and only an existing file resolves', async () => {
  const hit = await resolveFileRef('app/head.phtml:19', bases);
  assert.deepEqual([hit.path, hit.line, hit.root, hit.isFile], [agentFile, 19, bases[0], true]);
  assert.equal((await resolveFileRef('hive/artifacts/LEGGIMI.md', bases)).path, hiveFile);
  assert.equal(await resolveFileRef('app/missing.phtml', bases), null);
  assert.equal(await resolveFileRef('app/head.phtml', ['relative/base', 7, null]), null);
});

test('a relative reference cannot climb out of its base; an absolute one is taken as written', async () => {
  assert.equal(await resolveFileRef('../secret.txt', bases), null);
  const abs = await resolveFileRef(outside, bases);
  assert.deepEqual([abs.path, abs.root], [outside, base]);
  assert.equal((await resolveFileRef(`file://${agentFile}:2`, bases)).root, bases[0]);
});

test('the editor gets an argument list, never a shell string', () => {
  const p = '/w/a; rm -rf ~.ts';
  assert.deepEqual(editorCommand('vscode', p, 3, 2), { bin: 'code', args: ['-g', `${p}:3:2`] });
  assert.deepEqual(editorCommand('phpstorm', p, 3), { bin: 'phpstorm', args: ['--line', '3', p] });
  assert.deepEqual(editorCommand(undefined, p, 3, 1, 'darwin'), { bin: '/usr/bin/open', args: ['-t', p] });
  assert.equal(editorCommand('system', p, 3, 1, 'linux'), null);
  assert.deepEqual(editorCommand('vscode', p, '1; x', -1).args, ['-g', p]);
});

test('card markdown links references in prose and inline code, not commands or existing links', () => {
  const tree = { type: 'root', children: [{ type: 'paragraph', children: [
    { type: 'text', value: 'read hive/artifacts/LEGGIMI.md:3 now' },
    { type: 'inlineCode', value: 'app/head.phtml' },
    { type: 'inlineCode', value: 'cat app/head.phtml' },
    { type: 'link', url: 'u', children: [{ type: 'text', value: 'a/b.ts' }] }
  ] }] };
  remarkFileRefs()(tree);
  const urls = tree.children[0].children.filter((n) => n.type === 'link').map((n) => decodeURIComponent(n.url));
  assert.deepEqual(urls, [`${FILE_REF_PREFIX}hive/artifacts/LEGGIMI.md:3`, `${FILE_REF_PREFIX}app/head.phtml`, 'u']);
});
