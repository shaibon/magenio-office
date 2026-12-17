import { useEffect, useRef } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import { setupMonaco, CTH_MONACO_THEME, languageForPath } from './monaco';

// Pin @monaco-editor/react to the bundled monaco + register themes at module load,
// before any <Editor/> mounts (avoids a CDN fetch / unthemed first paint).
setupMonaco();

export interface MonacoEditorProps {
  /** File path — drives syntax language only. */
  path: string;
  value: string;
  onChange: (value: string) => void;
  /** Invoked on Cmd/Ctrl+S while the editor has focus. */
  onSave?: () => void;
  readOnly?: boolean;
  /** Put the cursor here and scroll to it. A new object jumps again. */
  reveal?: { line: number; col?: number };
}

export function MonacoEditor({ path, value, onChange, onSave, readOnly, reveal }: MonacoEditorProps) {
  // Keep the latest onSave in a ref so the editor command (bound once at mount)
  // always calls the current handler without rebinding.
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  const jump = () => {
    const at = revealRef.current;
    if (!at || !editorRef.current) return;
    editorRef.current.setPosition({ lineNumber: at.line, column: at.col ?? 1 });
    editorRef.current.revealLineInCenter(at.line);
    editorRef.current.focus();
  };
  useEffect(jump, [reveal]);

  const handleMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    jump();
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      onSaveRef.current?.();
    });
  };

  return (
    <Editor
      theme={CTH_MONACO_THEME}
      language={languageForPath(path)}
      value={value}
      onChange={(v) => onChange(v ?? '')}
      onMount={handleMount}
      loading={<div style={{ padding: 12, color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-ui)' }}>loading editor…</div>}
      options={{
        readOnly,
        fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
        fontSize: 12,
        lineHeight: 20,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        renderWhitespace: 'selection',
        tabSize: 2,
        wordWrap: 'off',
        smoothScrolling: true,
        cursorBlinking: 'smooth',
        padding: { top: 8, bottom: 8 }
      }}
    />
  );
}
