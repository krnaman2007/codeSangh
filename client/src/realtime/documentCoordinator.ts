import type { FileSaveState } from '../components/MonacoCodeEditor';

export function resolveCurrentDocumentContent(params: {
  fileId: string;
  yjsContent: string | null;
  drafts: Record<string, string>;
  loadedContents: Record<string, string>;
}): string {
  const { fileId, yjsContent, drafts, loadedContents } = params;
  if (yjsContent !== null && yjsContent !== undefined) {
    return yjsContent;
  }
  if (drafts[fileId] !== undefined) {
    return drafts[fileId];
  }
  return loadedContents[fileId] ?? '';
}

export function isStaleFileHydration(params: {
  hasActiveYjsDoc: boolean;
  saveState?: FileSaveState;
  hasLocalDraft: boolean;
}): boolean {
  const { hasActiveYjsDoc, saveState, hasLocalDraft } = params;
  if (hasActiveYjsDoc) return true;
  if (saveState === 'dirty' || saveState === 'saving' || saveState === 'error') return true;
  return hasLocalDraft;
}

export function resolveSaveCompletion(params: {
  saveSeq: number;
  latestSaveSeq: number;
  snapshotDocRev: number;
  currentDocRev: number;
}): { accept: boolean; nextSaveState?: FileSaveState } {
  if (params.saveSeq !== params.latestSaveSeq) {
    return { accept: false };
  }
  if (params.currentDocRev !== params.snapshotDocRev) {
    return { accept: true, nextSaveState: 'dirty' };
  }
  return { accept: true, nextSaveState: 'saved' };
}

export function shouldAcceptSaveFailure(params: {
  saveSeq: number;
  latestSaveSeq: number;
}): boolean {
  return params.saveSeq === params.latestSaveSeq;
}
