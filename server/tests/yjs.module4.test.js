import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { io as ioClient } from 'socket.io-client';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

function onceEvent(socket, event, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    function handler(payload) {
      if (predicate(payload)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      }
    }
    socket.on(event, handler);
  });
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for "${event}"`)), 4000);
    socket.emit(event, payload, (ack) => {
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

test('Module 4: Server-Owned Yjs Lifecycle, Offline Sync, Restart Recovery, Eviction & Stale REST Protection', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod4_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.YJS_PERSIST_DEBOUNCE_MS = '80';
  process.env.YJS_DESTROY_GRACE_MS = '80';
  process.env.JUDGE0_POLL_INTERVAL_MS = '10';

  const submittedSources = [];
  const judge0Server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/submissions')) {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          const src = Buffer.from(parsed.source_code || '', 'base64').toString('utf8');
          submittedSources.push(src);
        } catch {
          // Ignore malformed test body
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: `tok-mod4-${submittedSources.length}` }));
      });
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/submissions/tok-mod4-')) {
      const latestSource = submittedSources[submittedSources.length - 1] || '';
      const out = latestSource.includes('LIVE_M4_OUTPUT') ? 'LIVE_M4_OUTPUT\n' : '10\n';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: { id: 3, description: 'Accepted' },
          stdout: Buffer.from(out).toString('base64'),
          stderr: null,
          compile_output: null,
          time: '0.015',
          memory: 4096,
          exit_code: 0,
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => judge0Server.listen(0, '127.0.0.1', resolve));
  process.env.JUDGE0_API_URL = `http://127.0.0.1:${judge0Server.address().port}`;

  execFileSync('createdb', ['-h', 'localhost', testDbName], { stdio: 'pipe' });
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: prisma } = await import('../src/db/prisma.js');
  const { default: app } = await import('../src/app.js');
  const { initSocketServer } = await import('../src/sockets/index.js');
  const { default: yjsManager } = await import('../src/sockets/yjsManager.js');
  const { buildAiContext } = await import('../src/services/ai.service.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');

  let httpServer = http.createServer(app);
  let io = initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  let port = httpServer.address().port;
  let baseUrl = `http://127.0.0.1:${port}`;

  const activeSockets = [];
  const activeYDocs = [];
  const activeAwareness = [];

  function connectClient(token) {
    const s = ioClient(baseUrl, {
      path: '/socket.io',
      auth: { token },
      transports: ['websocket'],
      autoConnect: true,
      reconnection: false,
    });
    activeSockets.push(s);
    return s;
  }

  function makeYDoc() {
    const d = new Y.Doc();
    activeYDocs.push(d);
    return d;
  }

  function makeAwareness(doc) {
    const a = new Awareness(doc);
    activeAwareness.push(a);
    return a;
  }

  let cleanupDone = false;
  t.after(async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const a of activeAwareness) a.destroy();
    for (const d of activeYDocs) d.destroy();
    for (const s of activeSockets) {
      s.removeAllListeners();
      s.disconnect();
    }
    yjsManager.destroyAll();
    await resetRateLimiters();
    await new Promise((resolve) => io.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));
    judge0Server.closeAllConnections?.();
    await new Promise((resolve) => judge0Server.close(resolve));
    await prisma.$disconnect();
    execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
  });

  // Seed Owner, Editor, Viewer
  const ownerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Owner M4', email: 'owner.m4@devsync.dev', password: 'Password123' })
    .expect(201);
  const editorReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Editor M4', email: 'editor.m4@devsync.dev', password: 'Password123' })
    .expect(201);
  const viewerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Viewer M4', email: 'viewer.m4@devsync.dev', password: 'Password123' })
    .expect(201);

  const ownerToken = ownerReg.body.data.accessToken;
  const ownerUser = ownerReg.body.data.user;
  const editorToken = editorReg.body.data.accessToken;
  const editorUser = editorReg.body.data.user;
  const viewerToken = viewerReg.body.data.accessToken;
  const viewerUser = viewerReg.body.data.user;

  const projRes = await request(app)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Module 4 Collab Project' })
    .expect(201);
  const projectId = projRes.body.data.project.id;

  await request(app)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: editorUser.email, role: 'editor' })
    .expect(201);

  await request(app)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: viewerUser.email, role: 'viewer' })
    .expect(201);

  const initialCode = 'const val = 10;\nconsole.log(val);\n';
  const fileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'app.js', language: 'javascript', content: initialCode })
    .expect(201);
  const fileId = fileRes.body.data.node.id;

  const ownerDoc = makeYDoc();
  const editorDoc = makeYDoc();

  await t.test('1. Simultaneous first-open shares one server-owned Y.Doc with no text duplication', async () => {
    const owner = connectClient(ownerToken);
    const editor = connectClient(editorToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(editor, 'connect')]);

    await Promise.all([
      emitWithAck(owner, 'project:join', { projectId }),
      emitWithAck(editor, 'project:join', { projectId }),
    ]);

    const ownerSyncP = onceEvent(owner, 'yjs:sync', (p) => p.fileId === fileId);
    const editorSyncP = onceEvent(editor, 'yjs:sync', (p) => p.fileId === fileId);
    const ownerStep1P = onceEvent(owner, 'yjs:sync-step1', (p) => p.fileId === fileId);

    const [ack1, ack2, ownerSync, editorSync, ownerStep1] = await Promise.all([
      emitWithAck(owner, 'file:join', { projectId, fileId }),
      emitWithAck(editor, 'file:join', { projectId, fileId }),
      ownerSyncP,
      editorSyncP,
      ownerStep1P,
    ]);

    assert.equal(ack1.ok, true);
    assert.equal(ack2.ok, true);
    assert.ok(Array.isArray(ownerStep1.stateVector));
    assert.equal(yjsManager.docs.size, 1);

    Y.applyUpdate(ownerDoc, new Uint8Array(ownerSync.update), 'sync');
    Y.applyUpdate(editorDoc, new Uint8Array(editorSync.update), 'sync');
    assert.equal(ownerDoc.getText('monaco').toString(), initialCode);
    assert.equal(editorDoc.getText('monaco').toString(), initialCode);

    owner.disconnect();
    editor.disconnect();
  });

  await t.test('2. Concurrent typing updates Run + AI live context before debounced file:saved persist', async () => {
    const owner = connectClient(ownerToken);
    const editor = connectClient(editorToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(editor, 'connect')]);
    await Promise.all([
      emitWithAck(owner, 'project:join', { projectId }),
      emitWithAck(editor, 'project:join', { projectId }),
    ]);
    await Promise.all([
      emitWithAck(owner, 'file:join', { projectId, fileId }),
      emitWithAck(editor, 'file:join', { projectId, fileId }),
    ]);

    let ownerUpdate = null;
    let editorUpdate = null;
    ownerDoc.on('update', (u, orig) => {
      if (orig === 'owner-type') ownerUpdate = u;
    });
    editorDoc.on('update', (u, orig) => {
      if (orig === 'editor-type') editorUpdate = u;
    });

    // Concurrent edits on distinct locations
    ownerDoc.transact(() => ownerDoc.getText('monaco').insert(0, '// owner top\n'), 'owner-type');
    editorDoc.transact(() => {
      const text = editorDoc.getText('monaco');
      text.insert(text.length, 'console.log("LIVE_M4_OUTPUT");\n');
    }, 'editor-type');

    const ownerGetsEditorP = onceEvent(owner, 'yjs:update', (p) => p.fileId === fileId);
    const editorGetsOwnerP = onceEvent(editor, 'yjs:update', (p) => p.fileId === fileId);
    const fileSavedP = onceEvent(owner, 'file:saved', (p) => p.fileId === fileId);

    const [ackO, ackE, ownerRelayed, editorRelayed] = await Promise.all([
      emitWithAck(owner, 'yjs:update', { projectId, fileId, update: Array.from(ownerUpdate) }),
      emitWithAck(editor, 'yjs:update', { projectId, fileId, update: Array.from(editorUpdate) }),
      ownerGetsEditorP,
      editorGetsOwnerP,
    ]);
    assert.equal(ackO.ok, true);
    assert.equal(ackE.ok, true);

    Y.applyUpdate(ownerDoc, new Uint8Array(ownerRelayed.update), 'remote');
    Y.applyUpdate(editorDoc, new Uint8Array(editorRelayed.update), 'remote');
    assert.equal(ownerDoc.getText('monaco').toString(), editorDoc.getText('monaco').toString());
    const mergedText = ownerDoc.getText('monaco').toString();
    assert.match(mergedText, /^\/\/ owner top\n/);
    assert.match(mergedText, /LIVE_M4_OUTPUT/);

    // Verify Run and AI context immediately read the live Y.Doc content before or across debounce
    const runRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${fileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ stdin: '' })
      .expect(200);
    assert.equal(runRes.body.data.execution.status, 'success');
    assert.match(runRes.body.data.execution.stdout, /LIVE_M4_OUTPUT/);

    const aiCtx = await buildAiContext({ projectId, fileId, includeLastError: false });
    assert.match(aiCtx.fileContext, /\/\/ owner top/);
    assert.match(aiCtx.fileContext, /LIVE_M4_OUTPUT/);

    const savedPayload = await fileSavedP;
    assert.equal(savedPayload.fileId, fileId);
    assert.equal(savedPayload.size, Buffer.byteLength(mergedText, 'utf8'));

    const persistedRow = await prisma.fileNode.findUnique({ where: { id: fileId } });
    assert.equal(persistedRow.content, mergedText);
    assert.ok(persistedRow.yjsState && persistedRow.yjsState.length > 0);

    owner.disconnect();
    editor.disconnect();
  });

  await t.test('3. Offline edits + server restart flush/recovery + reconnect bidirectional state-vector merge', async () => {
    const owner = connectClient(ownerToken);
    await onceEvent(owner, 'connect');
    await emitWithAck(owner, 'project:join', { projectId });
    await emitWithAck(owner, 'file:join', { projectId, fileId });

    // Owner makes a live edit whose 80ms timer may not have fired yet, while Editor edits offline
    let preRestartUpdate = null;
    const preRestartListener = (u, orig) => {
      if (orig === 'pre-restart') preRestartUpdate = u;
    };
    ownerDoc.on('update', preRestartListener);
    ownerDoc.transact(() => {
      ownerDoc.getText('monaco').insert(0, '// before server restart\n');
    }, 'pre-restart');
    ownerDoc.off('update', preRestartListener);
    await emitWithAck(owner, 'yjs:update', {
      projectId,
      fileId,
      update: Array.from(preRestartUpdate),
    });

    // Editor edits offline (disconnected from server)
    editorDoc.transact(() => {
      const yText = editorDoc.getText('monaco');
      yText.insert(yText.length, '// offline edit by editor\n');
    }, 'offline-local');

    // Simulate server restart: flush pending Yjs docs, destroy in-memory server state, restart Socket.IO
    owner.disconnect();
    await yjsManager.flushAll();
    yjsManager.destroyAll();
    assert.equal(yjsManager.docs.size, 0);

    await new Promise((resolve) => io.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));

    httpServer = http.createServer(app);
    io = initSocketServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    port = httpServer.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    // Reconnect Owner and Editor after restart
    const owner2 = connectClient(ownerToken);
    const editor2 = connectClient(editorToken);
    await Promise.all([onceEvent(owner2, 'connect'), onceEvent(editor2, 'connect')]);
    await Promise.all([
      emitWithAck(owner2, 'project:join', { projectId }),
      emitWithAck(editor2, 'project:join', { projectId }),
    ]);

    const ownerPostRestartSyncP = onceEvent(owner2, 'yjs:sync', (p) => p.fileId === fileId);
    await emitWithAck(owner2, 'file:join', { projectId, fileId });
    const ownerPostSync = await ownerPostRestartSyncP;
    Y.applyUpdate(ownerDoc, new Uint8Array(ownerPostSync.update), 'sync');
    assert.match(ownerDoc.getText('monaco').toString(), /before server restart/);

    // Editor runs reconnect bidirectional sync-step1 -> receives sync-step2 + server sync-step1 -> sends sync-step2
    await emitWithAck(editor2, 'file:join', { projectId, fileId });
    const editorSv = Y.encodeStateVector(editorDoc);
    const step2P = onceEvent(editor2, 'yjs:sync-step2', (p) => p.fileId === fileId);
    const step1ServerP = onceEvent(editor2, 'yjs:sync-step1', (p) => p.fileId === fileId);
    const ownerMergedP = onceEvent(owner2, 'yjs:update', (p) => p.fileId === fileId);

    const step1Ack = await emitWithAck(editor2, 'yjs:sync-step1', {
      projectId,
      fileId,
      stateVector: Array.from(editorSv),
    });
    assert.equal(step1Ack.ok, true);

    const [serverDiffForEditor, serverStep1] = await Promise.all([step2P, step1ServerP]);
    Y.applyUpdate(editorDoc, new Uint8Array(serverDiffForEditor.update), 'remote');

    // Editor sends client-only offline delta back to server via yjs:sync-step2
    const clientOnlyDelta = Y.encodeStateAsUpdate(editorDoc, new Uint8Array(serverStep1.stateVector));
    assert.ok(clientOnlyDelta.length > 2);
    const step2Ack = await emitWithAck(editor2, 'yjs:sync-step2', {
      projectId,
      fileId,
      update: Array.from(clientOnlyDelta),
    });
    assert.equal(step2Ack.ok, true);

    const ownerDelta = await ownerMergedP;
    Y.applyUpdate(ownerDoc, new Uint8Array(ownerDelta.update), 'remote');

    const finalText = ownerDoc.getText('monaco').toString();
    assert.equal(finalText, editorDoc.getText('monaco').toString());
    assert.match(finalText, /before server restart/);
    assert.match(finalText, /offline edit by editor/);

    owner2.disconnect();
    editor2.disconnect();
  });

  await t.test('4. Viewer rejection (update & sync-step2), awareness cleanup on tab close & grace-period eviction', async () => {
    const owner = connectClient(ownerToken);
    const viewer = connectClient(viewerToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(viewer, 'connect')]);
    await Promise.all([
      emitWithAck(owner, 'project:join', { projectId }),
      emitWithAck(viewer, 'project:join', { projectId }),
    ]);

    const viewerSyncP = onceEvent(viewer, 'yjs:sync', (p) => p.fileId === fileId);
    await emitWithAck(owner, 'file:join', { projectId, fileId });
    await emitWithAck(viewer, 'file:join', { projectId, fileId });
    const viewerSync = await viewerSyncP;

    const viewerDoc = makeYDoc();
    Y.applyUpdate(viewerDoc, new Uint8Array(viewerSync.update), 'sync');
    const baseline = yjsManager.getLiveContent(fileId);

    // Viewer mutations via yjs:update and yjs:sync-step2 are rejected with FORBIDDEN
    let forbiddenUpdate = null;
    viewerDoc.on('update', (u, orig) => {
      if (orig === 'viewer-hack') forbiddenUpdate = u;
    });
    viewerDoc.transact(() => viewerDoc.getText('monaco').insert(0, 'HACK '), 'viewer-hack');

    const reject1 = await emitWithAck(viewer, 'yjs:update', {
      projectId,
      fileId,
      update: Array.from(forbiddenUpdate),
    });
    const reject2 = await emitWithAck(viewer, 'yjs:sync-step2', {
      projectId,
      fileId,
      update: Array.from(forbiddenUpdate),
    });
    assert.equal(reject1.ok, false);
    assert.equal(reject1.code, 'FORBIDDEN');
    assert.equal(reject2.ok, false);
    assert.equal(reject2.code, 'FORBIDDEN');
    assert.equal(yjsManager.getLiveContent(fileId), baseline);

    // Owner broadcasts awareness, then closes tab (`file:leave`) -> Viewer receives awareness removal
    const ownerAw = makeAwareness(ownerDoc);
    ownerAw.setLocalStateField('user', { id: ownerUser.id, name: ownerUser.name, color: '#5E5CE6' });
    const awUpdate = encodeAwarenessUpdate(ownerAw, [ownerDoc.clientID]);

    const viewerAwP = onceEvent(viewer, 'awareness:update', (p) => p.fileId === fileId);
    await emitWithAck(owner, 'awareness:update', {
      projectId,
      fileId,
      update: Array.from(awUpdate),
    });
    const viewerGotAw = await viewerAwP;

    const viewerAw = makeAwareness(viewerDoc);
    applyAwarenessUpdate(viewerAw, new Uint8Array(viewerGotAw.update), 'remote');
    assert.equal(viewerAw.states.has(ownerDoc.clientID), true);

    const viewerAwRemoveP = onceEvent(viewer, 'awareness:update', (p) => p.fileId === fileId);
    await emitWithAck(owner, 'file:leave', { projectId, fileId });
    const awRemovedPayload = await viewerAwRemoveP;
    applyAwarenessUpdate(viewerAw, new Uint8Array(awRemovedPayload.update), 'remote');
    assert.equal(viewerAw.states.has(ownerDoc.clientID), false);

    // Last user leaves room -> grace timer (~80ms) evicts in-memory Y.Doc after persisting
    assert.equal(yjsManager.docs.has(fileId), true);
    await emitWithAck(viewer, 'file:leave', { projectId, fileId });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(yjsManager.docs.has(fileId), false);

    // Re-joining reloads intact from persisted PostgreSQL yjsState
    const reloadSyncP = onceEvent(owner, 'yjs:sync', (p) => p.fileId === fileId);
    const rejoinAck = await emitWithAck(owner, 'file:join', { projectId, fileId });
    assert.equal(rejoinAck.ok, true);
    const reloadSync = await reloadSyncP;
    const reloadedDoc = makeYDoc();
    Y.applyUpdate(reloadedDoc, new Uint8Array(reloadSync.update), 'sync');
    assert.equal(reloadedDoc.getText('monaco').toString(), baseline);

    owner.disconnect();
    viewer.disconnect();
  });

  await t.test('5. Stale/out-of-order REST writes return 409 STALE_WRITE & deletion tears down doc cleanly', async () => {
    const tempRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'rest-race.js', language: 'javascript', content: 'v0' })
      .expect(201);
    const tempFileId = tempRes.body.data.node.id;

    // Out-of-order save: seq 2 arrives first, seq 1 arrives later -> seq 1 rejected with 409 STALE_WRITE
    const sessionId = 'tab-session-1';
    const seq2Res = await request(app)
      .put(`/api/v1/projects/${projectId}/files/${tempFileId}/content`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ content: 'const ver = 2;', clientSeq: 2, clientSessionId: sessionId })
      .expect(200);
    const latestUpdatedAt = seq2Res.body.data.file.updatedAt;

    const seq1Res = await request(app)
      .put(`/api/v1/projects/${projectId}/files/${tempFileId}/content`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ content: 'const ver = 1;', clientSeq: 1, clientSessionId: sessionId })
      .expect(409);
    assert.equal(seq1Res.body.error.code, 'STALE_WRITE');

    // Outdated baseUpdatedAt rejected with 409 STALE_WRITE
    const olderIso = new Date(new Date(latestUpdatedAt).getTime() - 10_000).toISOString();
    const staleTimestampRes = await request(app)
      .put(`/api/v1/projects/${projectId}/files/${tempFileId}/content`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ content: 'const ver = 0;', baseUpdatedAt: olderIso })
      .expect(409);
    assert.equal(staleTimestampRes.body.error.code, 'STALE_WRITE');

    const row = await prisma.fileNode.findUnique({ where: { id: tempFileId } });
    assert.equal(row.content, 'const ver = 2;');

    // Deleting an active file destroys its server Y.Doc immediately and broadcasts file:deleted
    const owner = connectClient(ownerToken);
    await onceEvent(owner, 'connect');
    await emitWithAck(owner, 'project:join', { projectId });
    await emitWithAck(owner, 'file:join', { projectId, fileId: tempFileId });
    assert.equal(yjsManager.docs.has(tempFileId), true);

    const fileDeletedP = onceEvent(owner, 'file:deleted', (p) => p.fileId === tempFileId);
    await request(app)
      .delete(`/api/v1/projects/${projectId}/nodes/${tempFileId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    await fileDeletedP;
    assert.equal(yjsManager.docs.has(tempFileId), false);
    owner.disconnect();
  });

  await t.test('6. Awareness ownership prevents spoofing/hijacking, allows viewer cursor, and resolves rapid file:join/file:leave races', async () => {
    const secondFileRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'other.js', language: 'javascript', content: 'export const n = 1;' })
      .expect(201);
    const secondFileId = secondFileRes.body.data.node.id;

    const owner = connectClient(ownerToken);
    const editor = connectClient(editorToken);
    const viewer = connectClient(viewerToken);
    await Promise.all([
      onceEvent(owner, 'connect'),
      onceEvent(editor, 'connect'),
      onceEvent(viewer, 'connect'),
    ]);
    await Promise.all([
      emitWithAck(owner, 'project:join', { projectId }),
      emitWithAck(editor, 'project:join', { projectId }),
      emitWithAck(viewer, 'project:join', { projectId }),
    ]);

    await emitWithAck(owner, 'file:join', { projectId, fileId });
    await emitWithAck(editor, 'file:join', { projectId, fileId });
    await emitWithAck(viewer, 'file:join', { projectId, fileId });

    // Owner establishes awareness ownership of ownerDoc.clientID
    const ownerAw = makeAwareness(ownerDoc);
    ownerAw.setLocalStateField('user', { id: ownerUser.id, name: ownerUser.name, color: '#818CF8' });
    const ownerAwAck = await emitWithAck(owner, 'awareness:update', {
      projectId,
      fileId,
      update: Array.from(encodeAwarenessUpdate(ownerAw, [ownerDoc.clientID])),
    });
    assert.equal(ownerAwAck.ok, true);

    // Editor tries to hijack/overwrite Owner's clientID -> rejected with FORBIDDEN
    const spoofHijackAck = await emitWithAck(editor, 'awareness:update', {
      projectId,
      fileId,
      update: Array.from(encodeAwarenessUpdate(ownerAw, [ownerDoc.clientID])),
    });
    assert.equal(spoofHijackAck.ok, false);
    assert.equal(spoofHijackAck.code, 'FORBIDDEN');

    // Editor tries to impersonate Owner via its own clientID with Owner's user.id -> rejected with FORBIDDEN
    const impDoc = makeYDoc();
    const impAw = makeAwareness(impDoc);
    impAw.setLocalStateField('user', { id: ownerUser.id, name: 'Spoofed Owner', color: '#818CF8' });
    const spoofUserAck = await emitWithAck(editor, 'awareness:update', {
      projectId,
      fileId,
      update: Array.from(encodeAwarenessUpdate(impAw, [impDoc.clientID])),
    });
    assert.equal(spoofUserAck.ok, false);
    assert.equal(spoofUserAck.code, 'FORBIDDEN');

    // Viewer CAN broadcast its own cursor awareness (while Yjs mutations remain blocked)
    const vDoc = makeYDoc();
    const vAw = makeAwareness(vDoc);
    vAw.setLocalStateField('user', { id: viewerUser.id, name: 'Fake Alias', color: '#2DD4BF' });
    const ownerGetsViewerAw = onceEvent(owner, 'awareness:update', (p) => p.fileId === fileId);
    const viewerAwAck = await emitWithAck(viewer, 'awareness:update', {
      projectId,
      fileId,
      update: Array.from(encodeAwarenessUpdate(vAw, [vDoc.clientID])),
    });
    assert.equal(viewerAwAck.ok, true);
    const relayedViewerAw = await ownerGetsViewerAw;
    const ownerCheckAw = makeAwareness(makeYDoc());
    applyAwarenessUpdate(ownerCheckAw, new Uint8Array(relayedViewerAw.update), 'remote');
    // Server canonicalizes awareness user.name to authenticated user's real name
    assert.equal(ownerCheckAw.getStates().get(vDoc.clientID)?.user?.id, viewerUser.id);
    assert.equal(ownerCheckAw.getStates().get(vDoc.clientID)?.user?.name, viewerUser.name);

    // Rapid join(secondFileId) immediately followed by leave(secondFileId) & join(fileId) before await settles
    const [raceJoinAck, raceLeaveAck, backToFirstAck] = await Promise.all([
      emitWithAck(editor, 'file:join', { projectId, fileId: secondFileId }),
      emitWithAck(editor, 'file:leave', { projectId, fileId: secondFileId }),
      emitWithAck(editor, 'file:join', { projectId, fileId }),
    ]);
    assert.equal(raceJoinAck.ok, false);
    assert.equal(raceJoinAck.code, 'JOIN_CANCELLED');
    assert.equal(raceLeaveAck.ok, true);
    assert.equal(backToFirstAck.ok, true);

    // Sending awareness for secondFileId is rejected because editor is not in secondFileId
    const staleAwAck = await emitWithAck(editor, 'awareness:update', {
      projectId,
      fileId: secondFileId,
      update: Array.from(encodeAwarenessUpdate(impAw, [impDoc.clientID])),
    });
    assert.equal(staleAwAck.ok, false);
    assert.equal(staleAwAck.code, 'FORBIDDEN');

    owner.disconnect();
    editor.disconnect();
    viewer.disconnect();
  });
});
