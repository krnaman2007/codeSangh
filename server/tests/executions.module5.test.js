import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Duplex } from 'node:stream';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

test('Module 5: Isolated & Judge0 Execution, Bounded Polling, Fallbacks, Snapshots & Server-Side History Filters', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod5_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JUDGE0_POLL_INTERVAL_MS = '15';
  process.env.JUDGE0_POLL_TIMEOUT_MS = '200';
  process.env.JUDGE0_REQUEST_TIMEOUT_MS = '2000';
  process.env.ENV_EXEC_TIMEOUT_MS = '120';

  execFileSync('createdb', ['-h', 'localhost', testDbName], { stdio: 'pipe' });
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: prisma } = await import('../src/db/prisma.js');
  const { default: app } = await import('../src/app.js');
  const { resetRunRateLimiter } = await import('../src/utils/rateLimiter.js');
  const { setEnvironmentRepository } = await import('../src/services/environment.service.js');
  const { setContainerRunnerDependencies } = await import('../src/services/containerRunner.service.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');

  // Programmable local Judge0 HTTP test server implementing base64 + async polling (wait=false)
  let nextJudge0Scenario = null;
  const judge0Requests = [];
  const pollCounts = new Map();

  const judge0Server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/submissions')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        judge0Requests.push({ method: 'POST', url: req.url, body: parsed });
        if (nextJudge0Scenario?.submitStatus && nextJudge0Scenario.submitStatus !== 201) {
          res.writeHead(nextJudge0Scenario.submitStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Provider failure' }));
          return;
        }
        const token = `tok-${judge0Requests.length}`;
        pollCounts.set(token, {
          count: 0,
          scenario: nextJudge0Scenario || {},
          submitted: parsed,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token }));
      });
      return;
    }

    if (req.method === 'GET' && req.url?.startsWith('/submissions/')) {
      const tokenPart = req.url.split('/submissions/')[1].split('?')[0];
      const state = pollCounts.get(tokenPart);
      if (!state) {
        res.writeHead(404).end();
        return;
      }
      state.count += 1;
      const sc = state.scenario;

      // Simulate async queue/processing on first poll
      const pendingPolls = sc.pendingPolls ?? 1;
      if (state.count <= pendingPolls) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: { id: state.count === 1 ? 1 : 2, description: 'Processing' } }));
        return;
      }

      const b64 = (s) => (s === null || s === undefined ? null : Buffer.from(s, 'utf8').toString('base64'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: { id: sc.statusId ?? 3, description: sc.description ?? 'Accepted' },
          stdout: b64(sc.stdout ?? null),
          stderr: b64(sc.stderr ?? null),
          compile_output: b64(sc.compileOutput ?? null),
          time: 'time' in sc ? sc.time : '0.024',
          memory: 'memory' in sc ? sc.memory : 8192,
          exit_code: sc.exitCode ?? (sc.statusId === 3 || !sc.statusId ? 0 : 1),
        })
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => judge0Server.listen(0, '127.0.0.1', resolve));
  const judge0Url = `http://127.0.0.1:${judge0Server.address().port}`;
  process.env.JUDGE0_API_URL = judge0Url;
  process.env.JUDGE0_API_KEY = '';

  let cleanupDone = false;
  t.after(async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    setEnvironmentRepository(null);
    setContainerRunnerDependencies(null);
    await resetRateLimiters();
    resetRunRateLimiter();
    judge0Server.closeAllConnections?.();
    await new Promise((resolve) => judge0Server.close(resolve));
    await prisma.$disconnect();
    execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
  });

  const ownerReg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Owner M5', email: 'owner.m5@devsync.dev', password: 'Password123' })
    .expect(201);
  const ownerToken = ownerReg.body.data.accessToken;

  const projRes = await request(app)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Execution Engine Suite' })
    .expect(201);
  const projectId = projRes.body.data.project.id;

  const folderRes = await request(app)
    .post(`/api/v1/projects/${projectId}/folders`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'src' })
    .expect(201);
  const srcFolderId = folderRes.body.data.node.id;

  const jsFileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'index.js', language: 'javascript', parentId: srcFolderId, content: 'console.log("js");' })
    .expect(201);
  const jsFileId = jsFileRes.body.data.node.id;

  const pyFileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'script.py', language: 'python', parentId: srcFolderId, content: 'print(input())' })
    .expect(201);
  const pyFileId = pyFileRes.body.data.node.id;

  const javaFileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Main.java', language: 'java', content: 'public class Main { public static void main(String[] a) { System.out.println("java"); } }' })
    .expect(201);
  const javaFileId = javaFileRes.body.data.node.id;

  const cppFileRes = await request(app)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'main.cpp', language: 'cpp', content: '#include <iostream>\nint main(){ std::cout << "cpp"; }' })
    .expect(201);
  const cppFileId = cppFileRes.body.data.node.id;

  await t.test('1. All 4 runnable languages run via Judge0 base64 async polling with persisted source/stdin/path snapshots & 100KB cap', async () => {
    const cases = [
      { id: jsFileId, judge0Id: 63, stdin: 'in-js', stdout: 'out-js\n', time: '0.018', mem: 4120 },
      { id: pyFileId, judge0Id: 71, stdin: 'in-py', stdout: 'out-py\n', time: '0.031', mem: 9240 },
      { id: javaFileId, judge0Id: 62, stdin: 'in-java', stdout: 'out-java\n', time: '0.145', mem: 32000 },
      { id: cppFileId, judge0Id: 54, stdin: 'in-cpp', stdout: 'C'.repeat(120 * 1024), time: '0.011', mem: 3100 },
    ];

    for (const c of cases) {
      nextJudge0Scenario = {
        pendingPolls: 1,
        statusId: 3,
        description: 'Accepted',
        stdout: c.stdout,
        time: c.time,
        memory: c.mem,
        exitCode: 0,
      };
      const res = await request(app)
        .post(`/api/v1/projects/${projectId}/files/${c.id}/run`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ stdin: c.stdin })
        .expect(200);

      const exec = res.body.data.execution;
      assert.equal(exec.status, 'success');
      assert.equal(exec.backend, 'judge0');
      assert.equal(exec.languageId, c.judge0Id);
      assert.equal(exec.time, Number(c.time));
      assert.equal(exec.memory, c.mem);
      assert.equal(exec.exitCode, 0);
      assert.ok(Buffer.byteLength(exec.stdout, 'utf8') <= 100 * 1024);

      const lastSubmit = judge0Requests[judge0Requests.length - 1];
      assert.ok(lastSubmit.url.includes('base64_encoded=true&wait=false'));
      assert.equal(Buffer.from(lastSubmit.body.stdin, 'base64').toString('utf8'), c.stdin);

      const detailRes = await request(app)
        .get(`/api/v1/projects/${projectId}/executions/${exec.id}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      assert.equal(detailRes.body.data.execution.stdin, c.stdin);
      assert.ok(detailRes.body.data.execution.sourceCode.length > 0);
      assert.ok(detailRes.body.data.execution.filePath);
    }
  });

  await t.test('2. Compile error, runtime error, program timeout, polling timeout & provider failure handled explicitly', async () => {
    // Compile error (Judge0 status 6)
    nextJudge0Scenario = {
      statusId: 6,
      description: 'Compilation Error',
      compileOutput: 'main.cpp:1:10: error: missing semicolon',
      time: null,
      memory: null,
      exitCode: 1,
    };
    const compRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${cppFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);
    assert.equal(compRes.body.data.execution.status, 'compilation_error');
    assert.match(compRes.body.data.execution.compileOutput, /missing semicolon/);
    assert.equal(compRes.body.data.execution.memory, null);

    // Runtime error (Judge0 status 11)
    nextJudge0Scenario = {
      statusId: 11,
      description: 'Runtime Error (NZEC)',
      stderr: 'ZeroDivisionError: division by zero',
      time: '0.020',
      memory: 6400,
      exitCode: 1,
    };
    const rtRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${pyFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);
    assert.equal(rtRes.body.data.execution.status, 'error');
    assert.match(rtRes.body.data.execution.stderr, /ZeroDivisionError/);

    // Time Limit Exceeded (Judge0 status 5)
    nextJudge0Scenario = {
      statusId: 5,
      description: 'Time Limit Exceeded',
      stderr: 'Time limit exceeded',
      time: '5.000',
      memory: 128000,
      exitCode: 124,
    };
    const tleRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);
    assert.equal(tleRes.body.data.execution.status, 'timeout');

    // Bounded polling timeout (stays in Processing past JUDGE0_POLL_TIMEOUT_MS=200ms) -> 504 EXECUTION_FAILED
    nextJudge0Scenario = { pendingPolls: 999 };
    const pollTimeoutRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(504);
    assert.equal(pollTimeoutRes.body.error.code, 'EXECUTION_FAILED');

    // Provider 503 / 500 failure -> explicit 503 JUDGE0_UNAVAILABLE
    nextJudge0Scenario = { submitStatus: 503 };
    const provFailRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(503);
    assert.equal(provFailRes.body.error.code, 'JUDGE0_UNAVAILABLE');
  });

  await t.test('3. Environment container selection, timeout, Docker-down fallback to Judge0 & explicit 503 when both down', async () => {
    resetRunRateLimiter();
    nextJudge0Scenario = { statusId: 3, stdout: 'judge0-fallback\n', time: '0.010', memory: 4000, exitCode: 0 };

    setEnvironmentRepository({
      get: async () => ({
        configured: true,
        projectId,
        runtime: 'node',
        runtimeVersion: '20',
        dependencies: [],
        envVars: { TEST_VAR: '1' },
        setupCommand: null,
        runCommand: null,
        executionMode: 'environment',
        imageTag: 'devsync/proj-test:abc123',
        status: 'ready',
      }),
    });

    // Mock isolated container runtime running cleanly
    let containerOptsCaptured = null;
    let fakeTimeoutMode = false;
    setContainerRunnerDependencies({
      isDockerRunning: async () => true,
      docker: {
        getContainer: () => ({
          inspect: async () => {
            throw new Error('Not created yet');
          },
          exec: async () => ({
            start: async () => {
              const s = new Duplex({
                write(_chunk, _enc, cb) {
                  cb();
                },
                read() {},
              });
              setImmediate(() => {
                if (!fakeTimeoutMode) {
                  s.push(Buffer.from('CONTAINER_OK\n'));
                  s.push(null);
                }
              });
              return s;
            },
            inspect: async () => ({ ExitCode: 0 }),
          }),
        }),
        createContainer: async (opts) => {
          containerOptsCaptured = opts;
          return {
            start: async () => {},
            exec: async () => ({
              start: async () => {
                const s = new Duplex({
                  write(_chunk, _enc, cb) {
                    cb();
                  },
                  read() {},
                });
                setImmediate(() => {
                  if (!fakeTimeoutMode) {
                    s.push(Buffer.from('CONTAINER_OK\n'));
                    s.push(null);
                  }
                });
                return s;
              },
              inspect: async () => ({ ExitCode: 0 }),
            }),
          };
        },
        modem: null,
      },
    });

    const envRunRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ stdin: 'cnt-in' })
      .expect(200);

    assert.equal(envRunRes.body.data.execution.backend, 'environment');
    assert.equal(envRunRes.body.data.execution.status, 'success');
    assert.equal(envRunRes.body.data.execution.stdout, 'CONTAINER_OK\n');
    assert.equal(envRunRes.body.data.execution.memory, null);
    assert.equal(containerOptsCaptured.HostConfig.NetworkMode, 'none');
    assert.equal(containerOptsCaptured.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(containerOptsCaptured.HostConfig.CapDrop, ['ALL']);
    assert.deepEqual(containerOptsCaptured.HostConfig.SecurityOpt, ['no-new-privileges']);

    // Container timeout (ENV_EXEC_TIMEOUT_MS=120) -> status 'timeout'
    fakeTimeoutMode = true;
    const cntTimeoutRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);
    assert.equal(cntTimeoutRes.body.data.execution.backend, 'environment');
    assert.equal(cntTimeoutRes.body.data.execution.status, 'timeout');
    fakeTimeoutMode = false;

    // Documented fallback: Docker unavailable + Judge0 configured -> falls back to Judge0
    setContainerRunnerDependencies({
      isDockerRunning: async () => false,
    });
    const fallbackRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(200);
    assert.equal(fallbackRes.body.data.execution.backend, 'judge0');
    assert.equal(fallbackRes.body.data.execution.stdout, 'judge0-fallback\n');
    assert.equal(fallbackRes.body.data.fallback.reason, 'DOCKER_UNAVAILABLE');

    // Both Docker AND Judge0 unavailable -> explicit 503 DOCKER_UNAVAILABLE (NO host fallback!)
    const prevUrl = process.env.JUDGE0_API_URL;
    process.env.JUDGE0_API_URL = 'https://judge0-ce.p.rapidapi.com';
    process.env.JUDGE0_API_KEY = '';
    const bothDownRes = await request(app)
      .post(`/api/v1/projects/${projectId}/files/${jsFileId}/run`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(503);
    assert.equal(bothDownRes.body.error.code, 'DOCKER_UNAVAILABLE');

    process.env.JUDGE0_API_URL = prevUrl;
    setEnvironmentRepository(null);
    setContainerRunnerDependencies(null);
  });

  await t.test('4. Server-side history filters, pagination & surviving snapshots after file deletion', async () => {
    // Filter by fileId
    const pyOnly = await request(app)
      .get(`/api/v1/projects/${projectId}/executions`)
      .query({ fileId: pyFileId })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    assert.ok(pyOnly.body.data.total >= 2);
    assert.equal(pyOnly.body.data.executions.every((e) => e.fileId === pyFileId), true);

    // Filter by status=compilation_error
    const compOnly = await request(app)
      .get(`/api/v1/projects/${projectId}/executions`)
      .query({ status: 'compilation_error' })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    assert.equal(compOnly.body.data.total, 1);
    assert.equal(compOnly.body.data.executions[0].status, 'compilation_error');

    // Filter by status=errors (non-success statuses)
    const errOnly = await request(app)
      .get(`/api/v1/projects/${projectId}/executions`)
      .query({ status: 'errors', range: '24h' })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    assert.ok(errOnly.body.data.total >= 4);
    assert.equal(errOnly.body.data.executions.every((e) => e.status !== 'success'), true);

    // Pagination page 1 & page 2 (limit=2)
    const page1 = await request(app)
      .get(`/api/v1/projects/${projectId}/executions`)
      .query({ limit: 2, offset: 0 })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const page2 = await request(app)
      .get(`/api/v1/projects/${projectId}/executions`)
      .query({ limit: 2, offset: 2 })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    assert.equal(page1.body.data.executions.length, 2);
    assert.equal(page2.body.data.executions.length, 2);
    assert.notEqual(page1.body.data.executions[0].id, page2.body.data.executions[0].id);

    // Delete script.py -> execution snapshots survive with sourceCode, stdin, fileName & filePath intact
    const targetExecId = pyOnly.body.data.executions[0].id;
    await request(app)
      .delete(`/api/v1/projects/${projectId}/nodes/${pyFileId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const postDelDetail = await request(app)
      .get(`/api/v1/projects/${projectId}/executions/${targetExecId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    assert.equal(postDelDetail.body.data.execution.fileName, 'script.py');
    assert.equal(postDelDetail.body.data.execution.filePath, '/src/script.py');
    assert.ok(postDelDetail.body.data.execution.sourceCode.includes('print(input())'));
  });
});
