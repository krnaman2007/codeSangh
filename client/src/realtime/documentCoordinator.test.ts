import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import {
  isStaleFileHydration,
  resolveCurrentDocumentContent,
  resolveSaveCompletion,
  shouldAcceptSaveFailure,
} from './documentCoordinator';
import { YjsWorkspaceManager } from './yjsManager';

test('Document coordinator keeps current text unified and guards stale hydration & out-of-order saves', () => {
  // 1. Live Y.Doc content wins over stale draft or loaded baseline across Monaco, Run, Preview, AI
  assert.equal(
    resolveCurrentDocumentContent({
      fileId: 'f1',
      yjsContent: 'live yjs content',
      drafts: { f1: 'older draft' },
      loadedContents: { f1: 'loaded baseline' },
    }),
    'live yjs content'
  );

  // 2. Stale GET /files/:fileId hydration cannot overwrite active Y.Doc or dirty local draft
  assert.equal(
    isStaleFileHydration({ hasActiveYjsDoc: true, saveState: 'saved', hasLocalDraft: false }),
    true
  );
  assert.equal(
    isStaleFileHydration({ hasActiveYjsDoc: false, saveState: 'dirty', hasLocalDraft: true }),
    true
  );
  assert.equal(
    isStaleFileHydration({ hasActiveYjsDoc: false, saveState: 'saved', hasLocalDraft: false }),
    false
  );

  // 3. Out-of-order save responses: older seq=1 finishing after seq=2 dispatched is ignored
  assert.deepEqual(
    resolveSaveCompletion({
      saveSeq: 1,
      latestSaveSeq: 2,
      snapshotDocRev: 3,
      currentDocRev: 4,
    }),
    { accept: false }
  );
  assert.equal(shouldAcceptSaveFailure({ saveSeq: 1, latestSaveSeq: 2 }), false);

  // 4. Latest save finishing while user edited further (docRev 5 > snapshotRev 4) keeps dirty state
  assert.deepEqual(
    resolveSaveCompletion({
      saveSeq: 2,
      latestSaveSeq: 2,
      snapshotDocRev: 4,
      currentDocRev: 5,
    }),
    { accept: true, nextSaveState: 'dirty' }
  );

  // 5. Latest save finishing cleanly on current docRev transitions to saved
  assert.deepEqual(
    resolveSaveCompletion({
      saveSeq: 2,
      latestSaveSeq: 2,
      snapshotDocRev: 5,
      currentDocRev: 5,
    }),
    { accept: true, nextSaveState: 'saved' }
  );
});

test('YjsWorkspaceManager buffers pre-creation remote updates/awareness and preserves offline edits across reconnect', () => {
  const serverDoc = new Y.Doc();
  serverDoc.transact(() => serverDoc.getText('monaco').insert(0, 'server init\n'));
  const serverAwareness = new Awareness(serverDoc);
  serverAwareness.setLocalStateField('user', { id: 'u2', name: 'Remote', color: '#EC4899' });

  const manager = new YjsWorkspaceManager();
  const seenChanges: Array<{ fileId: string; content: string; origin: string }> = [];
  manager.setContentListener((fileId, content, origin) => {
    seenChanges.push({ fileId, content, origin });
  });

  // Remote sync & awareness arrive BEFORE getOrCreateDoc runs
  manager.applyRemoteUpdate('f1', Y.encodeStateAsUpdate(serverDoc), 'sync');
  manager.applyRemoteAwareness('f1', encodeAwarenessUpdate(serverAwareness, [serverDoc.clientID]));

  const localUpdates: Uint8Array[] = [];
  const entry = manager.getOrCreateDoc(
    'f1',
    { id: 'u1', name: 'Local' },
    (_fid, u) => localUpdates.push(u)
  );

  assert.equal(entry.yText.toString(), 'server init\n');
  assert.equal(manager.getContent('f1'), 'server init\n');
  assert.equal(entry.awareness.getStates().has(serverDoc.clientID), true);
  assert.equal(localUpdates.length, 0);
  assert.equal(seenChanges[0]?.origin, 'sync');

  // Offline local edit updates content + fires local origin
  entry.doc.transact(() => entry.yText.insert(entry.yText.length, 'offline line\n'), 'typing');
  assert.equal(manager.getContent('f1'), 'server init\noffline line\n');
  assert.equal(seenChanges.at(-1)?.origin, 'local');

  // Simulated AI replaceContent updates unified Y.Doc cleanly
  assert.equal(manager.replaceContent('f1', 'const ai = true;\n', 'ai-apply'), true);
  assert.equal(manager.getContent('f1'), 'const ai = true;\n');

  // Remote concurrent update while disconnected converges cleanly
  serverDoc.transact(() => serverDoc.getText('monaco').insert(0, '// srv\n'));
  const deltaFromServer = Y.encodeStateAsUpdate(serverDoc);
  manager.applyRemoteUpdate('f1', deltaFromServer, 'remote');
  assert.match(manager.getContent('f1') || '', /\/\/ srv/);

  serverAwareness.destroy();
  serverDoc.destroy();
  manager.destroyAll();
});

test('two editors converge while a read-only viewer receives edits and distinct live cursors', () => {
  const editorA = new YjsWorkspaceManager();
  const editorB = new YjsWorkspaceManager();
  const viewer = new YjsWorkspaceManager();
  const updatesA: Uint8Array[] = [];
  const updatesB: Uint8Array[] = [];
  const awarenessA: Uint8Array[] = [];
  const awarenessB: Uint8Array[] = [];

  const a = editorA.getOrCreateDoc('shared-file', { id: 'user-a', name: 'Asha' },
    (_file, update) => updatesA.push(update), (_file, update) => awarenessA.push(update));
  const b = editorB.getOrCreateDoc('shared-file', { id: 'user-b', name: 'Bilal' },
    (_file, update) => updatesB.push(update), (_file, update) => awarenessB.push(update));
  viewer.getOrCreateDoc('shared-file', { id: 'user-v', name: 'Viewer' });

  a.yText.insert(0, 'A');
  b.yText.insert(0, 'B');
  for (const update of updatesA) {
    editorB.applyRemoteUpdate('shared-file', update);
    viewer.applyRemoteUpdate('shared-file', update);
  }
  for (const update of updatesB) {
    editorA.applyRemoteUpdate('shared-file', update);
    viewer.applyRemoteUpdate('shared-file', update);
  }
  assert.equal(editorA.getContent('shared-file'), editorB.getContent('shared-file'));
  assert.equal(viewer.getContent('shared-file'), editorA.getContent('shared-file'));

  editorA.broadcastLocalAwareness('shared-file');
  editorB.broadcastLocalAwareness('shared-file');
  viewer.applyRemoteAwareness('shared-file', awarenessA.at(-1)!);
  viewer.applyRemoteAwareness('shared-file', awarenessB.at(-1)!);
  const detach = viewer.attachMonaco('shared-file', {} as never, {} as never);
  const css = document.querySelector('style[data-devsync-cursors="shared-file"]')?.textContent || '';
  assert.match(css, /Asha/);
  assert.match(css, /Bilal/);
  assert.match(css, /#818CF8/);
  assert.match(css, /#2DD4BF/);
  detach();
  editorA.destroyAll();
  editorB.destroyAll();
  viewer.destroyAll();
});
