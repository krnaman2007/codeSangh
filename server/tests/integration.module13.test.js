import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import * as Y from 'yjs';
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

test('Module 13 Cross-Cutting Integration: Migrations, Request IDs, Log Redaction, Auth Rotation, Concurrency, Revocation, Restart Recovery & Execution Isolation', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod13_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;
  const tempWorkDir = fs.mkdtempSync(path.join('/tmp', `devsync-mod13-${process.pid}-`));

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.WORKSPACE_DIR = tempWorkDir;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'mod13-test-access-secret-1234';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'mod13-test-refresh-secret-1234';

  execFileSync('createdb', [testDbName]);
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });
  execFileSync('npx', ['prisma', 'db', 'push', '--accept-data-loss'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: app } = await import('../src/app.js');
  const { initSocketServer } = await import('../src/sockets/index.js');
  const { yjsManager } = await import('../src/sockets/yjsManager.js');
  const { redactSensitiveData, redactUrl } = await import('../src/utils/logger.js');
  const { recoverInterruptedRuntimeState } = await import('../src/services/debug.service.js');
  const {
    ensureIsolatedProjectContainer,
    setContainerRunnerDependencies,
  } = await import('../src/services/containerRunner.service.js');
  const { voiceRooms } = await import('../src/services/voice.service.js');
  const { default: prisma } = await import('../src/db/prisma.js');

  const httpServer = http.createServer(app);
  initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    setContainerRunnerDependencies(null);
    voiceRooms.clear();
    yjsManager.destroyAll();
    if (global.io) await new Promise((r) => global.io.close(r));
    else await new Promise((r) => httpServer.close(r));
    await prisma.$disconnect();
    execFileSync('dropdb', ['--if-exists', testDbName]);
    fs.rmSync(tempWorkDir, { recursive: true, force: true });
  });

  // 1. Request IDs & Log Redaction
  const customReqId = 'req-trace-mod13-001';
  const healthRes = await request(httpServer).get('/api/v1/health').set('X-Request-Id', customReqId);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers['x-request-id'], customReqId);

  const autoReqRes = await request(httpServer).get('/api/v1/health');
  assert.ok(autoReqRes.headers['x-request-id'] && autoReqRes.headers['x-request-id'].length >= 16);

  const redactedObj = redactSensitiveData({
    user: 'alice',
    password: 'SecretPassword1',
    token: 'ghp_123456',
    authorization: 'Bearer eyJhbGci.payload.sig',
    prompt: 'private user prompt',
    nested: { apiKey: 'AIza-secret-key', safeField: 'visible' },
  });
  assert.equal(redactedObj.user, 'alice');
  assert.equal(redactedObj.password, '[REDACTED]');
  assert.equal(redactedObj.token, '[REDACTED]');
  assert.equal(redactedObj.authorization, '[REDACTED]');
  assert.equal(redactedObj.prompt, '[REDACTED]');
  assert.equal(redactedObj.nested.apiKey, '[REDACTED]');
  assert.equal(redactedObj.nested.safeField, 'visible');
  assert.equal(
    redactUrl('/api/v1/git/remote?token=supersecret&branch=main'),
    '/api/v1/git/remote?token=[REDACTED]&branch=main'
  );

  // 2. Auth lifecycle: register, duplicate email (409 EMAIL_TAKEN), wrong password (401), refresh rotation & logout
  const ownerReg = await request(httpServer).post('/api/v1/auth/register').send({
    email: 'owner-m13@devsync.io',
    name: 'Owner Thirteen',
    password: 'Password123!',
  });
  assert.equal(ownerReg.status, 201);
  const owner = ownerReg.body.data;
  const setCookies = ownerReg.headers['set-cookie'] || [];

  const dupReg = await request(httpServer).post('/api/v1/auth/register').send({
    email: 'owner-m13@devsync.io',
    name: 'Duplicate',
    password: 'Password123!',
  });
  assert.equal(dupReg.status, 409);
  assert.equal(dupReg.body.error.code, 'EMAIL_TAKEN');

  const badLogin = await request(httpServer).post('/api/v1/auth/login').send({
    email: 'owner-m13@devsync.io',
    password: 'WrongPassword1',
  });
  assert.equal(badLogin.status, 401);

  const rotatedRefresh = await request(httpServer)
    .post('/api/v1/auth/refresh')
    .set('Cookie', setCookies);
  assert.equal(rotatedRefresh.status, 200);
  const rotatedAccess = rotatedRefresh.body.data.accessToken;
  const rotatedCookies = rotatedRefresh.headers['set-cookie'] || setCookies;

  // Replay of OLD refresh token fails (401)
  const replayRefresh = await request(httpServer)
    .post('/api/v1/auth/refresh')
    .set('Cookie', setCookies);
  assert.equal(replayRefresh.status, 401);

  // Logout invalidates rotated session
  await request(httpServer).post('/api/v1/auth/logout').set('Cookie', rotatedCookies);
  const postLogoutRefresh = await request(httpServer)
    .post('/api/v1/auth/refresh')
    .set('Cookie', rotatedCookies);
  assert.equal(postLogoutRefresh.status, 401);

  // Re-login owner + register editor
  const loginRes = await request(httpServer).post('/api/v1/auth/login').send({
    email: 'owner-m13@devsync.io',
    password: 'Password123!',
  });
  assert.equal(loginRes.status, 200);
  const ownerToken = loginRes.body.data.accessToken;

  const editorReg = await request(httpServer).post('/api/v1/auth/register').send({
    email: 'editor-m13@devsync.io',
    name: 'Editor Thirteen',
    password: 'Password123!',
  });
  const editor = editorReg.body.data;

  // 3. Project & File Setup + Concurrency (simultaneous Yjs updates + server persistence reload)
  const projRes = await request(httpServer)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Mod13 Matrix Project' });
  const projectId = projRes.body.data.project.id;

  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: editor.user.email, role: 'editor' });

  const fileRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'collab.js', language: 'javascript' });
  const fileId = fileRes.body.data.node.id;

  const ownerSock = ioClient(baseUrl, { auth: { token: ownerToken }, transports: ['websocket'] });
  const editorSock = ioClient(baseUrl, { auth: { token: editor.accessToken }, transports: ['websocket'] });
  sockets.push(ownerSock, editorSock);
  await Promise.all([onceEvent(ownerSock, 'connect'), onceEvent(editorSock, 'connect')]);
  await emitWithAck(ownerSock, 'project:join', { projectId });
  await emitWithAck(editorSock, 'project:join', { projectId });

  const yOwner = new Y.Doc();
  const yEditor = new Y.Doc();
  ownerSock.on('yjs:sync', (p) => {
    if (p.fileId === fileId) Y.applyUpdate(yOwner, new Uint8Array(p.update));
  });
  editorSock.on('yjs:sync', (p) => {
    if (p.fileId === fileId) Y.applyUpdate(yEditor, new Uint8Array(p.update));
  });
  ownerSock.on('yjs:update', (p) => {
    if (p.fileId === fileId && p.update) Y.applyUpdate(yOwner, new Uint8Array(p.update));
  });
  editorSock.on('yjs:update', (p) => {
    if (p.fileId === fileId && p.update) Y.applyUpdate(yEditor, new Uint8Array(p.update));
  });

  await emitWithAck(ownerSock, 'file:join', { projectId, fileId });
  await emitWithAck(editorSock, 'file:join', { projectId, fileId });

  // Concurrent updates from both clients
  const svO = Y.encodeStateVector(yOwner);
  const svE = Y.encodeStateVector(yEditor);
  yOwner.getText('monaco').insert(0, 'A');
  yEditor.getText('monaco').insert(0, 'B');
  ownerSock.emit('yjs:update', { projectId, fileId, update: Array.from(Y.encodeStateAsUpdate(yOwner, svO)) });
  editorSock.emit('yjs:update', { projectId, fileId, update: Array.from(Y.encodeStateAsUpdate(yEditor, svE)) });
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(yOwner.getText('monaco').toString(), yEditor.getText('monaco').toString());
  assert.equal(yOwner.getText('monaco').toString().length, 2);

  // Flush & reload Yjs doc from PostgreSQL yjsState
  await yjsManager.flushAll();
  yjsManager.destroyFile(fileId);
  const reloaded = await yjsManager.getOrLoadDoc(fileId);
  assert.equal(reloaded.doc.getText('monaco').toString(), yOwner.getText('monaco').toString());

  // 4. Revocation across live socket rooms (project, file, voice)
  await emitWithAck(editorSock, 'voice:join', { projectId, muted: false, listenOnly: false });
  assert.equal(voiceRooms.get(projectId)?.size, 1);

  const revokedEvt = onceEvent(editorSock, 'project:access-revoked');
  const revokeRes = await request(httpServer)
    .delete(`/api/v1/projects/${projectId}/collaborators/${editor.user.id}`)
    .set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(revokeRes.status, 204);
  await revokedEvt;
  assert.equal(voiceRooms.has(projectId), false);

  // Revoked user gets 404 on project
  const afterRevokeProj = await request(httpServer)
    .get(`/api/v1/projects/${projectId}`)
    .set('Authorization', `Bearer ${editor.accessToken}`);
  assert.equal(afterRevokeProj.status, 404);

  // 5. Restart Recovery (building environment + active debug session recovered cleanly)
  await prisma.projectEnvironment.create({
    data: {
      projectId,
      runtime: 'node',
      runtimeVersion: '20',
      dependencies: [],
      envVars: {},
      configHash: 'mod13-hash',
      imageTag: `devsync-env-${projectId}`,
      status: 'building',
      buildLog: 'Starting build...',
    },
  });
  const dbgRow = await prisma.debugSession.create({
    data: {
      projectId,
      fileId,
      language: 'javascript',
      adapter: 'js-debug',
      status: 'paused',
      startedById: owner.user.id,
      currentLine: 1,
    },
  });
  await recoverInterruptedRuntimeState();

  const envAfter = await prisma.projectEnvironment.findUnique({ where: { projectId } });
  const dbgAfter = await prisma.debugSession.findUnique({ where: { id: dbgRow.id } });
  assert.equal(envAfter.status, 'failed');
  assert.equal(dbgAfter.status, 'failed');
  assert.equal(dbgAfter.stopReason, 'server_restarted');

  // 6. Container Execution Isolation Flags & HTML non-Judge0 check
  let capturedCreateOpts = null;
  setContainerRunnerDependencies({
    docker: {
      getContainer: () => ({
        inspect: async () => {
          throw new Error('not created');
        },
      }),
      createContainer: async (opts) => {
        capturedCreateOpts = opts;
        return { start: async () => {} };
      },
    },
    isDockerRunning: async () => true,
  });
  await ensureIsolatedProjectContainer(projectId, envAfter, tempWorkDir);
  assert.equal(capturedCreateOpts.User, 'dev');
  assert.equal(capturedCreateOpts.HostConfig.NetworkMode, 'none');
  assert.equal(capturedCreateOpts.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(capturedCreateOpts.HostConfig.CapDrop, ['ALL']);
  assert.deepEqual(capturedCreateOpts.HostConfig.SecurityOpt, ['no-new-privileges']);
  assert.ok(capturedCreateOpts.HostConfig.PidsLimit >= 64);
  assert.ok(capturedCreateOpts.HostConfig.Memory > 0);
  assert.ok(capturedCreateOpts.HostConfig.NanoCpus > 0);
});
