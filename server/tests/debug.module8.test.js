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

test('Module 8: Collaborative Container DAP Debugger (JS/Py/Java/C++, 409 Active, 2-User Stepping, Viewer Denial, Stale, Exit, Restart, Idle & Recovery)', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod8_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.DEBUG_IDLE_MS = '120';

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
    DapMessageParser,
    encodeDapMessage,
    setDebugDependencies,
    stopProjectDebugRuntimes,
    recoverInterruptedRuntimeState,
  } = await import('../src/services/debug.service.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');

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

  // Recorded adapter telemetry across tests
  const spawnedExecCmds = [];
  const dapReceivedCommands = [];
  let activeFakeStream = null;
  let stepLine = 3;
  let counterVal = 1;

  function createFakeDapDuplex() {
    const stream = new Duplex({
      write(chunk, _enc, cb) {
        parser.push(chunk);
        cb();
      },
      read() {},
    });

    const parser = new DapMessageParser((msg) => {
      dapReceivedCommands.push(msg);
      const sendResp = (body = {}, success = true, message = undefined) => {
        stream.push(
          encodeDapMessage({
            seq: Math.floor(Math.random() * 100000),
            type: 'response',
            request_seq: msg.seq,
            command: msg.command,
            success,
            ...(message ? { message } : {}),
            body,
          })
        );
      };
      const sendEvent = (event, body = {}) => {
        stream.push(
          encodeDapMessage({
            seq: Math.floor(Math.random() * 100000),
            type: 'event',
            event,
            body,
          })
        );
      };

      switch (msg.command) {
        case 'initialize':
          sendResp({ supportsConfigurationDoneRequest: true, supportsRestartRequest: true });
          break;
        case 'setBreakpoints':
          sendResp({
            breakpoints: (msg.arguments?.breakpoints || []).map((b) => ({
              line: b.line,
              verified: true,
            })),
          });
          break;
        case 'configurationDone':
          sendResp();
          break;
        case 'launch':
          sendResp();
          setImmediate(() => {
            sendEvent('output', { category: 'stdout', output: 'Debugger attached\n' });
            sendEvent('stopped', { reason: 'breakpoint', threadId: 1 });
          });
          break;
        case 'stackTrace':
          sendResp({
            stackFrames: [
              { id: 1, name: 'main', source: { name: 'app.js', path: '/workspace/app.js' }, line: stepLine, column: 1 },
            ],
            totalFrames: 1,
          });
          break;
        case 'scopes':
          sendResp({ scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] });
          break;
        case 'variables':
          sendResp({
            variables: [
              { name: 'special variables', value: '', variablesReference: 202 },
              { name: 'counter', value: String(counterVal), type: 'number' },
              { name: 'huge', value: 'X'.repeat(3000), type: 'string' },
            ],
          });
          break;
        case 'evaluate':
          sendResp({
            result: msg.arguments?.expression === 'counter * 10' ? String(counterVal * 10) : '42',
            type: 'string',
            variablesReference: 0,
          });
          break;
        case 'next':
        case 'stepIn':
        case 'stepOut':
          stepLine += 1;
          counterVal += 1;
          sendResp();
          setImmediate(() => {
            sendEvent('stopped', { reason: 'step', threadId: 1 });
          });
          break;
        case 'continue':
          sendResp({ allThreadsContinued: true });
          setImmediate(() => {
            sendEvent('continued', { allThreadsContinued: true });
          });
          break;
        case 'restart':
          stepLine = 3;
          sendResp();
          setImmediate(() => {
            sendEvent('stopped', { reason: 'entry', threadId: 1 });
          });
          break;
        case 'disconnect':
          sendResp();
          break;
        default:
          sendResp();
      }
    });

    activeFakeStream = { stream, emitEvent: (ev, body) => stream.push(encodeDapMessage({ seq: 99999, type: 'event', event: ev, body })) };
    return stream;
  }

  let cleaned = false;
  t.after(async () => {
    if (cleaned) return;
    cleaned = true;
    setDebugDependencies(null);
    for (const sock of openClients) {
      try {
        sock.disconnect();
      } catch {
        // Ignore
      }
    }
    yjsManager.destroyAll();
    await resetRateLimiters();
    io.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await prisma.$disconnect();
    execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
  });

  // Register Owner, Editor, Viewer
  const ownerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Owner M8', email: 'owner.m8@devsync.dev', password: 'Password123' })
    .expect(201);
  const editorReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Editor M8', email: 'editor.m8@devsync.dev', password: 'Password123' })
    .expect(201);
  const viewerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Viewer M8', email: 'viewer.m8@devsync.dev', password: 'Password123' })
    .expect(201);

  const ownerToken = ownerReg.body.data.accessToken;
  const editorToken = editorReg.body.data.accessToken;
  const viewerToken = viewerReg.body.data.accessToken;

  const projRes = await request(app)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'DAP Suite' })
    .expect(201);
  const projectId = projRes.body.data.project.id;

  await request(app)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: 'editor.m8@devsync.dev', role: 'editor' })
    .expect(201);
  await request(app)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: 'viewer.m8@devsync.dev', role: 'viewer' })
    .expect(201);

  const createFile = async (name, language, content) => {
    const res = await request(app)
      .post(`/api/v1/projects/${projectId}/files`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name, language, content })
      .expect(201);
    return res.body.data.node;
  };

  const jsFile = await createFile('app.js', 'javascript', 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\nconsole.log("done");');
  const pyFile = await createFile('app.py', 'python', 'x = 10\ny = 20\nprint(x + y)');
  const javaFile = await createFile('Main.java', 'java', 'public class Main { public static void main(String[] args) { System.out.println(1); } }');
  const cppFile = await createFile('main.cpp', 'cpp', '#include <iostream>\nint main(){ int x=1; return 0; }');

  setDebugDependencies({
    isDockerRunning: async () => true,
    getProjectEnvironment: async () => ({ configured: false }),
    syncProjectWorkspace: async (pid) => path.join(SERVER_ROOT, 'storage/workspaces', pid),
    ensureIsolatedProjectContainer: async () => ({
      exec: async ({ Cmd }) => {
        spawnedExecCmds.push(Cmd);
        const cmdStr = Array.isArray(Cmd) ? Cmd.join(' ') : String(Cmd);
        if (cmdStr.includes('javac -g') || cmdStr.includes('g++ -g')) {
          const compileStream = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
          setImmediate(() => compileStream.push(null));
          return { start: async () => compileStream, inspect: async () => ({ ExitCode: 0 }) };
        }
        const stream = createFakeDapDuplex();
        return { start: async () => stream, inspect: async () => ({ ExitCode: 0 }) };
      },
    }),
  });

  await t.test('1. All 4 languages launch DAP adapters inside containers (with javac -g / g++ -g -O0) & 409 rejects 2nd active session', async () => {
    for (const file of [pyFile, javaFile, cppFile]) {
      const startRes = await request(app)
        .post(`/api/v1/projects/${projectId}/files/${file.id}/debug`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({})
        .expect(201);

      const sessionId = startRes.body.data.debugSession?.id || startRes.body.data.session?.id;
      assert.ok(sessionId);

      // Verify 2nd active session rejected with 409 DEBUG_SESSION_ACTIVE carrying activeSessionId
      const conflictRes = await request(app)
        .post(`/api/v1/projects/${projectId}/files/${jsFile.id}/debug`)
        .set('Authorization', `Bearer ${editorToken}`)
        .send({})
        .expect(409);
      assert.equal(conflictRes.body.error.code, 'DEBUG_SESSION_ACTIVE');
      assert.equal(conflictRes.body.error.details?.[0]?.activeSessionId, sessionId);

      await request(app)
        .delete(`/api/v1/projects/${projectId}/debug/sessions/${sessionId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(204);
    }

    assert.ok(spawnedExecCmds.some((c) => c.join(' ').includes('debugpy.adapter')));
    assert.ok(spawnedExecCmds.some((c) => c.join(' ').includes('javac -g')));
    assert.ok(spawnedExecCmds.some((c) => c.join(' ').includes('g++ -g -O0')));
    assert.ok(spawnedExecCmds.some((c) => c.join(' ').includes('gdb --interpreter=dap')));
  });

  await t.test('2. Breakpoint variants, two-user stepping, variables/scopes/watch/eval, viewer denial, stale warning, restart & exit', async () => {
    // Save enabled conditional breakpoint + disabled breakpoint via PUT /breakpoints
    const bpPut = await request(app)
      .put(`/api/v1/projects/${projectId}/files/${jsFile.id}/breakpoints`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        breakpoints: [
          { line: 3, condition: 'counter > 0', logMessage: 'hit', enabled: true },
          { line: 4, enabled: false },
        ],
      })
      .expect(200);
    assert.equal(bpPut.body.data.breakpoints.length, 2);

    // Viewer cannot replace breakpoints or start debug
    await request(app)
      .put(`/api/v1/projects/${projectId}/files/${jsFile.id}/breakpoints`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ breakpoints: [2] })
      .expect(403);
    await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFile.id}/debug`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({})
      .expect(403);

    const owner = connectClient(ownerToken);
    const editor = connectClient(editorToken);
    const viewer = connectClient(viewerToken);
    await Promise.all([onceEvent(owner, 'connect'), onceEvent(editor, 'connect'), onceEvent(viewer, 'connect')]);
    await Promise.all([
      emitWithAck(owner, 'project:join', { projectId }),
      emitWithAck(editor, 'project:join', { projectId }),
      emitWithAck(viewer, 'project:join', { projectId }),
    ]);

    const startedBroadcastP = onceEvent(editor, 'debug:started');
    const startRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFile.id}/debug`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(201);
    const sessionId = startRes.body.data.session.id;
    await startedBroadcastP;

    // Owner joins -> triggers initialize -> setBreakpoints (only enabled bp line 3!) -> configurationDone -> launch -> stopped!
    const ownerStoppedP = onceEvent(owner, 'debug:event', (e) => e.event === 'stopped');
    const ownerJoinAck = await emitWithAck(owner, 'debug:join', { sessionId });
    assert.equal(ownerJoinAck.ok, true);
    assert.equal(ownerJoinAck.role, 'owner');

    const firstStop = await ownerStoppedP;
    assert.equal(firstStop.body.line, 3);
    assert.equal(firstStop.body.variables.counter, '1');
    assert.ok(firstStop.body.variables.huge.includes('[truncated]'));
    assert.equal(firstStop.body.variables['special variables'], undefined);

    // Assert only enabled breakpoint (line 3) was sent to DAP setBreakpoints
    const setBpCmd = [...dapReceivedCommands].reverse().find((c) => c.command === 'setBreakpoints' && c.arguments.breakpoints.length > 0);
    assert.equal(setBpCmd.arguments.breakpoints.length, 1);
    assert.equal(setBpCmd.arguments.breakpoints[0].line, 3);
    assert.equal(setBpCmd.arguments.breakpoints[0].condition, 'counter > 0');

    // Editor & Viewer join
    const [edJoin, vwJoin] = await Promise.all([
      emitWithAck(editor, 'debug:join', { sessionId }),
      emitWithAck(viewer, 'debug:join', { sessionId }),
    ]);
    assert.equal(edJoin.ok, true);
    assert.equal(vwJoin.ok, true);
    assert.equal(vwJoin.role, 'viewer');

    // Viewer cannot step or evaluate
    const viewerStepAck = await emitWithAck(viewer, 'debug:request', { sessionId, command: 'next' });
    assert.equal(viewerStepAck.ok, false);
    assert.equal(viewerStepAck.code, 'FORBIDDEN');

    // Non-whitelisted command rejected
    const badCmdAck = await emitWithAck(owner, 'debug:request', { sessionId, command: 'launch' });
    assert.equal(badCmdAck.ok, false);
    assert.equal(badCmdAck.code, 'FORBIDDEN');

    // Two-user stepping: Editor steps next -> Owner sees stopped at line 4 by Editor M8!
    const edStepSeenByViewerP = onceEvent(viewer, 'debug:event', (e) => e.event === 'stopped' && e.body.line === 4);
    const edStepAck = await emitWithAck(editor, 'debug:request', { sessionId, command: 'next' });
    assert.equal(edStepAck.ok, true);
    const edStepEv = await edStepSeenByViewerP;
    assert.equal(edStepEv.by, 'Editor M8');
    assert.equal(edStepEv.body.variables.counter, '2');

    // Shared Watch & Evaluate
    const watchEvP = onceEvent(viewer, 'debug:event', (e) => e.event === 'watch-updated');
    const evalAck = await emitWithAck(owner, 'debug:request', {
      sessionId,
      command: 'evaluate',
      arguments: { expression: 'counter * 10', context: 'watch', watchAction: 'add' },
    });
    assert.equal(evalAck.ok, true);
    assert.equal(evalAck.result.result, '20');
    const watchEv = await watchEvP;
    assert.equal(watchEv.body.watchResults['counter * 10'], '20');

    // File edit during active session triggers stale-code warning -> Restart clears stale flag
    const staleP = onceEvent(editor, 'debug:event', (e) => e.event === 'stale');
    await request(app)
      .put(`/api/v1/projects/${projectId}/files/${jsFile.id}/content`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ content: 'const a = 99;\nconsole.log(a);\n' })
      .expect(200);
    const staleEv = await staleP;
    assert.equal(staleEv.body.staleCode, true);

    const restartedP = onceEvent(editor, 'debug:event', (e) => e.event === 'restarted');
    const restartAck = await emitWithAck(owner, 'debug:request', { sessionId, command: 'restart' });
    assert.equal(restartAck.ok, true);
    assert.equal((await restartedP).body.staleCode, false);

    // Program exit terminates session cleanly and emits debug:ended
    const exitedP = onceEvent(viewer, 'debug:ended', (e) => e.reason === 'exited');
    activeFakeStream.emitEvent('exited', { exitCode: 0 });
    const endedEv = await exitedP;
    assert.equal(endedEv.exitCode, 0);

    owner.disconnect();
    editor.disconnect();
    viewer.disconnect();
  });

  await t.test('3. Idle timeout cleanup when room empties & server restart recovery', async () => {
    const startRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFile.id}/debug`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(201);
    const idleSessId = startRes.body.data.session.id;

    const owner = connectClient(ownerToken);
    await onceEvent(owner, 'connect');
    await emitWithAck(owner, 'project:join', { projectId });
    await emitWithAck(owner, 'debug:join', { sessionId: idleSessId });

    // Owner leaves debug room -> triggers DEBUG_IDLE_MS (120ms) timer
    const idleEndP = onceEvent(owner, 'debug:ended', (e) => e.reason === 'idle_timeout');
    await emitWithAck(owner, 'debug:leave', { sessionId: idleSessId });
    const idleEv = await idleEndP;
    assert.equal(idleEv.sessionId, idleSessId);
    owner.disconnect();

    // Server restart recovery: simulate interrupted running session + building env -> mark failed on boot recovery
    const orphanSess = await prisma.debugSession.create({
      data: {
        projectId,
        fileId: jsFile.id,
        startedById: ownerReg.body.data.user.id,
        language: 'javascript',
        adapter: 'js-debug',
        status: 'running',
      },
    });
    await prisma.projectEnvironment.create({
      data: {
        projectId,
        runtime: 'node',
        runtimeVersion: '20',
        status: 'building',
        buildLog: '[Build started]\n',
      },
    });

    await recoverInterruptedRuntimeState();

    const recoveredSess = await prisma.debugSession.findUnique({ where: { id: orphanSess.id } });
    assert.equal(recoveredSess.status, 'failed');
    assert.equal(recoveredSess.stopReason, 'server_restarted');

    const recoveredEnv = await prisma.projectEnvironment.findUnique({ where: { projectId } });
    assert.equal(recoveredEnv.status, 'failed');
    assert.match(recoveredEnv.buildLog, /Server restarted/);

    await stopProjectDebugRuntimes(projectId);
    await fs.promises.rm(path.join(SERVER_ROOT, 'storage/workspaces', projectId), {
      recursive: true,
      force: true,
    });
  });

  await t.test('4. debugpy-style DAP ordering: initialize -> launch -> initialized event -> setBreakpoints -> configurationDone -> launch response', async () => {
    let launchReq = null;
    let serverSpawned = false;
    let sawTelemetryInOutput = false;
    const order = [];

    setDebugDependencies({
      isDockerRunning: async () => true,
      getProjectEnvironment: async () => ({ configured: false }),
      syncProjectWorkspace: async (pid) => path.join(SERVER_ROOT, 'storage/workspaces', pid),
      ensureIsolatedProjectContainer: async () => ({
        exec: async () => {
          const stream = new Duplex({
            write(chunk, _enc, cb) {
              strictParser.push(chunk);
              cb();
            },
            read() {},
          });
          const strictParser = new DapMessageParser((msg) => {
            order.push(msg.command);
            const sendResp = (seq, cmd, body = {}, success = true, message = undefined) => {
              stream.push(
                encodeDapMessage({
                  seq: Math.floor(Math.random() * 100000),
                  type: 'response',
                  request_seq: seq,
                  command: cmd,
                  success,
                  ...(message ? { message } : {}),
                  body,
                })
              );
            };
            const sendEvent = (event, body = {}) => {
              stream.push(
                encodeDapMessage({
                  seq: Math.floor(Math.random() * 100000),
                  type: 'event',
                  event,
                  body,
                })
              );
            };

            if (msg.command === 'initialize') {
              sendEvent('output', { category: 'telemetry', output: 'ptvsddebugpy' });
              sendResp(msg.seq, 'initialize', { supportsConfigurationDoneRequest: true });
            } else if (msg.command === 'launch') {
              // Strictly mimics debugpy: launch spawns server -> emits 'initialized' -> waits for configurationDone before responding!
              launchReq = msg.seq;
              serverSpawned = true;
              setImmediate(() => sendEvent('initialized'));
            } else if (msg.command === 'setBreakpoints') {
              if (!serverSpawned) {
                sendResp(msg.seq, 'setBreakpoints', {}, false, 'Server is not available in Session[1]');
                return;
              }
              sendResp(msg.seq, 'setBreakpoints', { breakpoints: [] });
            } else if (msg.command === 'configurationDone') {
              sendResp(msg.seq, 'configurationDone');
              if (launchReq !== null) {
                sendResp(launchReq, 'launch');
              }
              setImmediate(() => sendEvent('stopped', { reason: 'entry', threadId: 1 }));
            } else if (msg.command === 'stackTrace') {
              sendResp(msg.seq, 'stackTrace', {
                stackFrames: [{ id: 1, name: '<module>', source: { name: 'app.py', path: '/workspace/app.py' }, line: 1, column: 1 }],
              });
            } else if (msg.command === 'scopes') {
              sendResp(msg.seq, 'scopes', { scopes: [] });
            } else {
              sendResp(msg.seq, msg.command);
            }
          });
          return { start: async () => stream, inspect: async () => ({ ExitCode: 0 }) };
        },
      }),
    });

    const startRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${pyFile.id}/debug`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(201);
    const pySessId = startRes.body.data.session.id;

    const owner = connectClient(ownerToken);
    await onceEvent(owner, 'connect');
    await emitWithAck(owner, 'project:join', { projectId });
    owner.on('debug:event', (ev) => {
      if (ev.event === 'output' && String(ev.body?.output || '').includes('ptvsddebugpy')) {
        sawTelemetryInOutput = true;
      }
    });

    const stoppedP = onceEvent(owner, 'debug:event', (e) => e.event === 'stopped');
    const joinAck = await emitWithAck(owner, 'debug:join', { sessionId: pySessId });
    assert.equal(joinAck.ok, true);
    const stopEv = await stoppedP;
    assert.equal(stopEv.body.line, 1);
    assert.equal(sawTelemetryInOutput, false);
    assert.deepEqual([...new Set(order)].slice(0, 4), ['initialize', 'launch', 'setBreakpoints', 'configurationDone']);

    await request(app)
      .delete(`/api/v1/projects/${projectId}/debug/sessions/${pySessId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(204);

    owner.disconnect();
    await fs.promises.rm(path.join(SERVER_ROOT, 'storage/workspaces', projectId), {
      recursive: true,
      force: true,
    });
  });
});
