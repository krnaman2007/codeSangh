import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';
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

export function pickCollaboratorColor(userId: string): string {
  const palette = ['#818CF8', '#2DD4BF', '#FBBF24', '#F472B6', '#38BDF8', '#C4B5FD'];
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return palette[Math.abs(hash) % palette.length];
}

const CURSOR_COLORS = ['#818CF8', '#2DD4BF', '#FBBF24', '#F472B6', '#38BDF8', '#A3E635', '#FB923C', '#E879F9'];

export function getCollaboratorColor(userId: string, allUserIds: string[]): string {
  const index = Array.from(new Set(allUserIds)).sort().indexOf(userId);
  return CURSOR_COLORS[(index < 0 ? 0 : index) % CURSOR_COLORS.length];
}

export function renderRemoteCursorStyles(awareness: Awareness, localClientId: number): string {
  const states = Array.from(awareness.getStates().entries());
  const userIds = states.map(([, state]) => String(state.user?.id || '')).filter(Boolean);
  return states
    .filter(([clientId, state]) => clientId !== localClientId && state.user?.id)
    .map(([clientId, state]) => {
      const color = getCollaboratorColor(String(state.user.id), userIds);
      const label = JSON.stringify(String(state.user.name || 'Collaborator').slice(0, 32))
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

    doc.on('update', (update: Uint8Array, origin: unknown) => {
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
        if (origin === 'remote') return;
        const changed = added.concat(updated, removed);
        if (changed.length > 0) {
          this.callbacks
            .get(fileId)
            ?.onAwarenessChange?.(fileId, encodeAwarenessUpdate(awareness, changed));
        }
      }
    );

    const entry: YjsDocumentEntry = {
      fileId,
      doc,
      yText,
      undoManager,
      awareness,
      binding: null,
    };

    this.entries.set(fileId, entry);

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

  broadcastLocalAwareness(fileId: string): void {
    const entry = this.entries.get(fileId);
    if (!entry?.awareness.getLocalState()) return;
    this.callbacks.get(fileId)?.onAwarenessChange?.(
      fileId,
      encodeAwarenessUpdate(entry.awareness, [entry.doc.clientID])
    );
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
    const cursorStyles = document.createElement('style');
    cursorStyles.dataset.devsyncCursors = fileId;
    document.head.appendChild(cursorStyles);
    const refreshCursorStyles = () => {
      cursorStyles.textContent = renderRemoteCursorStyles(entry.awareness, entry.doc.clientID);
    };
    entry.awareness.on('change', refreshCursorStyles);
    refreshCursorStyles();
    const cursorStyles = document.createElement('style');
    cursorStyles.dataset.devsyncCursors = fileId;
    document.head.appendChild(cursorStyles);
    const refreshCursorStyles = () => {
      cursorStyles.textContent = renderRemoteCursorStyles(entry.awareness, entry.doc.clientID);
    };
    entry.awareness.on('change', refreshCursorStyles);
    refreshCursorStyles();

    void import('y-monaco').then(({ MonacoBinding: RuntimeMonacoBinding }) => {
      if (cancelled || this.entries.get(fileId) !== entry) return;
      activeBinding = new RuntimeMonacoBinding(
        entry.yText,
        model,
        new Set([editor]),
        entry.awareness
      );
      entry.binding = activeBinding;
      const position = editor.getPosition();
      if (position) {
        const offset = model.getOffsetAt(position);
        entry.awareness.setLocalStateField('selection', {
          anchor: Y.createRelativePositionFromTypeIndex(entry.yText, offset),
          head: Y.createRelativePositionFromTypeIndex(entry.yText, offset),
        });
      }
      this.broadcastLocalAwareness(fileId);
      const position = editor.getPosition();
      if (position) {
        const offset = model.getOffsetAt(position);
        entry.awareness.setLocalStateField('selection', {
          anchor: Y.createRelativePositionFromTypeIndex(entry.yText, offset),
          head: Y.createRelativePositionFromTypeIndex(entry.yText, offset),
        });
      }
      this.broadcastLocalAwareness(fileId);
    });

    return () => {
      cancelled = true;
      entry.awareness.off('change', refreshCursorStyles);
      cursorStyles.remove();
      entry.awareness.off('change', refreshCursorStyles);
      cursorStyles.remove();
      if (entry.awareness) {
        entry.awareness.setLocalStateField('selection', null);
      }
      if (activeBinding && entry.binding === activeBinding) {
        activeBinding.destroy();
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
    entry.binding?.destroy();
    entry.awareness.destroy();
    entry.doc.destroy();
    this.entries.delete(fileId);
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
