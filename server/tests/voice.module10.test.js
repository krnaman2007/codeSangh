import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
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

test('Module 10: Scoped Voice Signaling, Offer/Answer/ICE, Mute/Speaking, Capacity, Leave & Revocation Cleanup', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod10_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'mod10-test-access-secret-1234';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'mod10-test-refresh-secret-1234';
  process.env.VOICE_MAX_PARTICIPANTS = '8';

  execFileSync('createdb', [testDbName]);
  execFileSync('npx', ['prisma', 'db', 'push', '--force-reset', '--accept-data-loss'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: app } = await import('../src/app.js');
  const { initSocketServer } = await import('../src/sockets/index.js');
  const { voiceRooms } = await import('../src/services/voice.service.js');
  const { default: prisma } = await import('../src/db/prisma.js');

  const httpServer = http.createServer(app);
  initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    voiceRooms.clear();
    if (global.io) await new Promise((r) => global.io.close(r));
    else await new Promise((r) => httpServer.close(r));
    await prisma.$disconnect();
    execFileSync('dropdb', ['--if-exists', testDbName]);
  });

  async function registerUser(email, name) {
    const res = await request(httpServer).post('/api/v1/auth/register').send({
      email,
      name,
      password: 'Password123!',
    });
    assert.equal(res.status, 201);
    return res.body.data;
  }

  const owner = await registerUser('owner-v10@devsync.io', 'Owner Voice');
  const editor = await registerUser('editor-v10@devsync.io', 'Editor Voice');
  const outsider = await registerUser('outsider-v10@devsync.io', 'Outsider Voice');

  const projRes = await request(httpServer)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ name: 'Voice Room Project' });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.data.project.id;

  const otherProjRes = await request(httpServer)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${outsider.accessToken}`)
    .send({ name: 'Other Project' });
  const otherProjectId = otherProjRes.body.data.project.id;

  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ email: editor.user.email, role: 'editor' });

  async function connectSocket(token, pid) {
    const sock = ioClient(baseUrl, { auth: { token }, transports: ['websocket'] });
    sockets.push(sock);
    await onceEvent(sock, 'connect');
    if (pid) {
      const joinAck = await emitWithAck(sock, 'project:join', { projectId: pid });
      assert.equal(joinAck.ok, true);
    }
    return sock;
  }

  const ownerSock = await connectSocket(owner.accessToken, projectId);
  const editorSock = await connectSocket(editor.accessToken, projectId);
  const outsiderSock = await connectSocket(outsider.accessToken, otherProjectId);

  // 1. ICE config REST check (STUN-only vs configured TURN)
  delete process.env.TURN_URL;
  delete process.env.TURN_SECRET;
  const stunOnlyRes = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/voice/ice-servers`)
    .set('Authorization', `Bearer ${editor.accessToken}`);
  assert.equal(stunOnlyRes.status, 200);
  assert.equal(stunOnlyRes.body.data.turnConfigured, false);
  assert.equal(stunOnlyRes.body.data.natTraversalMode, 'stun-only');
  assert.equal(stunOnlyRes.body.data.iceServers.length, 1);

  process.env.TURN_URL = 'turn:turn.devsync.test:3478';
  process.env.TURN_SECRET = 'mod10-turn-secret-key';
  const iceRes = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/voice/ice-servers`)
    .set('Authorization', `Bearer ${editor.accessToken}`);
  assert.equal(iceRes.status, 200);
  assert.equal(iceRes.body.data.maxParticipants, 8);
  assert.equal(iceRes.body.data.turnConfigured, true);
  assert.equal(iceRes.body.data.iceServers.length, 2);

  // 2. Outsider cannot join target project voice
  const unauthorizedJoin = await emitWithAck(outsiderSock, 'voice:join', {
    projectId,
    muted: false,
    listenOnly: false,
  });
  assert.equal(unauthorizedJoin.ok, false);
  assert.equal(unauthorizedJoin.code, 'NOT_FOUND');

  // 3. Owner joins voice; project room receives VOICE_PARTICIPANTS
  const partPromise = onceEvent(
    editorSock,
    'voice:participants',
    (p) => p.projectId === projectId && p.participants.length === 1
  );
  const joinOwnerAck = await emitWithAck(ownerSock, 'voice:join', {
    projectId,
    muted: false,
    listenOnly: false,
  });
  assert.equal(joinOwnerAck.ok, true);
  assert.equal(joinOwnerAck.peers.length, 0);
  const partUpdate = await partPromise;
  assert.equal(partUpdate.participants[0].userId, owner.user.id);

  // 4. Editor joins listen-only -> Owner receives VOICE_USER_JOINED; Editor gets owner in peers
  const userJoinedPromise = onceEvent(ownerSock, 'voice:user-joined');
  const joinEditorAck = await emitWithAck(editorSock, 'voice:join', {
    projectId,
    muted: false,
    listenOnly: true,
  });
  assert.equal(joinEditorAck.ok, true);
  assert.equal(joinEditorAck.peers.length, 1);
  assert.equal(joinEditorAck.peers[0].socketId, joinOwnerAck.selfSocketId);
  const joinedPayload = await userJoinedPromise;
  assert.equal(joinedPayload.socketId, joinEditorAck.selfSocketId);
  assert.equal(joinedPayload.muted, true); // forced muted when listenOnly=true

  // 5. Offer / Answer / ICE candidate forwarding strictly scoped to room members
  const offerRecv = onceEvent(ownerSock, 'voice:offer');
  const offerAck = await emitWithAck(editorSock, 'voice:offer', {
    projectId,
    to: joinOwnerAck.selfSocketId,
    sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
  });
  assert.equal(offerAck.ok, true);
  assert.equal((await offerRecv).from, joinEditorAck.selfSocketId);

  const answerRecv = onceEvent(editorSock, 'voice:answer');
  await emitWithAck(ownerSock, 'voice:answer', {
    projectId,
    to: joinEditorAck.selfSocketId,
    sdp: { type: 'answer', sdp: 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\n' },
  });
  assert.equal((await answerRecv).from, joinOwnerAck.selfSocketId);

  const candRecv = onceEvent(ownerSock, 'voice:ice-candidate');
  await emitWithAck(editorSock, 'voice:ice-candidate', {
    projectId,
    to: joinOwnerAck.selfSocketId,
    candidate: { candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 50000 typ host', sdpMid: '0' },
  });
  assert.equal((await candRecv).from, joinEditorAck.selfSocketId);

  // Outsider joining own project voice cannot send offer to ownerSock in another project
  await emitWithAck(outsiderSock, 'voice:join', {
    projectId: otherProjectId,
    muted: false,
    listenOnly: false,
  });
  const crossRoomOffer = await emitWithAck(outsiderSock, 'voice:offer', {
    projectId,
    to: joinOwnerAck.selfSocketId,
    sdp: { type: 'offer', sdp: 'v=0\r\n' },
  });
  assert.equal(crossRoomOffer.ok, false);
  assert.equal(crossRoomOffer.code, 'FORBIDDEN');

  // 6. Mute & speaking rate limiting (max 4/s)
  const mutedRecv = onceEvent(editorSock, 'voice:muted');
  await emitWithAck(ownerSock, 'voice:mute', { projectId, muted: true });
  assert.equal((await mutedRecv).muted, true);

  let throttled = false;
  for (let i = 0; i < 6; i++) {
    const spAck = await emitWithAck(ownerSock, 'voice:speaking', {
      projectId,
      speaking: i % 2 === 0,
    });
    if (!spAck.ok && spAck.code === 'RATE_LIMITED') {
      throttled = true;
      break;
    }
  }
  assert.equal(throttled, true);

  // 7. Capacity limit check (temporarily set VOICE_MAX_PARTICIPANTS=2 while 2 are in room)
  process.env.VOICE_MAX_PARTICIPANTS = '2';
  const secondOwnerTab = await connectSocket(owner.accessToken, projectId);
  const capAck = await emitWithAck(secondOwnerTab, 'voice:join', {
    projectId,
    muted: false,
    listenOnly: false,
  });
  assert.equal(capAck.ok, false);
  assert.equal(capAck.code, 'VOICE_ROOM_FULL');
  process.env.VOICE_MAX_PARTICIPANTS = '8';

  // 8. Access revocation cleans up voice participant and notifies remaining peer
  const leftOnRevoke = onceEvent(
    ownerSock,
    'voice:user-left',
    (p) => p.userId === editor.user.id
  );
  const revokeRes = await request(httpServer)
    .delete(`/api/v1/projects/${projectId}/collaborators/${editor.user.id}`)
    .set('Authorization', `Bearer ${owner.accessToken}`);
  assert.equal(revokeRes.status, 204);
  await leftOnRevoke;
  assert.equal(voiceRooms.get(projectId)?.size, 1);

  // 9. Explicit leave cleans up room completely
  const leaveAck = await emitWithAck(ownerSock, 'voice:leave', { projectId });
  assert.equal(leaveAck.ok, true);
  assert.equal(voiceRooms.has(projectId), false);
});
