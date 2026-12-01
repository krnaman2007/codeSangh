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
import { YjsWorkspaceManager, renderRemoteCursorStyles } from './yjsManager';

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

test('two editors converge while a viewer sees both named, distinct live cursors', () => {
  const a = new YjsWorkspaceManager();
  const b = new YjsWorkspaceManager();
  const viewer = new YjsWorkspaceManager();
  const aUpdates: Uint8Array[] = [];
  const bUpdates: Uint8Array[] = [];
  const aAwareness: Uint8Array[] = [];
  const bAwareness: Uint8Array[] = [];
  const aDoc = a.getOrCreateDoc('shared', { id: 'user-a', name: 'Asha' },
    (_fileId, update) => aUpdates.push(update),
    (_fileId, update) => aAwareness.push(update));
  const bDoc = b.getOrCreateDoc('shared', { id: 'user-b', name: 'Bilal' },
    (_fileId, update) => bUpdates.push(update),
    (_fileId, update) => bAwareness.push(update));
  const viewerDoc = viewer.getOrCreateDoc('shared', { id: 'user-c', name: 'Viewer' });

  aDoc.yText.insert(0, 'A');
  bDoc.yText.insert(0, 'B');
  for (const update of aUpdates) {
    b.applyRemoteUpdate('shared', update);
    viewer.applyRemoteUpdate('shared', update);
  }
  for (const update of bUpdates) {
    a.applyRemoteUpdate('shared', update);
    viewer.applyRemoteUpdate('shared', update);
  }
  assert.equal(aDoc.yText.toString(), bDoc.yText.toString());
  assert.equal(viewerDoc.yText.toString(), aDoc.yText.toString());
  assert.equal(viewerDoc.yText.length, 2);

  aDoc.awareness.setLocalStateField('selection', {
    anchor: Y.createRelativePositionFromTypeIndex(aDoc.yText, 0),
    head: Y.createRelativePositionFromTypeIndex(aDoc.yText, 0),
  });
  bDoc.awareness.setLocalStateField('selection', {
    anchor: Y.createRelativePositionFromTypeIndex(bDoc.yText, 1),
    head: Y.createRelativePositionFromTypeIndex(bDoc.yText, 1),
  });
  a.broadcastLocalAwareness('shared');
  b.broadcastLocalAwareness('shared');
  viewer.applyRemoteAwareness('shared', aAwareness.at(-1)!);
  viewer.applyRemoteAwareness('shared', bAwareness.at(-1)!);
  assert.ok(viewerDoc.awareness.getStates().get(aDoc.doc.clientID)?.selection);
  assert.ok(viewerDoc.awareness.getStates().get(bDoc.doc.clientID)?.selection);
  const css = renderRemoteCursorStyles(viewerDoc.awareness, viewerDoc.doc.clientID);
  assert.match(css, /Asha/);
  assert.match(css, /Bilal/);
  assert.match(css, /#818CF8/);
  assert.match(css, /#2DD4BF/);

  // Another session of the same userId is clearly labeled as "(other tab)"
  const viewerTab2 = new YjsWorkspaceManager();
  const viewerTab2Updates: Uint8Array[] = [];
  const viewerTab2Doc = viewerTab2.getOrCreateDoc(
    'shared',
    { id: 'user-c', name: 'Viewer' },
    undefined,
    (_fileId, update) => viewerTab2Updates.push(update)
  );
  viewerTab2.broadcastLocalAwareness('shared');
  viewer.applyRemoteAwareness('shared', viewerTab2Updates.at(-1)!);
  const sameUserCss = renderRemoteCursorStyles(viewerDoc.awareness, viewerDoc.doc.clientID);
  assert.match(sameUserCss, /Viewer \(other tab\)/);

  a.destroyAll();
  b.destroyAll();
  viewer.destroyAll();
  viewerTab2.destroyAll();
});
