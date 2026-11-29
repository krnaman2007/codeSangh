import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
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

test('Module 3: Real Socket.IO Clients, Event Contracts, Broadcasts, Throttling & Revocation', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod3_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JUDGE0_POLL_INTERVAL_MS = '10';

  const judge0Server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/submissions')) {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'tok-mod3' }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/submissions/tok-mod3')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: { id: 3, description: 'Accepted' },
          stdout: Buffer.from('1\n').toString('base64'),
          stderr: null,
          compile_output: null,
          time: '0.012',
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
  const { default: env } = await import('../src/config/env.js');
  const { initSocketServer, projectPresence } = await import('../src/sockets/index.js');
  const { default: yjsManager } = await import('../src/sockets/yjsManager.js');
  const { debugRooms } = await import('../src/sockets/debug.handlers.js');
  const { voiceRooms } = await import('../src/services/voice.service.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');

  const httpServer = http.createServer(app);
  const io = initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const activeSockets = [];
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

  let cleanupDone = false;
  t.after(async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const s of activeSockets) {
      s.removeAllListeners();
      s.disconnect();
    }
    yjsManager.destroyAll();
    await resetRateLimiters();
    await new Promise((resolve) => io.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));
    await new Promise((resolve) => judge0Server.close(resolve));
    await prisma.$disconnect();
    execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
  });

  // Seed Owner, Editor, and Outsider users via real registration endpoints
  const ownerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Owner Real', email: 'owner.rt@devsync.dev', password: 'Password123' });
  const editorReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Editor Real', email: 'editor.rt@devsync.dev', password: 'Password123' });
  const outsiderReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Outsider Real', email: 'outsider.rt@devsync.dev', password: 'Password123' });

  const ownerToken = ownerReg.body.data.accessToken;
  const ownerUser = ownerReg.body.data.user;
  const editorToken = editorReg.body.data.accessToken;
  const editorUser = editorReg.body.data.user;
  const outsiderToken = outsiderReg.body.data.accessToken;

  const projRes = await request(app)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Realtime Spec Project' });
  const projectId = projRes.body.data.project.id;

  const fileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'main.js', language: 'javascript', content: 'const x = 1;\nconsole.log(x);' });
  const fileId = fileRes.body.data.node.id;

  await t.test('1. Auth middleware emits TOKEN_EXPIRED and client recovers on token refresh', async () => {
    const expiredJwt = jwt.sign(
      { sub: ownerUser.id, name: ownerUser.name },
      env.JWT_ACCESS_SECRET,
      { expiresIn: -30 }
    );

    const client = ioClient(baseUrl, {
      path: '/socket.io',
      auth: { token: expiredJwt },
      transports: ['websocket'],
      autoConnect: true,
      reconnection: false,
    });
    activeSockets.push(client);

    const err = await onceEvent(client, 'connect_error');
    assert.equal(err.data?.code, 'TOKEN_EXPIRED');
    assert.match(err.message, /TOKEN_EXPIRED/);

    // Recover using refreshed valid accessToken
    client.auth = { token: ownerToken };
    const connectedPromise = onceEvent(client, 'connect');
    client.connect();
    await connectedPromise;
    assert.equal(client.connected, true);
    client.disconnect();
  });

  await t.test('2. Non-member access rejected with NOT_FOUND and invalid contracts rejected with VALIDATION_ERROR', async () => {
    const outsider = connectClient(outsiderToken);
    await onceEvent(outsider, 'connect');

    const badValidation = await emitWithAck(outsider, 'project:join', {});
    assert.equal(badValidation.ok, false);
    assert.equal(badValidation.code, 'VALIDATION_ERROR');

    const joinProjAck = await emitWithAck(outsider, 'project:join', { projectId });
    assert.equal(joinProjAck.ok, false);
    assert.equal(joinProjAck.code, 'NOT_FOUND');

    const joinFileAck = await emitWithAck(outsider, 'file:join', { projectId, fileId });
    assert.equal(joinFileAck.ok, false);
    assert.equal(joinFileAck.code, 'NOT_FOUND');

    const voiceAck = await emitWithAck(outsider, 'voice:join', { projectId });
    assert.equal(voiceAck.ok, false);
    assert.equal(voiceAck.code, 'NOT_FOUND');

    const yjsAck = await emitWithAck(outsider, 'yjs:update', {
      projectId,
      fileId,
      update: [0, 0],
    });
    assert.equal(yjsAck.ok, false);
    assert.equal(yjsAck.code, 'NOT_FOUND');

    outsider.disconnect();
  });

  await t.test('3. Dashboard & room broadcasts on invite, tree CRUD, execution, rename, and delete', async () => {
    const ownerDash = connectClient(ownerToken);
    const editorDash = connectClient(editorToken);
    await Promise.all([onceEvent(ownerDash, 'connect'), onceEvent(editorDash, 'connect')]);

    // Owner joins project room to observe project-scoped broadcasts
    const ownerJoin = await emitWithAck(ownerDash, 'project:join', { projectId });
    assert.equal(ownerJoin.ok, true);
    assert.equal(ownerJoin.role, 'owner');

    // Invite editor -> editor's user room gets access:changed, project room gets collab:changed
    const accessPromise = onceEvent(editorDash, 'access:changed', (p) => p.projectId === projectId);
    const collabPromise = onceEvent(ownerDash, 'collab:changed', (p) => p.action === 'added');

    await request(app)
      .post(`/api/v1/projects/${projectId}/collaborators`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: editorUser.email, role: 'editor' })
      .expect(201);

    const [accessEv, collabEv] = await Promise.all([accessPromise, collabPromise]);
    assert.equal(accessEv.role, 'editor');
    assert.equal(collabEv.userId, editorUser.id);

    // Editor joins project room & file room
    const editorProjJoin = await emitWithAck(editorDash, 'project:join', { projectId });
    assert.equal(editorProjJoin.ok, true);
    assert.equal(editorProjJoin.role, 'editor');

    // Tree create / rename / delete + file:deleted broadcasts
    const treeCreatedPromise = onceEvent(editorDash, 'tree:created');
    const createRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'temp.js', language: 'javascript', content: 'const temp = 1;' })
      .expect(201);
    const tempFileId = createRes.body.data.node.id;

    const createdEv = await treeCreatedPromise;
    assert.equal(createdEv.nodeId, tempFileId);
    assert.equal(createdEv.node.name, 'temp.js');

    // Editor joins temp.js file room, Owner renames & deletes temp.js
    const edFileJoin = await emitWithAck(editorDash, 'file:join', { projectId, fileId: tempFileId });
    assert.equal(edFileJoin.ok, true);

    const treeRenamedPromise = onceEvent(editorDash, 'tree:renamed');
    await request(app)
      .patch(`/api/v1/projects/${projectId}/nodes/${tempFileId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'temp2.js' })
      .expect(200);
    const renamedEv = await treeRenamedPromise;
    assert.equal(renamedEv.node.name, 'temp2.js');

    const treeDeletedPromise = onceEvent(editorDash, 'tree:deleted');
    const fileDeletedPromise = onceEvent(editorDash, 'file:deleted');
    await request(app)
      .delete(`/api/v1/projects/${projectId}/nodes/${tempFileId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const [delTreeEv, delFileEv] = await Promise.all([treeDeletedPromise, fileDeletedPromise]);
    assert.ok(delTreeEv.deletedIds.includes(tempFileId));
    assert.equal(delFileEv.fileId, tempFileId);

    // Execution started + finished broadcasts
    const execStartPromise = onceEvent(editorDash, 'execution:started');
    const execFinishPromise = onceEvent(editorDash, 'execution:finished');
    await request(app)
      .post(`/api/v1/projects/${projectId}/files/${fileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ stdin: '' })
      .expect(200);

    const [startEv, finishEv] = await Promise.all([execStartPromise, execFinishPromise]);
    assert.equal(startEv.fileName, 'main.js');
    assert.equal(finishEv.execution.fileId, fileId);
    assert.equal(finishEv.execution.status, 'success');

    // Project rename & delete broadcast to dashboard user rooms cleanly
    const secondaryRes = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Ephemeral Proj' })
      .expect(201);
    const secId = secondaryRes.body.data.project.id;

    const projRenamedPromise = onceEvent(
      ownerDash,
      'project:renamed',
      (p) => p.projectId === secId
    );
    await request(app)
      .patch(`/api/v1/projects/${secId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Ephemeral Renamed' })
      .expect(200);
    assert.equal((await projRenamedPromise).name, 'Ephemeral Renamed');

    const projDeletedPromise = onceEvent(
      ownerDash,
      'project:deleted',
      (p) => p.projectId === secId
    );
    await request(app)
      .delete(`/api/v1/projects/${secId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(204);
    assert.equal((await projDeletedPromise).projectId, secId);

    ownerDash.disconnect();
    editorDash.disconnect();
  });

  await t.test('4. Yjs collaboration, sync-step1/2, awareness cleanup, and voice speaking throttle', async () => {
    const owner = connectClient(ownerToken);
    const editor = connectClient(editorToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(editor, 'connect')]);

    await emitWithAck(owner, 'project:join', { projectId });
    await emitWithAck(editor, 'project:join', { projectId });

    const ownerSyncPromise = onceEvent(owner, 'yjs:sync');
    const editorSyncPromise = onceEvent(editor, 'yjs:sync');
    await emitWithAck(owner, 'file:join', { projectId, fileId });
    await emitWithAck(editor, 'file:join', { projectId, fileId });
    const [ownerSync, editorSync] = await Promise.all([ownerSyncPromise, editorSyncPromise]);

    const ownerDoc = new Y.Doc();
    const editorDoc = new Y.Doc();
    Y.applyUpdate(ownerDoc, new Uint8Array(ownerSync.update));
    Y.applyUpdate(editorDoc, new Uint8Array(editorSync.update));

    // Capture Editor's incremental edit and relay via yjs:update
    let capturedUpdate = null;
    editorDoc.on('update', (u, origin) => {
      if (origin === 'local-edit') capturedUpdate = u;
    });
    editorDoc.transact(() => {
      editorDoc.getText('monaco').insert(0, '// realtime header\n');
    }, 'local-edit');

    const ownerUpdatePromise = onceEvent(owner, 'yjs:update', (p) => p.fileId === fileId);
    const updateAck = await emitWithAck(editor, 'yjs:update', {
      projectId,
      fileId,
      update: Array.from(capturedUpdate),
    });
    assert.equal(updateAck.ok, true);

    const relayed = await ownerUpdatePromise;
    Y.applyUpdate(ownerDoc, new Uint8Array(relayed.update), 'remote');
    assert.equal(ownerDoc.getText('monaco').toString(), editorDoc.getText('monaco').toString());
    assert.match(ownerDoc.getText('monaco').toString(), /^\/\/ realtime header/);

    // Verify yjs:sync-step1 / yjs:sync-step2 differential sync
    const sv = Y.encodeStateVector(new Y.Doc());
    const step2Promise = onceEvent(owner, 'yjs:sync-step2');
    const step1Ack = await emitWithAck(owner, 'yjs:sync-step1', {
      projectId,
      fileId,
      stateVector: Array.from(sv),
    });
    assert.equal(step1Ack.ok, true);
    const step2 = await step2Promise;
    const syncedDoc = new Y.Doc();
    Y.applyUpdate(syncedDoc, new Uint8Array(step2.update));
    assert.equal(syncedDoc.getText('monaco').toString(), ownerDoc.getText('monaco').toString());

    // Awareness broadcast + removal upon disconnect
    const editorAwareness = new Awareness(editorDoc);
    editorAwareness.setLocalStateField('user', { id: editorUser.id, name: editorUser.name, color: '#10B981' });
    const awarenessBytes = encodeAwarenessUpdate(editorAwareness, [editorDoc.clientID]);

    const ownerAwPromise = onceEvent(owner, 'awareness:update');
    const awAck = await emitWithAck(editor, 'awareness:update', {
      projectId,
      fileId,
      update: Array.from(awarenessBytes),
    });
    assert.equal(awAck.ok, true);
    await ownerAwPromise;

    // Voice speaking throttle (max 4/sec)
    const vAck = await emitWithAck(editor, 'voice:join', { projectId, muted: false });
    assert.equal(vAck.ok, true);
    const speakingAcks = [];
    for (let i = 0; i < 6; i++) {
      speakingAcks.push(
        await emitWithAck(editor, 'voice:speaking', { projectId, speaking: true })
      );
    }
    assert.equal(speakingAcks.slice(0, 4).every((a) => a.ok === true), true);
    assert.equal(speakingAcks[4].ok, false);
    assert.equal(speakingAcks[4].code, 'RATE_LIMITED');

    // Disconnecting editor triggers awareness removal update on owner's file room
    const removalPromise = onceEvent(owner, 'awareness:update');
    editor.disconnect();
    const removalPayload = await removalPromise;
    const ownerAw = new Awareness(ownerDoc);
    ownerAw.states.set(editorDoc.clientID, { user: { id: editorUser.id } });
    const { applyAwarenessUpdate } = await import('y-protocols/awareness');
    applyAwarenessUpdate(ownerAw, new Uint8Array(removalPayload.update), 'remote');
    assert.equal(ownerAw.states.has(editorDoc.clientID), false);

    editorAwareness.destroy();
    ownerAw.destroy();
    syncedDoc.destroy();
    editorDoc.destroy();
    ownerDoc.destroy();
    owner.disconnect();
  });

  await t.test('5. Live role downgrade (editor -> viewer) & immediate multi-room access revocation', async () => {
    const owner = connectClient(ownerToken);
    const member = connectClient(editorToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(member, 'connect')]);

    await emitWithAck(owner, 'project:join', { projectId });
    await emitWithAck(member, 'project:join', { projectId });
    await emitWithAck(member, 'file:join', { projectId, fileId });
    const voiceJoinAck = await emitWithAck(member, 'voice:join', { projectId, muted: false });
    assert.equal(voiceJoinAck.ok, true);

    // Seed an active debug session row in DB so member can join debug room too
    const debugSession = await prisma.debugSession.create({
      data: {
        projectId,
        fileId,
        startedById: ownerUser.id,
        language: 'javascript',
        adapter: 'js-debug',
        status: 'running',
      },
    });

    const dbgJoinAck = await emitWithAck(member, 'debug:join', { sessionId: debugSession.id });
    assert.equal(dbgJoinAck.ok, true);
    assert.equal(dbgJoinAck.role, 'editor');

    // A) Live role downgrade editor -> viewer while connected
    const downgradedEvPromise = onceEvent(member, 'access:changed', (p) => p.projectId === projectId);
    await request(app)
      .patch(`/api/v1/projects/${projectId}/collaborators/${editorUser.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'viewer' })
      .expect(200);

    const downgradedEv = await downgradedEvPromise;
    assert.equal(downgradedEv.role, 'viewer');

    // Subsequent edit & debug command from downgraded socket are rejected with FORBIDDEN
    const forbiddenYjs = await emitWithAck(member, 'yjs:update', {
      projectId,
      fileId,
      update: [0, 0],
    });
    assert.equal(forbiddenYjs.ok, false);
    assert.equal(forbiddenYjs.code, 'FORBIDDEN');

    const forbiddenDebug = await emitWithAck(member, 'debug:request', {
      sessionId: debugSession.id,
      command: 'next',
    });
    assert.equal(forbiddenDebug.ok, false);
    assert.equal(forbiddenDebug.code, 'FORBIDDEN');

    // B) Full collaborator access revocation across project, file, debug, voice, and terminal rooms
    const revokedEvPromise = onceEvent(
      member,
      'access:changed',
      (p) => p.projectId === projectId && p.role === null
    );
    const voiceLeftPromise = onceEvent(owner, 'voice:user-left', (p) => p.userId === editorUser.id);
    await emitWithAck(owner, 'voice:join', { projectId });

    await request(app)
      .delete(`/api/v1/projects/${projectId}/collaborators/${editorUser.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(204);

    const revokedEv = await revokedEvPromise;
    assert.equal(revokedEv.role, null);
    await voiceLeftPromise;

    // Verify server rooms no longer contain member's socket
    const memberSocketId = member.id;
    assert.equal(io.sockets.adapter.rooms.get(`project:${projectId}`)?.has(memberSocketId) || false, false);
    assert.equal(io.sockets.adapter.rooms.get(`file:${fileId}`)?.has(memberSocketId) || false, false);
    assert.equal(io.sockets.adapter.rooms.get(`debug:${debugSession.id}`)?.has(memberSocketId) || false, false);
    assert.equal(io.sockets.adapter.rooms.get(`voice:${projectId}`)?.has(memberSocketId) || false, false);
    assert.equal(projectPresence.get(projectId)?.has(memberSocketId) || false, false);
    assert.equal(debugRooms.get(debugSession.id)?.has(memberSocketId) || false, false);
    assert.equal(voiceRooms.get(projectId)?.has(memberSocketId) || false, false);

    // Subsequent emit by revoked user fails with NOT_FOUND
    const postRevokeEdit = await emitWithAck(member, 'yjs:update', {
      projectId,
      fileId,
      update: [0, 0],
    });
    assert.equal(postRevokeEdit.ok, false);
    assert.equal(postRevokeEdit.code, 'NOT_FOUND');

    owner.disconnect();
    member.disconnect();
  });
});
