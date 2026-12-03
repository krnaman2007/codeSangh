import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import prisma from '../src/db/prisma.js';
import { yjsManager } from '../src/sockets/yjsManager.js';

test('ServerYjsManager: survives transient DB failures, refuses to evict dirty docs, and restores saved state after collaborator disconnect', async (t) => {
  const origFindUnique = prisma.fileNode.findUnique;
  const origUpdate = prisma.fileNode.update;
  const origProjectUpdate = prisma.project.update;
  const origTransaction = prisma.$transaction;

  const dbRow = {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    type: 'file',
    content: 'initial\n',
    yjsState: null,
    size: 8,
    updatedAt: new Date(),
  };

  let failPersistCount = 0;

  prisma.fileNode.findUnique = async ({ where }) => {
    if (where.id === dbRow.id) {
      return { ...dbRow };
    }
    return null;
  };
  prisma.fileNode.update = async ({ where, data }) => {
    assert.equal(where.id, dbRow.id);
    return { type: 'fileNodeUpdate', data };
  };
  prisma.project.update = async () => ({ type: 'projectUpdate' });
  prisma.$transaction = async (ops) => {
    const resolved = await Promise.all(ops);
    if (failPersistCount > 0) {
      failPersistCount -= 1;
      throw new Error('Simulated transient DB connection timeout');
    }
    const fileOp = resolved[0];
    if (fileOp?.data) {
      if (fileOp.data.content !== undefined) dbRow.content = fileOp.data.content;
      if (fileOp.data.yjsState !== undefined) dbRow.yjsState = fileOp.data.yjsState;
      if (fileOp.data.size !== undefined) dbRow.size = fileOp.data.size;
      dbRow.updatedAt = new Date();
    }
    return [{ id: dbRow.id, size: dbRow.size, updatedAt: dbRow.updatedAt }, {}];
  };

  t.after(() => {
    prisma.fileNode.findUnique = origFindUnique;
    prisma.fileNode.update = origUpdate;
    prisma.project.update = origProjectUpdate;
    prisma.$transaction = origTransaction;
  });

  process.env.YJS_PERSIST_DEBOUNCE_MS = '30';
  process.env.YJS_DESTROY_GRACE_MS = '30';

  const manager = yjsManager;
  await manager.getOrLoadDoc(dbRow.id);

  // User A applies a collaborative edit via Yjs
  const userADoc = new Y.Doc();
  const step1State = manager.encodeState(dbRow.id);
  Y.applyUpdate(userADoc, step1State);
  userADoc.getText('monaco').insert(userADoc.getText('monaco').length, 'edited by user A\n');
  const updateBytes = Y.encodeStateAsUpdate(userADoc);

  // Simulate 1 transient DB failure when room empties
  failPersistCount = 1;
  const applyRes = await manager.applyUpdate(dbRow.id, updateBytes, 'socket-a');
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.changed, true);

  // User A & B leave -> handleRoomEmpty runs while DB transiently fails once
  await manager.handleRoomEmpty(dbRow.id, () => false);
  assert.equal(manager.docs.get(dbRow.id)?.dirty, true);

  // Wait past destroy grace period; dirty doc MUST NOT be evicted without persisting,
  // and retry should succeed on second attempt!
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(dbRow.content, 'initial\nedited by user A\n');
  assert.ok(dbRow.yjsState && dbRow.yjsState.length > 0);

  // Explicitly test throwOnError on REST save when DB fails
  failPersistCount = 1;
  await manager.getOrLoadDoc(dbRow.id);
  await assert.rejects(
    () => manager.persistNow(dbRow.id, 'user-a', { throwOnError: true, force: true }),
    /Simulated transient DB connection timeout/
  );

  // Evict in-memory doc, then reload from DB (simulating User B re-opening after User A disconnected)
  manager.destroyFile(dbRow.id);
  const reloaded = await manager.getOrLoadDoc(dbRow.id);
  assert.equal(reloaded.doc.getText('monaco').toString(), 'initial\nedited by user A\n');
  manager.destroyAll();
});
