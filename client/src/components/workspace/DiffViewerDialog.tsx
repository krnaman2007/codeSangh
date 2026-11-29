import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import type { ApiGitDiffResult } from '../../api/git.api';
import { Dialog, GlassButton } from '../ui';

const DIFF_LANG_MAP: Record<string, string> = {
  javascript: 'javascript',
  typescript: 'typescript',
  python: 'python',
  java: 'java',
  cpp: 'cpp',
  c: 'c',
  html: 'html',
  css: 'css',
  json: 'json',
  markdown: 'markdown',
  text: 'plaintext',
};

let diffThemeDefined = false;

interface MonacoDiffSurfaceProps {
  original: string;
  modified: string;
  language?: string;
  sideBySide?: boolean;
  heightClass?: string;
  testId?: string;
  ariaLabel?: string;
}

export function MonacoDiffSurface({
  original,
  modified,
  language = 'text',
  sideBySide = true,
  heightClass = 'h-[58vh] min-h-[340px]',
  testId = 'monaco-diff-container',
  ariaLabel = 'Monaco diff viewer',
}: MonacoDiffSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    if (!diffThemeDefined) {
      try {
        monaco.editor.defineTheme('devsync-dark', {
          base: 'vs-dark',
          inherit: true,
          rules: [],
          colors: {
            'editor.background': '#0d1017',
            'editor.lineHighlightBackground': '#171923',
            'diffEditor.insertedTextBackground': '#22c55e24',
            'diffEditor.removedTextBackground': '#ef444424',
          },
        });
        diffThemeDefined = true;
      } catch {
        // Already defined or mocked
      }
    }

    const lang = DIFF_LANG_MAP[language] ?? 'plaintext';
    const originalModel = monaco.editor.createModel(original || '', lang);
    const modifiedModel = monaco.editor.createModel(modified || '', lang);
    const diffEditor = monaco.editor.createDiffEditor(containerRef.current, {
      readOnly: true,
      renderSideBySide: sideBySide,
      theme: 'devsync-dark',
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 12,
      lineNumbers: 'on',
      renderOverviewRuler: false,
    });
    diffEditor.setModel({ original: originalModel, modified: modifiedModel });

    return () => {
      try {
        diffEditor.dispose();
        originalModel.dispose();
        modifiedModel.dispose();
      } catch {
        // Ignore cleanup errors
      }
    };
  }, [original, modified, language, sideBySide]);

  return (
    <div
      ref={containerRef}
      data-testid={testId}
      aria-label={ariaLabel}
      className={`${heightClass} w-full rounded-lg border border-[var(--border-hairline)] bg-[#0d1017] overflow-hidden`}
    />
  );
}

interface DiffViewerDialogProps {
  diff: ApiGitDiffResult | null;
  contextLabel?: string;
  onClose: () => void;
}

export function DiffViewerDialog({ diff, contextLabel, onClose }: DiffViewerDialogProps) {
  const [sideBySide, setSideBySide] = useState(true);

  return (
    <Dialog
      open={Boolean(diff)}
      onClose={onClose}
      title={`Diff: ${diff?.path ?? ''}`}
      description={contextLabel || `Base vs Current (${diff?.language ?? 'text'})`}
      maxWidthClass="max-w-[960px]"
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
          <div className="flex items-center gap-3 font-mono">
            <span className="text-[#fca5a5]">Original</span>
            <span>→</span>
            <span className="text-[#86efac]">Modified</span>
          </div>
          <GlassButton size="sm" variant="ghost" onClick={() => setSideBySide((v) => !v)}>
            {sideBySide ? 'Inline View' : 'Side-by-Side View'}
          </GlassButton>
        </div>

        {diff && (
          <MonacoDiffSurface
            original={diff.original}
            modified={diff.modified}
            language={diff.language}
            sideBySide={sideBySide}
            ariaLabel={`Monaco diff for ${diff.path}`}
          />
        )}
      </div>
    </Dialog>
  );
}
