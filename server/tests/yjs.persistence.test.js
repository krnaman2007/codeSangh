import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';
import prisma from '../src/db/prisma.js';
import { yjsManager } from '../src/sockets/yjsManager.js';
import {
  syncProjectWorkspace,
  syncWorkspaceToDb,
} from '../src/services/containerRunner.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

test('syncWorkspaceToDb: does not revert newer Yjs/DB edits when disk snapshot is stale, but still syncs genuine container edits', async (t) => {
  const origFindUnique = prisma.fileNode.findUnique;
  const origFindMany = prisma.fileNode.findMany;
  const origCreate = prisma.fileNode.create;
  const origUpdate = prisma.fileNode.update;
  const origProjectUpdate = prisma.project.update;
  const origTransaction = prisma.$transaction;

  const projectId = '33333333-3333-4333-8333-333333333333';
  const fileId = '44444444-4444-4444-8444-444444444444';
  const workspaceDir = path.resolve(__dirname, '../storage/workspaces', projectId);

  const dbRow = {
    id: fileId,
    projectId,
    parentId: null,
    type: 'file',
    name: 'main.py',
    nameLower: 'main.py',
    content: 'print("v1")\n',
    yjsState: null,
    size: 12,
    updatedAt: new Date(Date.now() - 5000),
  };

  let createdFromSyncCount = 0;
  prisma.fileNode.findUnique = async ({ where }) => (where.id === fileId ? { ...dbRow } : null);
  prisma.fileNode.findMany = async ({ where }) =>
    where.projectId === projectId ? [{ ...dbRow }] : [];
  prisma.fileNode.create = async () => {
    createdFromSyncCount += 1;
    throw new Error('Should not resurrect renamed/deleted file');
  };
  prisma.fileNode.update = async ({ where, data }) => {
    assert.equal(where.id, fileId);
    if (data.content !== undefined) dbRow.content = data.content;
    if (data.yjsState !== undefined) dbRow.yjsState = data.yjsState;
    if (data.size !== undefined) dbRow.size = data.size;
    dbRow.updatedAt = new Date();
    return { ...dbRow };
  };
  prisma.project.update = async () => ({ id: projectId });
  prisma.$transaction = async (ops) => {
    const resolved = await Promise.all(ops);
    return resolved;
  };

  t.after(async () => {
    prisma.fileNode.findUnique = origFindUnique;
    prisma.fileNode.findMany = origFindMany;
    prisma.fileNode.create = origCreate;
    prisma.fileNode.update = origUpdate;
    prisma.project.update = origProjectUpdate;
    prisma.$transaction = origTransaction;
    yjsManager.destroyAll();
    await fs.promises.rm(workspaceDir, { recursive: true, force: true });
  });

  // 1. Container/terminal opens -> syncProjectWorkspace writes v1 to disk
  await syncProjectWorkspace(projectId);
  const diskFile = path.join(workspaceDir, 'main.py');
  assert.equal(await fs.promises.readFile(diskFile, 'utf8'), 'print("v1")\n');

  // 2. Collaborator edits via Yjs to v2 (disk still holds stale v1)
  await yjsManager.getOrLoadDoc(fileId);
  const clientDoc = new Y.Doc();
  Y.applyUpdate(clientDoc, yjsManager.encodeState(fileId));
  clientDoc.getText('monaco').delete(0, clientDoc.getText('monaco').length);
  clientDoc.getText('monaco').insert(0, 'print("v2 from collab")\n');
  await yjsManager.applyUpdate(fileId, Y.encodeStateAsUpdate(clientDoc), 'socket-a');
  await yjsManager.persistNow(fileId, 'user-a', { force: true });
  assert.equal(dbRow.content, 'print("v2 from collab")\n');

  // 3. Another user closes terminal/workspace -> syncWorkspaceToDb runs against stale disk v1
  const syncRes1 = await syncWorkspaceToDb(projectId, 'user-b');
  assert.equal(syncRes1.updatedCount, 0);
  assert.equal(yjsManager.getLiveContent(fileId), 'print("v2 from collab")\n');
  assert.equal(dbRow.content, 'print("v2 from collab")\n');
  // Disk should be refreshed to v2, not revert Yjs/DB to v1
  assert.equal(await fs.promises.readFile(diskFile, 'utf8'), 'print("v2 from collab")\n');

  // 4. Genuine edit inside container modifies disk file to v3 -> syncWorkspaceToDb DOES sync v3 back
  await fs.promises.writeFile(diskFile, 'print("v3 from container")\n', 'utf8');
  const syncRes2 = await syncWorkspaceToDb(projectId, 'user-b');
  assert.equal(syncRes2.updatedCount, 1);
  assert.equal(yjsManager.getLiveContent(fileId), 'print("v3 from container")\n');
  assert.equal(dbRow.content, 'print("v3 from container")\n');

  // 5. File is renamed in DB (main.py -> renamed.py): syncWorkspaceToDb must NOT resurrect main.py
  dbRow.name = 'renamed.py';
  dbRow.nameLower = 'renamed.py';
  const syncRes3 = await syncWorkspaceToDb(projectId, 'user-b');
  assert.equal(syncRes3.createdCount, 0);
  assert.equal(createdFromSyncCount, 0);
  await assert.rejects(() => fs.promises.access(diskFile));
});
