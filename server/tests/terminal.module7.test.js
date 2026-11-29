import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Duplex } from 'node:stream';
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

test('Module 7: Server Virtual Shell, Execution Pipeline Integration, Container PTY Lifecycle, Resize, Disconnect & Cleanup', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod7_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JUDGE0_POLL_INTERVAL_MS = '10';
  process.env.JUDGE0_POLL_TIMEOUT_MS = '1000';
  process.env.TERMINAL_IDLE_MS = '120';

  const judge0Server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/submissions')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const stdin = Buffer.from(parsed.stdin || '', 'base64').toString('utf8');
        const src = Buffer.from(parsed.source_code || '', 'base64').toString('utf8');
        globalThis.__mod7LastRun = { src, stdin };
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: 'tok-mod7' }));
      });
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/submissions/tok-mod7')) {
      const { stdin } = globalThis.__mod7LastRun || { stdin: '' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: { id: 3, description: 'Accepted' },
          stdout: Buffer.from(`TERM_RUN_OK:${stdin}\n`, 'utf8').toString('base64'),
          stderr: null,
          compile_output: null,
          time: '0.020',
          memory: 5120,
          exit_code: 0,
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => judge0Server.listen(0, '127.0.0.1', resolve));
  process.env.JUDGE0_API_URL = `http://127.0.0.1:${judge0Server.address().port}`;
  process.env.JUDGE0_API_KEY = '';

  execFileSync('createdb', ['-h', 'localhost', testDbName], { stdio: 'pipe' });
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: prisma } = await import('../src/db/prisma.js');
  const { default: app } = await import('../src/app.js');
  const { initSocketServer } = await import('../src/sockets/index.js');
  const { yjsManager } = await import('../src/sockets/yjsManager.js');
  const {
    hasActiveTerminalSession,
    getTerminalSessionState,
    setTerminalDependencies,
  } = await import('../src/sockets/terminal.handlers.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');
  const { resetRunRateLimiter } = await import('../src/utils/rateLimiter.js');

  const httpServer = http.createServer(app);
  const io = initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const socketUrl = `http://127.0.0.1:${httpServer.address().port}`;
  const openClients = [];

  function connectClient(token) {
    const sock = ioClient(socketUrl, {
      auth: { token },
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
    });
    openClients.push(sock);
    return sock;
  }

  let cleaned = false;
  t.after(async () => {
    if (cleaned) return;
    cleaned = true;
    setTerminalDependencies(null);
    for (const sock of openClients) {
      try {
        sock.disconnect();
      } catch {
        // Ignore
      }
    }
    yjsManager.destroyAll();
    await resetRateLimiters();
    resetRunRateLimiter();
    io.close();
    judge0Server.closeAllConnections?.();
    await Promise.all([
      new Promise((resolve) => httpServer.close(resolve)),
      new Promise((resolve) => judge0Server.close(resolve)),
    ]);
    await prisma.$disconnect();
    execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
  });

  // Register Owner, Editor, Viewer
  const ownerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Owner M7', email: 'owner.m7@devsync.dev', password: 'Password123' })
    .expect(201);
  const editorReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Editor M7', email: 'editor.m7@devsync.dev', password: 'Password123' })
    .expect(201);
  const viewerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Viewer M7', email: 'viewer.m7@devsync.dev', password: 'Password123' })
    .expect(201);

  const ownerToken = ownerReg.body.data.accessToken;
  const editorToken = editorReg.body.data.accessToken;
  const viewerToken = viewerReg.body.data.accessToken;

  const projRes = await request(app)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Terminal Workspace' })
    .expect(201);
  const projectId = projRes.body.data.project.id;

  await request(app)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: 'editor.m7@devsync.dev', role: 'editor' })
    .expect(201);
  await request(app)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: 'viewer.m7@devsync.dev', role: 'viewer' })
    .expect(201);

  const srcRes = await request(app)
    .post(`/api/v1/projects/${projectId}/folders`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'src' })
    .expect(201);
  const srcFolderId = srcRes.body.data.node.id;

  const fileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'calc.py', language: 'python', parentId: srcFolderId, content: 'print("db")' })
    .expect(201);
  const calcFileId = fileRes.body.data.node.id;

  await t.test('1. Virtual shell cwd navigation, live Y.Doc cat, echo/tree/history/clear, line/rate limits', async () => {
    const owner = connectClient(ownerToken);
    await onceEvent(owner, 'connect');
    await emitWithAck(owner, 'project:join', { projectId });
    await emitWithAck(owner, 'file:join', { projectId, fileId: calcFileId });

    // Edit calc.py live in Y.Doc without waiting for DB save
    const clientDoc = new Y.Doc();
    Y.applyUpdate(clientDoc, yjsManager.encodeState(calcFileId));
    let rawUpdate = null;
    clientDoc.on('update', (u) => {
      rawUpdate = u;
    });
    clientDoc.transact(() => {
      const yText = clientDoc.getText('monaco');
      yText.delete(0, yText.length);
      yText.insert(0, 'print("live-yjs")');
    });
    await emitWithAck(owner, 'yjs:update', { projectId, fileId: calcFileId, update: Array.from(rawUpdate) });

    const readyPromise = onceEvent(owner, 'terminal:ready');
    const openAck = await emitWithAck(owner, 'terminal:open', {
      projectId,
      cols: 100,
      rows: 30,
    });
    assert.equal(openAck.ok, true);
    assert.equal(openAck.mode, 'virtual');
    assert.equal(openAck.cwd, '/');
    const readyEv = await readyPromise;
    assert.equal(readyEv.mode, 'virtual');

    // ls at root
    const lsOutP = onceEvent(owner, 'terminal:output');
    const lsAck = await emitWithAck(owner, 'terminal:input', { projectId, data: 'ls\n' });
    assert.equal(lsAck.ok, true);
    const lsOut = await lsOutP;
    assert.match(lsOut.data, /src\//);

    // cd src -> pwd returns /src -> cat reads live Y.Doc content
    await emitWithAck(owner, 'terminal:input', { projectId, data: 'cd src\n' });
    const pwdOutP = onceEvent(owner, 'terminal:output');
    const pwdAck = await emitWithAck(owner, 'terminal:input', { projectId, data: 'pwd\n' });
    assert.equal(pwdAck.cwd, '/src');
    assert.match((await pwdOutP).data, /\/src/);

    const catOutP = onceEvent(owner, 'terminal:output');
    await emitWithAck(owner, 'terminal:input', { projectId, data: 'cat calc.py\n' });
    assert.match((await catOutP).data, /print\("live-yjs"\)/);

    // tree from /src -> returns back to / -> verify clear & echo & history & >500 chars rejection
    const treeOutP = onceEvent(owner, 'terminal:output');
    await emitWithAck(owner, 'terminal:input', { projectId, data: 'tree /\n' });
    assert.match((await treeOutP).data, /calc\.py/);

    const tooLongAck = await emitWithAck(owner, 'terminal:input', {
      projectId,
      data: 'echo ' + 'a'.repeat(505) + '\n',
    });
    assert.equal(tooLongAck.ok, false);
    assert.equal(tooLongAck.code, 'VALIDATION_ERROR');

    // Resize updates virtual session dimensions cleanly
    const resizeAck = await emitWithAck(owner, 'terminal:resize', { projectId, cols: 132, rows: 42 });
    assert.equal(resizeAck.ok, true);
    assert.equal(resizeAck.cols, 132);
    assert.equal(resizeAck.rows, 42);
    assert.equal(getTerminalSessionState(owner.id).cwd, '/src');

    // Clear command
    const clearOutP = onceEvent(owner, 'terminal:output');
    await emitWithAck(owner, 'terminal:input', { projectId, data: 'clear\n' });
    assert.equal((await clearOutP).clear, true);

    await emitWithAck(owner, 'terminal:close', { projectId });
    assert.equal(hasActiveTerminalSession(owner.id), false);
    owner.disconnect();
  });

  await t.test('2. run <file> --stdin routes through execution/history pipeline & broadcasts to project', async () => {
    const owner = connectClient(ownerToken);
    const viewer = connectClient(viewerToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(viewer, 'connect')]);
    await Promise.all([
      emitWithAck(owner, 'project:join', { projectId }),
      emitWithAck(viewer, 'project:join', { projectId }),
    ]);

    await emitWithAck(owner, 'terminal:open', { projectId });
    await emitWithAck(owner, 'terminal:input', { projectId, data: 'cd src\n' });

    const execStartedP = onceEvent(viewer, 'execution:started');
    const execFinishedP = onceEvent(viewer, 'execution:finished');
    const termOutP = onceEvent(owner, 'terminal:output');

    const runAck = await emitWithAck(owner, 'terminal:input', {
      projectId,
      data: 'run calc.py --stdin "42"\n',
    });
    assert.equal(runAck.ok, true);
    assert.ok(runAck.executionId);

    const [startedEv, finishedEv, termOut] = await Promise.all([
      execStartedP,
      execFinishedP,
      termOutP,
    ]);
    assert.equal(startedEv.fileId, calcFileId);
    assert.equal(finishedEv.execution.id, runAck.executionId);
    assert.equal(finishedEv.execution.stdout, 'TERM_RUN_OK:42\n');
    assert.match(termOut.data, /TERM_RUN_OK:42/);
    assert.match(termOut.data, /exited with code 0/);

    // Verify execution appears in REST Execution History with snapshot
    const histRes = await request(app)
      .get(`/api/v1/projects/${projectId}/executions/${runAck.executionId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    assert.equal(histRes.body.data.execution.stdin, '42');
    assert.equal(histRes.body.data.execution.filePath, '/src/calc.py');

    owner.disconnect();
    viewer.disconnect();
  });

  await t.test('3. Viewer rejection and live role downgrade termination', async () => {
    const viewer = connectClient(viewerToken);
    const editor = connectClient(editorToken);
    await Promise.all([onceEvent(viewer, 'connect'), onceEvent(editor, 'connect')]);
    await Promise.all([
      emitWithAck(viewer, 'project:join', { projectId }),
      emitWithAck(editor, 'project:join', { projectId }),
    ]);

    const viewerAck = await emitWithAck(viewer, 'terminal:open', { projectId });
    assert.equal(viewerAck.ok, false);
    assert.equal(viewerAck.code, 'FORBIDDEN');

    const edOpen = await emitWithAck(editor, 'terminal:open', { projectId });
    assert.equal(edOpen.ok, true);
    assert.equal(hasActiveTerminalSession(editor.id, projectId), true);

    const closedP = onceEvent(editor, 'terminal:closed');
    await request(app)
      .patch(`/api/v1/projects/${projectId}/collaborators/${editorReg.body.data.user.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'viewer' })
      .expect(200);

    const closedEv = await closedP;
    assert.equal(closedEv.reason, 'ROLE_DOWNGRADED');
    assert.equal(hasActiveTerminalSession(editor.id, projectId), false);

    // Restore editor role for later tests
    await request(app)
      .patch(`/api/v1/projects/${projectId}/collaborators/${editorReg.body.data.user.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'editor' })
      .expect(200);

    viewer.disconnect();
    editor.disconnect();
  });

  await t.test('4. Container PTY attachment, resize, 3-session cap, idle timeout, disconnect & sync-back cleanup', async () => {
    const resizeCalls = [];
    const writtenInputs = [];
    const activeStreams = [];
    let syncedBackCount = 0;

    setTerminalDependencies({
      getProjectEnvironment: async () => ({
        configured: true,
        status: 'ready',
        imageTag: 'devsync/proj-test:pty',
        envVars: { APP_MODE: 'test' },
      }),
      isDockerRunning: async () => true,
      syncProjectWorkspace: async (pid) => path.join(SERVER_ROOT, 'storage/workspaces', pid),
      ensureIsolatedProjectContainer: async () => ({
        exec: async () => {
          const stream = new Duplex({
            write(chunk, _enc, cb) {
              const s = chunk.toString('utf8');
              writtenInputs.push(s);
              stream.push(`pty-echo:${s}`);
              cb();
            },
            read() {},
          });
          activeStreams.push(stream);
          return {
            start: async () => stream,
            resize: async (dims) => {
              resizeCalls.push(dims);
            },
          };
        },
      }),
      syncWorkspaceToDb: async () => {
        syncedBackCount += 1;
        return { updatedCount: 0, createdCount: 0, skipped: [] };
      },
    });

    const sockets = [
      connectClient(ownerToken),
      connectClient(editorToken),
      connectClient(ownerToken),
      connectClient(editorToken),
    ];
    await Promise.all(sockets.map((s) => onceEvent(s, 'connect')));
    await Promise.all(sockets.map((s) => emitWithAck(s, 'project:join', { projectId })));

    // Open 3 PTY sessions (max 3 allowed per project)
    for (let i = 0; i < 3; i += 1) {
      const ack = await emitWithAck(sockets[i], 'terminal:open', {
        projectId,
        cols: 90,
        rows: 25,
        mode: 'container',
      });
      assert.equal(ack.ok, true);
      assert.equal(ack.mode, 'container');
    }

    // 4th PTY session hits LIMIT_EXCEEDED
    const fourthAck = await emitWithAck(sockets[3], 'terminal:open', {
      projectId,
      mode: 'container',
    });
    assert.equal(fourthAck.ok, false);
    assert.equal(fourthAck.code, 'LIMIT_EXCEEDED');

    // Interactive PTY input & output + resize
    const ptyOutP = onceEvent(sockets[0], 'terminal:output', (p) => p.data.includes('pty-echo:pwd'));
    await emitWithAck(sockets[0], 'terminal:input', { projectId, data: 'pwd\n' });
    const ptyOut = await ptyOutP;
    assert.match(ptyOut.data, /pty-echo:pwd/);

    await emitWithAck(sockets[0], 'terminal:resize', { projectId, cols: 140, rows: 45 });
    assert.ok(resizeCalls.some((r) => r.w === 140 && r.h === 45));

    // Close socket[0] cleanly and ensure disconnect of socket[1] cleans up
    await emitWithAck(sockets[0], 'terminal:close', { projectId });
    assert.equal(hasActiveTerminalSession(sockets[0].id), false);

    sockets[1].disconnect();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(hasActiveTerminalSession(sockets[1].id), false);

    // Wait for idle timeout (TERMINAL_IDLE_MS=120) on sockets[2]
    const idleClosedP = onceEvent(sockets[2], 'terminal:closed', (p) => p.reason === 'IDLE_TIMEOUT');
    const idleEv = await idleClosedP;
    assert.equal(idleEv.reason, 'IDLE_TIMEOUT');
    assert.equal(hasActiveTerminalSession(sockets[2].id), false);
    assert.ok(syncedBackCount >= 2, 'Expected controlled sync-back on PTY closes');

    for (const s of sockets) s.disconnect();
    // Clean temp workspace directory if created
    await fs.promises.rm(path.join(SERVER_ROOT, 'storage/workspaces', projectId), {
      recursive: true,
      force: true,
    });
  });
});
