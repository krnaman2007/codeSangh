import { useEffect, useMemo, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import {
  AlertCircle,
  Check,
  Columns2,
  Eye,
  FileCode2,
  Loader2,
  Lock,
  Save,
  X,
} from 'lucide-react';
import { aiApi } from '../api/ai.api';
import type { LanguageRegistryEntry } from '../api/types';
import { getLanguageMeta } from '../utils/fileTree';
import { buildSandboxedHtmlSrcDoc } from '../utils/htmlPreview';
import type { SupportedLanguage } from '../types/devsync';
import { Dialog, GlassButton } from './ui';

let monacoConfigured = false;

function ensureMonacoEnvironment() {
  if (monacoConfigured || typeof window === 'undefined') return;
  monacoConfigured = true;

  (
    self as unknown as {
      MonacoEnvironment?: { getWorker: (_moduleId: string, label: string) => Worker };
    }
  ).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === 'json') return new jsonWorker();
      if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
      if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
      if (label === 'typescript' || label === 'javascript') return new tsWorker();
      return new editorWorker();
    },
  };

  monaco.editor.defineTheme('devsync-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6E738D', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'A78BFA' },
      { token: 'string', foreground: '34D399' },
      { token: 'number', foreground: 'FBBF24' },
      { token: 'type', foreground: '60A5FA' },
    ],
    colors: {
      'editor.background': '#0B0B0F',
      'editor.foreground': '#F4F4F6',
      'editor.lineHighlightBackground': '#14141C',
      'editor.selectionBackground': '#5E5CE640',
      'editorLineNumber.foreground': '#5C5C6E',
      'editorLineNumber.activeForeground': '#9494A3',
      'editorGutter.background': '#0B0B0F',
      'editorCursor.foreground': '#F4F4F6',
      'editorIndentGuide.background1': '#1F1F28',
      'editorIndentGuide.activeBackground1': '#343446',
    },
  });
}

export type FileSaveState = 'saved' | 'dirty' | 'saving' | 'error';

export interface OpenEditorFile {
  id: string;
  name: string;
  path?: string;
  language: string;
  content: string;
  isLoading?: boolean;
  loadError?: string | null;
}

export interface MonacoModelBindingContext {
  editor: monaco.editor.IStandaloneCodeEditor;
  model: monaco.editor.ITextModel;
  fileId: string;
}

interface MonacoCodeEditorProps {
  projectId?: string;
  aiProjectEnabled?: boolean;
  suggestionDelayMs?: number;
  openFiles: OpenEditorFile[];
  activeFile: OpenEditorFile | null;
  languages: LanguageRegistryEntry[];
  canEditCode: boolean;
  saveStates: Record<string, FileSaveState>;
  onSelectTab: (fileId: string) => void;
  onCloseTab: (fileId: string, options?: { discard?: boolean }) => void;
  onChangeContent: (fileId: string, content: string) => void;
  onSaveFile?: (fileId: string) => Promise<void> | void;
  onChangeLanguage?: (fileId: string, language: string) => void;
  onModelAttached?: (ctx: MonacoModelBindingContext) => (() => void) | void;
  onGutterMouseDown?: (fileId: string, lineNumber: number) => void;
  onSelectionChange?: (
    selection: { fileId: string; startLine: number; endLine: number; text: string } | null
  ) => void;
  onRegisterEditorActions?: (
    actions: {
      applyContent: (fileId: string, nextContent: string) => boolean;
      insertAtCursor: (fileId: string, text: string) => boolean;
      undo: (fileId: string) => boolean;
      getCurrentLine: () => number | null;
      revealLine: (fileId: string, lineNumber: number) => boolean;
    } | null
  ) => void;
  previewAssetFiles?: Record<string, string | undefined>;
  breakpoints?: Array<
    number | { line: number; condition?: string | null; logMessage?: string | null; enabled?: boolean }
  >;
  activeDebugLine?: number | null;
  yjsManagedFileIds?: Set<string>;
  inlineSuggestionsEnabled?: boolean;
  liveConnected?: boolean;
  collaboratorsInFile?: Array<{ userId: string; name: string; color: string }>;
  lastRemoteEditor?: string | null;
}

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function sliceTailUtf8(text: string, maxBytes: number): string {
  if (!text) return '';
  let trimmed = text.slice(-maxBytes);
  if (!utf8Encoder) return trimmed;
  while (utf8Encoder.encode(trimmed).length > maxBytes && trimmed.length > 0) {
    trimmed = trimmed.slice(Math.ceil((trimmed.length - maxBytes / 2) / 4) || 1);
  }
  return trimmed;
}

function sliceHeadUtf8(text: string, maxBytes: number): string {
  if (!text) return '';
  let trimmed = text.slice(0, maxBytes);
  if (!utf8Encoder) return trimmed;
  while (utf8Encoder.encode(trimmed).length > maxBytes && trimmed.length > 0) {
    trimmed = trimmed.slice(0, trimmed.length - 1);
  }
  return trimmed;
}

function resolveMonacoLanguage(
  languageKey: string,
  languages: LanguageRegistryEntry[]
): string {
  const fromRegistry = languages.find((l) => l.key === languageKey);
  if (fromRegistry) return fromRegistry.monaco;
  if (languageKey === 'text') return 'plaintext';
  return languageKey || 'plaintext';
}

export function MonacoCodeEditor({
  projectId,
  aiProjectEnabled = true,
  suggestionDelayMs = 400,
  openFiles,
  activeFile,
  languages,
  canEditCode,
  saveStates,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveFile,
  onChangeLanguage,
  onModelAttached,
  onGutterMouseDown,
  onSelectionChange,
  onRegisterEditorActions,
  previewAssetFiles,
  breakpoints = [],
  activeDebugLine = null,
  yjsManagedFileIds,
  inlineSuggestionsEnabled = false,
  liveConnected = false,
  collaboratorsInFile = [],
  lastRemoteEditor = null,
}: MonacoCodeEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const suppressingChangeRef = useRef(false);
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const editorCleanupRef = useRef<(() => void) | null>(null);
  const modelAttachedCleanupRef = useRef<{ fileId: string; fn: () => void } | null>(null);
  const aiCompleteBackoffUntilRef = useRef<number>(0);

  const [cursorCoords, setCursorCoords] = useState({ line: 1, col: 1 });
  const [showHtmlPreview, setShowHtmlPreview] = useState(true);
  const [confirmCloseFileId, setConfirmCloseFileId] = useState<string | null>(null);

  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  const onChangeContentRef = useRef(onChangeContent);
  onChangeContentRef.current = onChangeContent;
  const onGutterMouseDownRef = useRef(onGutterMouseDown);
  onGutterMouseDownRef.current = onGutterMouseDown;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onRegisterEditorActionsRef = useRef(onRegisterEditorActions);
  onRegisterEditorActionsRef.current = onRegisterEditorActions;
  const yjsManagedRef = useRef(yjsManagedFileIds);
  yjsManagedRef.current = yjsManagedFileIds;

  const hasActiveFile = Boolean(activeFile);

  // Mount Monaco Editor once container exists (handles cold loads where activeFile starts null)
  useEffect(() => {
    if (editorRef.current || !containerRef.current) return;
    ensureMonacoEnvironment();

    const editor = monaco.editor.create(containerRef.current, {
      theme: 'devsync-dark',
      automaticLayout: true,
      minimap: { enabled: false },
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      lineHeight: 22,
      tabSize: 2,
      insertSpaces: true,
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      smoothScrolling: false,
      glyphMargin: true,
      padding: { top: 20, bottom: 12 },
      readOnly: !canEditCode,
      ariaLabel: 'Source code editor',
    });

    editorRef.current = editor;
    decorationsRef.current = editor.createDecorationsCollection([]);

    const cursorDisposable = editor.onDidChangeCursorPosition((e) => {
      setCursorCoords({
        line: e.position.lineNumber,
        col: e.position.column,
      });
    });

    const selectionDisposable = editor.onDidChangeCursorSelection?.((e) => {
      const current = activeFileRef.current;
      const model = editor.getModel();
      if (!current || !model || e.selection.isEmpty()) {
        onSelectionChangeRef.current?.(null);
        return;
      }
      onSelectionChangeRef.current?.({
        fileId: current.id,
        startLine: e.selection.startLineNumber,
        endLine: e.selection.endLineNumber,
        text: model.getValueInRange(e.selection),
      });
    });

    onRegisterEditorActionsRef.current?.({
      applyContent: (fileId, nextContent) => {
        const model = modelsRef.current.get(fileId);
        if (!model || editor.getModel() !== model) return false;
        editor.pushUndoStop();
        editor.executeEdits('ai-apply', [
          { range: model.getFullModelRange(), text: nextContent, forceMoveMarkers: true },
        ]);
        editor.pushUndoStop();
        return true;
      },
      insertAtCursor: (fileId, text) => {
        const model = modelsRef.current.get(fileId);
        if (!model || editor.getModel() !== model) return false;
        const sel = editor.getSelection();
        const pos = editor.getPosition() ?? { lineNumber: 1, column: 1 };
        const range = sel ?? new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column);
        editor.pushUndoStop();
        editor.executeEdits('ai-insert', [{ range, text, forceMoveMarkers: true }]);
        editor.pushUndoStop();
        return true;
      },
      undo: (fileId) => {
        const model = modelsRef.current.get(fileId);
        if (!model || editor.getModel() !== model) return false;
        editor.trigger('ai-panel', 'undo', null);
        return true;
      },
      getCurrentLine: () => editor.getPosition()?.lineNumber ?? null,
      revealLine: (fileId, lineNumber) => {
        const model = modelsRef.current.get(fileId);
        if (!model || editor.getModel() !== model) return false;
        const safeLine = Math.max(1, lineNumber);
        editor.revealLineInCenter(safeLine);
        editor.setPosition({ lineNumber: safeLine, column: 1 });
        editor.focus();
        return true;
      },
    });

    const contentDisposable = editor.onDidChangeModelContent(() => {
      if (suppressingChangeRef.current) return;
      const current = activeFileRef.current;
      const model = editor.getModel();
      if (!current || !model) return;
      if (yjsManagedRef.current?.has(current.id)) return;
      onChangeContentRef.current(current.id, model.getValue());
    });

    const mouseDisposable = editor.onMouseDown((e) => {
      const current = activeFileRef.current;
      if (!current) return;
      if (
        e.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
        e.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS
      ) {
        const line = e.target.position?.lineNumber;
        if (line && onGutterMouseDownRef.current) {
          onGutterMouseDownRef.current(current.id, line);
        }
      }
    });

    const disposables = [cursorDisposable, selectionDisposable, contentDisposable, mouseDisposable];
    editorCleanupRef.current = () => {
      if (modelAttachedCleanupRef.current) {
        modelAttachedCleanupRef.current.fn();
        modelAttachedCleanupRef.current = null;
      }
      onRegisterEditorActionsRef.current?.(null);
      for (const d of disposables) d?.dispose();
      if (editor.getModel()) {
        editor.setModel(null);
      }
      for (const model of modelsRef.current.values()) {
        if (!model.isDisposed()) {
          model.dispose();
        }
      }
      modelsRef.current.clear();
      editor.dispose();
      editorRef.current = null;
    };
  }, [hasActiveFile]);

  useEffect(() => {
    return () => {
      editorCleanupRef.current?.();
      editorCleanupRef.current = null;
    };
  }, []);

  // Sync readOnly & inline suggestions options when permissions or preferences change
  useEffect(() => {
    editorRef.current?.updateOptions({
      readOnly: !canEditCode,
      inlineSuggest: { enabled: inlineSuggestionsEnabled && aiProjectEnabled && canEditCode },
    });
  }, [canEditCode, inlineSuggestionsEnabled, aiProjectEnabled]);

  // Register real backend-powered inline ghost suggestions provider when enabled
  useEffect(() => {
    if (!projectId || !inlineSuggestionsEnabled || !aiProjectEnabled || !canEditCode) return;

    let activeAbort: AbortController | null = null;
    let debounceTimer: number | null = null;
    const delayMs = Math.max(200, Math.min(2000, suggestionDelayMs));

    const disposable = monaco.languages.registerInlineCompletionsProvider(
      ['javascript', 'typescript', 'python', 'java', 'cpp', 'html', 'css', 'plaintext'],
      {
        provideInlineCompletions(model, position, _context, token) {
          const currentFile = activeFileRef.current;
          if (!currentFile) return { items: [] };
          if (Date.now() < aiCompleteBackoffUntilRef.current) return { items: [] };

          // Skip if selection is non-empty or file has < 3 chars
          const selection = editorRef.current?.getSelection();
          if (selection && !selection.isEmpty()) return { items: [] };
          const fullValue = model.getValue();
          if (fullValue.trim().length < 3) return { items: [] };

          const offset = model.getOffsetAt(position);
          const prefix = sliceTailUtf8(fullValue.slice(0, offset), 4096);
          const suffix = sliceHeadUtf8(fullValue.slice(offset), 1024);
          const requestVersion = model.getVersionId();

          if (debounceTimer) window.clearTimeout(debounceTimer);
          activeAbort?.abort();

          return new Promise((resolve) => {
            const abortCtrl = new AbortController();
            activeAbort = abortCtrl;
            const cancelSub = token.onCancellationRequested(() => {
              if (debounceTimer) window.clearTimeout(debounceTimer);
              abortCtrl.abort();
              resolve({ items: [] });
            });

            debounceTimer = window.setTimeout(async () => {
              if (
                token.isCancellationRequested ||
                model.isDisposed() ||
                model.getVersionId() !== requestVersion
              ) {
                cancelSub.dispose();
                resolve({ items: [] });
                return;
              }
              try {
                const res = await aiApi.completeCode(
                  projectId,
                  {
                    fileId: currentFile.id,
                    language: currentFile.language,
                    prefix,
                    suffix,
                    cursor: { line: position.lineNumber, column: position.column },
                  },
                  abortCtrl.signal
                );
                if (
                  !res.suggestion?.text ||
                  token.isCancellationRequested ||
                  model.isDisposed() ||
                  model.getVersionId() !== requestVersion
                ) {
                  resolve({ items: [] });
                  return;
                }
                resolve({
                  items: [
                    {
                      insertText: res.suggestion.text,
                      range: new monaco.Range(
                        position.lineNumber,
                        position.column,
                        position.lineNumber,
                        position.column
                      ),
                    },
                  ],
                });
              } catch (err) {
                const status = (err as { status?: number } | null)?.status;
                if (status === 503 || status === 403 || status === 429) {
                  aiCompleteBackoffUntilRef.current = Date.now() + 60_000;
                }
                // Silent fallback: keep Monaco local completions only
                resolve({ items: [] });
              } finally {
                cancelSub.dispose();
              }
            }, delayMs);
          });
        },
        disposeInlineCompletions() { },
      }
    );

    return () => {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      activeAbort?.abort();
      disposable.dispose();
    };
  }, [projectId, inlineSuggestionsEnabled, aiProjectEnabled, canEditCode, suggestionDelayMs]);

  // Dispose models for closed tabs
  useEffect(() => {
    const openIds = new Set(openFiles.map((f) => f.id));
    for (const [id, model] of modelsRef.current.entries()) {
      if (!openIds.has(id)) {
        if (modelAttachedCleanupRef.current?.fileId === id) {
          modelAttachedCleanupRef.current.fn();
          modelAttachedCleanupRef.current = null;
        }
        if (editorRef.current?.getModel() === model) {
          editorRef.current.setModel(null);
        }
        if (!model.isDisposed()) {
          model.dispose();
        }
        modelsRef.current.delete(id);
      }
    }
  }, [openFiles]);

  // Keep the model current without detaching the Yjs binding on every keystroke.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activeFile) {
      editor?.setModel(null);
      return;
    }
    if (activeFile.isLoading) {
      return;
    }

    const monacoLang = resolveMonacoLanguage(activeFile.language, languages);
    let model = modelsRef.current.get(activeFile.id);

    if (!model) {
      const uri = monaco.Uri.parse(`inmemory://devsync/${activeFile.id}/${encodeURIComponent(activeFile.name)}`);
      model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(activeFile.content, monacoLang, uri);
      modelsRef.current.set(activeFile.id, model);
    } else {
      if (model.getLanguageId() !== monacoLang) {
        monaco.editor.setModelLanguage(model, monacoLang);
      }
      if (!yjsManagedFileIds?.has(activeFile.id) && model.getValue() !== activeFile.content) {
        suppressingChangeRef.current = true;
        model.setValue(activeFile.content);
        suppressingChangeRef.current = false;
      }
    }

    if (editor.getModel() !== model) {
      editor.setModel(model);
    }

  }, [
    activeFile?.id,
    activeFile?.language,
    activeFile?.content,
    activeFile?.isLoading,
    activeFile?.name,
    languages,
    yjsManagedFileIds,
  ]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activeFile || activeFile.isLoading) return;
    const model = modelsRef.current.get(activeFile.id);
    if (!model || editor.getModel() !== model) return;
    const cleanup = onModelAttached?.({ editor, model, fileId: activeFile.id });
    if (typeof cleanup === 'function') {
      modelAttachedCleanupRef.current = { fileId: activeFile.id, fn: cleanup };
    }
    return () => {
      if (modelAttachedCleanupRef.current?.fileId === activeFile.id) {
        modelAttachedCleanupRef.current.fn();
        modelAttachedCleanupRef.current = null;
      } else if (typeof cleanup === 'function') {
        cleanup();
      }
    };
  }, [activeFile?.id, activeFile?.isLoading, onModelAttached]);

  // Sync breakpoint & debug line decorations
  useEffect(() => {
    if (!decorationsRef.current || !activeFile) return;
    const nextDecorations: monaco.editor.IModelDeltaDecoration[] = breakpoints.map((bp) => {
      const item =
        typeof bp === 'number'
          ? { line: bp, condition: null, logMessage: null, enabled: true }
          : {
              line: bp.line,
              condition: bp.condition ?? null,
              logMessage: bp.logMessage ?? null,
              enabled: bp.enabled !== false,
            };

      const glyphClass = !item.enabled
        ? 'devsync-breakpoint-disabled-glyph'
        : item.logMessage
          ? 'devsync-breakpoint-logpoint-glyph'
          : item.condition
            ? 'devsync-breakpoint-conditional-glyph'
            : 'devsync-breakpoint-glyph';

      const hoverText = !item.enabled
        ? `Disabled breakpoint at line ${item.line}`
        : item.logMessage
          ? `Logpoint at line ${item.line}: ${item.logMessage}`
          : item.condition
            ? `Conditional breakpoint at line ${item.line}: ${item.condition}`
            : `Breakpoint at line ${item.line}`;

      return {
        range: new monaco.Range(item.line, 1, item.line, 1),
        options: {
          isWholeLine: false,
          glyphMarginClassName: glyphClass,
          glyphMarginHoverMessage: { value: hoverText },
        },
      };
    });

    if (activeDebugLine && activeDebugLine > 0) {
      nextDecorations.push({
        range: new monaco.Range(activeDebugLine, 1, activeDebugLine, 1),
        options: {
          isWholeLine: true,
          className: 'devsync-debug-active-line',
          glyphMarginClassName: 'devsync-debug-arrow-glyph',
        },
      });
    }

    decorationsRef.current.set(nextDecorations);
  }, [breakpoints, activeDebugLine, activeFile?.id]);

  const activeSaveState: FileSaveState = activeFile
    ? saveStates[activeFile.id] ?? 'saved'
    : 'saved';

  const activeLangMeta = useMemo(
    () => getLanguageMeta((activeFile?.language as SupportedLanguage) ?? 'javascript'),
    [activeFile?.language]
  );

  const isHtmlFile = activeFile?.language === 'html';
  const htmlPreviewResult =
    isHtmlFile && activeFile
      ? buildSandboxedHtmlSrcDoc(
        activeFile.content,
        activeFile.path || activeFile.name,
        previewAssetFiles ?? {}
      )
      : null;

  const requestCloseTab = (fileId: string) => {
    const state = saveStates[fileId];
    if (state === 'dirty' || state === 'error') {
      setConfirmCloseFileId(fileId);
      return;
    }
    onCloseTab(fileId);
  };

  if (!activeFile) {
    return (
      <div className="flex-1 bg-[var(--surface-base)] flex flex-col items-center justify-center p-8 text-center">
        <div className="w-11 h-11 rounded-xl bg-[var(--surface-elevated)] border border-[var(--border-hairline)] flex items-center justify-center mb-4">
          <FileCode2 className="w-5 h-5 text-[var(--text-muted)]" strokeWidth={1.5} />
        </div>
        <p className="text-[14px] font-medium text-[var(--text-primary)]">No file open</p>
        <p className="text-[12px] text-[var(--text-muted)] mt-1 max-w-xs">
          Select a file from the Explorer or create a new file with its programming language.
        </p>
      </div>
    );
  }

  return (
    <section
      aria-label="Code editor"
      className="flex-1 min-w-0 min-h-0 flex flex-col bg-[var(--surface-base)]"
    >
      {/* Read-only viewer banner */}
      {!canEditCode && (
        <div
          role="status"
          className="px-4 py-1.5 bg-[var(--state-warning-bg)] border-b border-[var(--state-warning-border)] flex items-center justify-between gap-3 text-[12px] text-[#fde047]"
        >
          <span className="inline-flex items-center gap-2">
            <Lock className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
            <span>
              <strong>Viewer Mode (Read-Only):</strong> You can inspect files and execution
              history, but editing, saving, and running code require Editor or Owner access.
            </span>
          </span>
        </div>
      )}

      {/* Multi-file Tab Bar */}
      <div
        role="tablist"
        aria-label="Open files"
        className="h-10 bg-[var(--surface-canvas)] border-b border-[var(--border-hairline)] flex items-center overflow-x-auto shrink-0"
      >
        {openFiles.map((file) => {
          const isCurrent = file.id === activeFile.id;
          const meta = getLanguageMeta(file.language as SupportedLanguage);
          const tabSaveState = saveStates[file.id] ?? 'saved';
          const isDirty = tabSaveState === 'dirty' || tabSaveState === 'error';

          return (
            <div
              key={file.id}
              role="tab"
              aria-selected={isCurrent}
              className={`group flex items-center gap-2 h-full px-3.5 border-r border-[var(--border-hairline)] text-[12px] font-mono transition-mechanical shrink-0 ${isCurrent
                  ? 'bg-[var(--surface-base)] text-[var(--text-primary)] border-t-2 border-t-[var(--accent-primary)]'
                  : 'bg-[var(--surface-canvas)] text-[var(--text-secondary)] hover:bg-[var(--surface-base)]/60 hover:text-[var(--text-primary)] border-t-2 border-t-transparent'
                }`}
            >
              <button
                type="button"
                onClick={() => onSelectTab(file.id)}
                className="flex items-center gap-2 h-full cursor-pointer whitespace-nowrap"
              >
                <span className="text-[10px] font-semibold" style={{ color: meta.color }}>
                  {meta.shortTag}
                </span>
                <span>{file.name}</span>
                {isDirty && (
                  <span
                    title="Unsaved changes"
                    aria-label="Unsaved changes"
                    className="w-2 h-2 rounded-full bg-[var(--state-warning)]"
                  />
                )}
              </button>
              <button
                type="button"
                onClick={() => requestCloseTab(file.id)}
                aria-label={`Close ${file.name}`}
                className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] transition-mechanical cursor-pointer"
              >
                <X className="w-3 h-3" strokeWidth={1.5} />
              </button>
            </div>
          );
        })}
      </div>

      {/* Editor Metadata & Save Status Strip */}
      <div className="h-8 px-4 bg-[var(--surface-base)] border-b border-[var(--border-hairline)] flex items-center justify-between gap-4 text-[11px] font-mono text-[var(--text-muted)] shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          {canEditCode && onChangeLanguage && languages.length > 0 ? (
            <select
              aria-label="Active file language"
              value={activeFile.language}
              onChange={(e) => onChangeLanguage(activeFile.id, e.target.value)}
              className="rounded bg-[var(--surface-elevated)] border border-[var(--border-hairline)] px-1.5 py-0.5 text-[11px] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
              style={{ color: activeLangMeta.color }}
            >
              {languages.map((lang) => (
                <option key={lang.key} value={lang.key}>
                  {lang.label} ({lang.ext})
                </option>
              ))}
            </select>
          ) : (
            <span style={{ color: activeLangMeta.color }} className="font-medium">
              {activeLangMeta.label}
            </span>
          )}
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">
            Ln {cursorCoords.line}, Col {cursorCoords.col}
          </span>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span
            role="status"
            aria-label={liveConnected ? `${collaboratorsInFile.length} other people viewing this file live` : 'Live cursors unavailable'}
            className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]"
          >
            <Eye className="w-3 h-3" strokeWidth={1.5} />
            <span className="hidden sm:inline">Live cursors: {liveConnected ? 'On' : 'Off'}</span>
            <span className="sm:hidden">{liveConnected ? 'Live' : 'Off'}</span>
            {liveConnected && <span>· {collaboratorsInFile.length} here</span>}
          </span>
          {liveConnected && collaboratorsInFile.slice(0, 3).map((collaborator) => (
            <span
              key={collaborator.userId}
              className="hidden sm:inline-flex items-center gap-1 truncate max-w-[100px]"
              title={`${collaborator.name} is viewing this file`}
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: collaborator.color }} />
              <span className="truncate" style={{ color: collaborator.color }}>{collaborator.name}</span>
            </span>
          ))}
          {liveConnected && lastRemoteEditor && (
            <span className="hidden md:inline truncate max-w-[150px] text-[#a5b4fc]" title={`${lastRemoteEditor} edited this file`}>
              {lastRemoteEditor} editing
            </span>
          )}
          {isHtmlFile && (
            <button
              type="button"
              onClick={() => setShowHtmlPreview((prev) => !prev)}
              aria-pressed={showHtmlPreview}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--surface-elevated)] border border-[var(--border-hairline)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {showHtmlPreview ? (
                <Columns2 className="w-3 h-3" strokeWidth={1.5} />
              ) : (
                <Eye className="w-3 h-3" strokeWidth={1.5} />
              )}
              <span>{showHtmlPreview ? 'Hide Preview' : 'HTML Preview'}</span>
            </button>
          )}

          {canEditCode ? (
            <div className="flex items-center gap-2">
              {activeSaveState === 'saving' && (
                <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                  <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.75} />
                  <span>Saving…</span>
                </span>
              )}
              {activeSaveState === 'dirty' && (
                <span className="inline-flex items-center gap-1 text-[#fde047]">
                  <span>Unsaved</span>
                </span>
              )}
              {activeSaveState === 'error' && (
                <span className="inline-flex items-center gap-1 text-[#fca5a5]">
                  <AlertCircle className="w-3 h-3" strokeWidth={1.75} />
                  <span>Save failed</span>
                </span>
              )}
              {activeSaveState === 'saved' && (
                <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                  <Check className="w-3 h-3 text-[var(--state-success)]" strokeWidth={1.75} />
                  <span>Saved</span>
                </span>
              )}
              {onSaveFile && (activeSaveState === 'dirty' || activeSaveState === 'error') && (
                <button
                  type="button"
                  onClick={() => onSaveFile(activeFile.id)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--accent-soft)] text-[#c7d2fe] hover:bg-[var(--accent-primary)]/30 cursor-pointer"
                >
                  <Save className="w-3 h-3" strokeWidth={1.5} />
                  <span>Save</span>
                </button>
              )}
            </div>
          ) : (
            <span className="inline-flex items-center gap-1 text-[#fde047]">
              <Lock className="w-3 h-3" strokeWidth={1.5} />
              <span>Read-Only</span>
            </span>
          )}
        </div>
      </div>

      {/* Editor + Optional HTML Split Preview */}
      <div className="flex-1 min-h-0 flex overflow-hidden bg-[var(--surface-base)] relative">
        <div
          ref={containerRef}
          className={`${isHtmlFile && showHtmlPreview ? 'w-1/2 border-r border-[var(--border-hairline)]' : 'w-full'} h-full min-w-0`}
        />

        {activeFile.isLoading && (
          <div className="absolute inset-0 bg-[var(--surface-base)]/90 flex items-center justify-center gap-2 text-[13px] font-mono text-[var(--text-secondary)]">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading {activeFile.name}…</span>
          </div>
        )}

        {activeFile.loadError && (
          <div className="absolute inset-0 bg-[var(--surface-base)] flex flex-col items-center justify-center p-6 text-center">
            <AlertCircle className="w-6 h-6 text-[var(--state-danger)] mb-2" />
            <p className="text-[13px] text-[var(--text-primary)]">{activeFile.loadError}</p>
          </div>
        )}

        {isHtmlFile && showHtmlPreview && !activeFile.isLoading && !activeFile.loadError && htmlPreviewResult && (
          <div className="w-1/2 h-full flex flex-col bg-white">
            <div className="h-7 px-3 bg-[var(--surface-elevated)] border-b border-[var(--border-hairline)] flex items-center justify-between text-[11px] font-mono text-[var(--text-secondary)]">
              <span>Sandboxed HTML Preview</span>
              <span>
                {htmlPreviewResult.inlinedCount > 0
                  ? `${htmlPreviewResult.inlinedCount} asset(s) linked`
                  : activeFile.name}
              </span>
            </div>
            <iframe
              title={`HTML preview for ${activeFile.name}`}
              sandbox="allow-scripts"
              srcDoc={htmlPreviewResult.srcDoc}
              className="flex-1 w-full bg-white border-0"
            />
          </div>
        )}
      </div>

      {/* Unsaved Tab Close Confirmation */}
      <Dialog
        open={Boolean(confirmCloseFileId)}
        onClose={() => setConfirmCloseFileId(null)}
        title="Discard unsaved changes?"
        description="This file has edits that have not been saved to the server yet."
        maxWidthClass="max-w-[400px]"
      >
        <div className="flex items-center justify-end gap-2 pt-3">
          <GlassButton variant="ghost" autoFocus onClick={() => setConfirmCloseFileId(null)}>
            Keep Open
          </GlassButton>
          {onSaveFile && confirmCloseFileId && (
            <GlassButton
              variant="primary"
              onClick={async () => {
                const targetId = confirmCloseFileId;
                await onSaveFile(targetId);
                onCloseTab(targetId);
                setConfirmCloseFileId(null);
              }}
            >
              Save &amp; Close
            </GlassButton>
          )}
          <GlassButton
            variant="danger"
            onClick={() => {
              if (confirmCloseFileId) onCloseTab(confirmCloseFileId, { discard: true });
              setConfirmCloseFileId(null);
            }}
          >
            Discard
          </GlassButton>
        </div>
      </Dialog>
    </section>
  );
}
