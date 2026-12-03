import * as Y from 'yjs';
import {
  Awareness,
  encodeAwarenessUpdate,
  applyAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import type { MonacoBinding } from 'y-monaco';
import type * as monaco from 'monaco-editor';

export type YjsChangeOrigin = 'sync' | 'remote' | 'local';

export interface YjsDocumentEntry {
  fileId: string;
  doc: Y.Doc;
  yText: Y.Text;
  undoManager: Y.UndoManager;
  awareness: Awareness;
  binding: MonacoBinding | null;
  destroyed?: boolean;
}

export interface YjsUserAwarenessState {
  user: {
    id: string;
    name: string;
    color: string;
  };
}

type LocalUpdateCallback = (fileId: string, update: Uint8Array) => void;
type AwarenessChangeCallback = (fileId: string, update: Uint8Array) => void;
type ContentChangeListener = (fileId: string, content: string, origin: YjsChangeOrigin) => void;

const CURSOR_COLORS = ['#818CF8', '#2DD4BF', '#FBBF24', '#F472B6', '#38BDF8', '#A3E635', '#FB923C', '#E879F9'];

export function pickCollaboratorColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return CURSOR_COLORS[Math.abs(hash) % CURSOR_COLORS.length];
}

export function getCollaboratorColor(userId: string, _allUserIds?: string[]): string {
  return pickCollaboratorColor(userId);
}

export function renderRemoteCursorStyles(awareness: Awareness, localClientId: number): string {
  const states = Array.from(awareness.getStates().entries());
  const localUserId = awareness.getLocalState()?.user?.id
    ? String(awareness.getLocalState()?.user?.id)
    : null;
  return states
    .filter(([clientId, state]) => clientId !== localClientId && state.user?.id)
    .map(([clientId, state]) => {
      const color = pickCollaboratorColor(String(state.user.id));
      const baseName = String(state.user.name || 'Collaborator').slice(0, 32);
      const displayName =
        localUserId && String(state.user.id) === localUserId
          ? `${baseName} (other tab)`
          : baseName;
      const label = JSON.stringify(displayName)
        .replace(/\u2028|\u2029/g, ' ');
      return `.yRemoteSelection-${clientId}{background-color:${color}40!important}` +
        `.yRemoteSelectionHead-${clientId}{border-left:3px solid ${color}!important;border-top:2px solid ${color}!important;border-bottom:2px solid ${color}!important}` +
        `.yRemoteSelectionHead-${clientId}::after{content:${label}!important;background-color:${color}!important;color:#08080c!important}`;
    })
    .join('\n');
}

export class YjsWorkspaceManager {
  private entries = new Map<string, YjsDocumentEntry>();
  private callbacks = new Map<
    string,
    { onLocalUpdate?: LocalUpdateCallback; onAwarenessChange?: AwarenessChangeCallback }
  >();
  private pendingRemoteUpdates = new Map<
    string,
    Array<{ update: Uint8Array; origin: 'sync' | 'remote' }>
  >();
  private pendingRemoteAwareness = new Map<string, Uint8Array[]>();
  private contentListener: ContentChangeListener | null = null;

  setContentListener(listener: ContentChangeListener | null): void {
    this.contentListener = listener;
  }

  private emitContentChange(fileId: string, yText: Y.Text, origin: YjsChangeOrigin): void {
    this.contentListener?.(fileId, yText.toString(), origin);
  }

  getOrCreateDoc(
    fileId: string,
    user: { id: string; name: string; color?: string },
    onLocalUpdate?: LocalUpdateCallback,
    onAwarenessChange?: AwarenessChangeCallback
  ): YjsDocumentEntry {
    this.callbacks.set(fileId, { onLocalUpdate, onAwarenessChange });

    const existing = this.entries.get(fileId);
    if (existing) {
      return existing;
    }

    const doc = new Y.Doc();
    const yText = doc.getText('monaco');
    const undoManager = new Y.UndoManager(yText, {
      trackedOrigins: new Set<unknown>([null, 'monaco', 'ai-apply', 'ai-insert']),
    });
    const awareness = new Awareness(doc);

    const color = user.color || pickCollaboratorColor(user.id);
    awareness.setLocalStateField('user', {
      id: user.id,
      name: user.name,
      color,
    });

    const entry: YjsDocumentEntry = {
      fileId,
      doc,
      yText,
      undoManager,
      awareness,
      binding: null,
      destroyed: false,
    };

    this.entries.set(fileId, entry);

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (entry.destroyed) return;
      const normalizedOrigin: YjsChangeOrigin =
        origin === 'sync' ? 'sync' : origin === 'remote' ? 'remote' : 'local';
      this.emitContentChange(fileId, yText, normalizedOrigin);

      if (normalizedOrigin === 'local') {
        this.callbacks.get(fileId)?.onLocalUpdate?.(fileId, update);
      }
    });

    awareness.on(
      'update',
      (
        {
          added,
          updated,
          removed,
        }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown
      ) => {
        if (entry.destroyed || origin === 'remote') return;
        const changed = added.concat(updated, removed);
        if (changed.length > 0) {
          this.callbacks
            .get(fileId)
            ?.onAwarenessChange?.(fileId, encodeAwarenessUpdate(awareness, changed));
        }
      }
    );

    // Flush any remote updates or awareness states received before local doc creation
    const bufferedUpdates = this.pendingRemoteUpdates.get(fileId);
    if (bufferedUpdates && bufferedUpdates.length > 0) {
      this.pendingRemoteUpdates.delete(fileId);
      for (const item of bufferedUpdates) {
        Y.applyUpdate(doc, item.update, item.origin);
      }
    }

    const bufferedAwareness = this.pendingRemoteAwareness.get(fileId);
    if (bufferedAwareness && bufferedAwareness.length > 0) {
      this.pendingRemoteAwareness.delete(fileId);
      for (const awBytes of bufferedAwareness) {
        applyAwarenessUpdate(awareness, awBytes, 'remote');
      }
    }

    return entry;
  }

  applyRemoteUpdate(
    fileId: string,
    update: Uint8Array,
    origin: 'sync' | 'remote' = 'remote'
  ): void {
    const entry = this.entries.get(fileId);
    if (!entry) {
      const queue = this.pendingRemoteUpdates.get(fileId) ?? [];
      queue.push({ update: new Uint8Array(update), origin });
      this.pendingRemoteUpdates.set(fileId, queue);
      return;
    }
    Y.applyUpdate(entry.doc, update, origin);
  }

  applyRemoteAwareness(fileId: string, update: Uint8Array): void {
    const entry = this.entries.get(fileId);
    if (!entry) {
      const queue = this.pendingRemoteAwareness.get(fileId) ?? [];
      queue.push(new Uint8Array(update));
      this.pendingRemoteAwareness.set(fileId, queue);
      return;
    }
    applyAwarenessUpdate(entry.awareness, update, 'remote');
  }

  replaceContent(fileId: string, nextContent: string, origin = 'ai-apply'): boolean {
    const entry = this.entries.get(fileId);
    if (!entry) return false;
    const current = entry.yText.toString();
    if (current === nextContent) return false;

    entry.undoManager.stopCapturing();
    entry.doc.transact(() => {
      if (entry.yText.length > 0) {
        entry.yText.delete(0, entry.yText.length);
      }
      if (nextContent.length > 0) {
        entry.yText.insert(0, nextContent);
      }
    }, origin);
    entry.undoManager.stopCapturing();
    return true;
  }

  insertText(fileId: string, offset: number, deleteCount: number, text: string, origin = 'ai-insert'): boolean {
    const entry = this.entries.get(fileId);
    if (!entry) return false;
    const clampedOffset = Math.max(0, Math.min(offset, entry.yText.length));
    const clampedDelete = Math.max(0, Math.min(deleteCount, entry.yText.length - clampedOffset));
    entry.undoManager.stopCapturing();
    entry.doc.transact(() => {
      if (clampedDelete > 0) {
        entry.yText.delete(clampedOffset, clampedDelete);
      }
      if (text.length > 0) {
        entry.yText.insert(clampedOffset, text);
      }
    }, origin);
    entry.undoManager.stopCapturing();
    return true;
  }

  undo(fileId: string): boolean {
    const entry = this.entries.get(fileId);
    if (!entry || !entry.undoManager.canUndo()) return false;
    entry.undoManager.undo();
    return true;
  }

  getContent(fileId: string): string | null {
    const entry = this.entries.get(fileId);
    if (!entry) return null;
    return entry.yText.toString();
  }

  encodeFullState(fileId: string): Uint8Array | null {
    const entry = this.entries.get(fileId);
    if (!entry) return null;
    return Y.encodeStateAsUpdate(entry.doc);
  }

  encodeStateVector(fileId: string): Uint8Array | null {
    const entry = this.entries.get(fileId);
    if (!entry) return null;
    return Y.encodeStateVector(entry.doc);
  }

  getDocIfLoaded(fileId: string): YjsDocumentEntry | undefined {
    return this.entries.get(fileId);
  }

  broadcastLocalAwareness(fileId: string): void {
    const entry = this.entries.get(fileId);
    if (!entry?.awareness.getLocalState()) return;
    this.callbacks.get(fileId)?.onAwarenessChange?.(
      fileId,
      encodeAwarenessUpdate(entry.awareness, [entry.doc.clientID])
    );
  }

  clearRemoteAwareness(fileId: string): void {
    this.pendingRemoteAwareness.delete(fileId);
    const entry = this.entries.get(fileId);
    if (!entry) return;
    const remoteClientIds = Array.from(entry.awareness.getStates().keys()).filter(
      (cid) => cid !== entry.doc.clientID
    );
    if (remoteClientIds.length > 0) {
      removeAwarenessStates(entry.awareness, remoteClientIds, 'remote');
    }
  }

  clearAllRemoteAwareness(): void {
    this.pendingRemoteAwareness.clear();
    for (const fileId of this.entries.keys()) {
      this.clearRemoteAwareness(fileId);
    }
  }

  clearPendingForFile(fileId: string): void {
    this.pendingRemoteUpdates.delete(fileId);
    this.pendingRemoteAwareness.delete(fileId);
  }

  clearAllPending(): void {
    this.pendingRemoteUpdates.clear();
    this.pendingRemoteAwareness.clear();
  }

  attachMonaco(
    fileId: string,
    editor: monaco.editor.IStandaloneCodeEditor,
    model: monaco.editor.ITextModel
  ): () => void {
    const entry = this.entries.get(fileId);
    if (!entry) return () => { };

    if (entry.binding) {
      entry.binding.destroy();
      entry.binding = null;
    }

    let cancelled = false;
    let activeBinding: MonacoBinding | null = null;
    const extraDisposables: monaco.IDisposable[] = [];
    const cursorStyles = document.createElement('style');
    cursorStyles.dataset.devsyncCursors = fileId;
    document.head.appendChild(cursorStyles);
    const refreshCursorStyles = () => {
      cursorStyles.textContent = renderRemoteCursorStyles(entry.awareness, entry.doc.clientID);
    };
    entry.awareness.on('change', refreshCursorStyles);
    refreshCursorStyles();

    void import('y-monaco').then(({ MonacoBinding: RuntimeMonacoBinding }) => {
      if (cancelled || this.entries.get(fileId) !== entry || model.isDisposed()) return;
      const mutableEditor = editor as unknown as {
        onDidChangeCursorSelection?: typeof editor.onDidChangeCursorSelection;
      };
      const origOnSel = mutableEditor.onDidChangeCursorSelection?.bind(editor);
      if (origOnSel) {
        mutableEditor.onDidChangeCursorSelection = ((listener) => {
          const d = origOnSel(listener);
          extraDisposables.push(d);
          return d;
        }) as typeof editor.onDidChangeCursorSelection;
      }
      try {
        activeBinding = new RuntimeMonacoBinding(
          entry.yText,
          model,
          new Set([editor]),
          entry.awareness
        );
      } finally {
        if (origOnSel) {
          mutableEditor.onDidChangeCursorSelection = origOnSel;
        }
      }
      entry.binding = activeBinding;
      const sel = editor.getSelection();
      if (sel) {
        let anchor = model.getOffsetAt(sel.getStartPosition?.() ?? { lineNumber: sel.startLineNumber, column: sel.startColumn });
        let head = model.getOffsetAt(sel.getEndPosition?.() ?? { lineNumber: sel.endLineNumber, column: sel.endColumn });
        if (typeof sel.getDirection === 'function' && sel.getDirection() === 1 /* RTL */) {
          const tmp = anchor;
          anchor = head;
          head = tmp;
        }
        entry.awareness.setLocalStateField('selection', {
          anchor: Y.createRelativePositionFromTypeIndex(entry.yText, anchor),
          head: Y.createRelativePositionFromTypeIndex(entry.yText, head),
        });
      } else {
        const position = editor.getPosition();
        if (position) {
          const offset = model.getOffsetAt(position);
          entry.awareness.setLocalStateField('selection', {
            anchor: Y.createRelativePositionFromTypeIndex(entry.yText, offset),
            head: Y.createRelativePositionFromTypeIndex(entry.yText, offset),
          });
        }
      }
      refreshCursorStyles();
      (
        activeBinding as unknown as { _rerenderDecorations?: () => void }
      )._rerenderDecorations?.();
      this.broadcastLocalAwareness(fileId);
    });

    return () => {
      cancelled = true;
      for (const d of extraDisposables) {
        d?.dispose();
      }
      extraDisposables.length = 0;
      cursorStyles.remove();
      if (!entry.destroyed) {
        try {
          entry.awareness.off('change', refreshCursorStyles);
          entry.awareness.setLocalStateField('selection', null);
        } catch {
          // Ignore if awareness already destroyed
        }
      }
      if (activeBinding && entry.binding === activeBinding) {
        try {
          const prevDecorations = (
            activeBinding as unknown as {
              _decorations?: Map<monaco.editor.IStandaloneCodeEditor, string[]>;
            }
          )._decorations?.get(editor);
          if (prevDecorations?.length && !model.isDisposed()) {
            editor.deltaDecorations(prevDecorations, []);
          }
          if (!entry.destroyed) {
            activeBinding.destroy();
          }
        } catch {
          // Ignore binding teardown errors on disposed models/docs
        }
        entry.binding = null;
      }
    };
  }

  destroyFile(fileId: string): void {
    this.pendingRemoteUpdates.delete(fileId);
    this.pendingRemoteAwareness.delete(fileId);
    this.callbacks.delete(fileId);
    const entry = this.entries.get(fileId);
    if (!entry) return;
    entry.destroyed = true;
    this.entries.delete(fileId);
    try {
      entry.binding?.destroy();
    } catch {
      // Ignore if model already disposed
    }
    entry.awareness.destroy();
    entry.doc.destroy();
  }

  destroyAll(): void {
    this.pendingRemoteUpdates.clear();
    this.pendingRemoteAwareness.clear();
    this.callbacks.clear();
    for (const fileId of Array.from(this.entries.keys())) {
      this.destroyFile(fileId);
    }
  }
}
