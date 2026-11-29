import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import * as Y from 'yjs';
import { io as ioClient } from 'socket.io-client';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Seed User',
      GIT_AUTHOR_EMAIL: 'seed@devsync.io',
      GIT_COMMITTER_NAME: 'Seed User',
      GIT_COMMITTER_EMAIL: 'seed@devsync.io',
    },
    encoding: 'utf8',
  });
}

function pktLine(str) {
  const len = (4 + Buffer.byteLength(str)).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), Buffer.from(str, 'utf8')]);
}

function startSmartGitHttpServer({ repoDir, getExpectedToken }) {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const expected = getExpectedToken();
    if (expected) {
      const auth = req.headers.authorization || '';
      const raw = auth.startsWith('Basic ')
        ? Buffer.from(auth.slice(6), 'base64').toString('utf8')
        : '';
      const providedToken = raw.includes(':') ? raw.split(':')[0] || raw.split(':')[1] : raw;
      if (providedToken !== expected && raw !== `${expected}:`) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' });
        res.end('Unauthorized');
        return;
      }
    }

    if (req.method === 'GET' && reqUrl.pathname.endsWith('/info/refs')) {
      const service = reqUrl.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
        res.writeHead(400).end('Unsupported service');
        return;
      }
      const subcmd = service.replace(/^git-/, '');
      const child = spawn('git', [subcmd, '--stateless-rpc', '--advertise-refs', repoDir]);
      const chunks = [];
      child.stdout.on('data', (c) => chunks.push(c));
      child.on('close', (code) => {
        if (code !== 0) {
          res.writeHead(500).end('git advertise failed');
          return;
        }
        res.writeHead(200, {
          'Content-Type': `application/x-${service}-advertisement`,
          'Cache-Control': 'no-cache',
        });
        res.end(
          Buffer.concat([pktLine(`# service=${service}\n`), Buffer.from('0000'), ...chunks])
        );
      });
      return;
    }

    if (
      req.method === 'POST' &&
      (reqUrl.pathname.endsWith('/git-upload-pack') || reqUrl.pathname.endsWith('/git-receive-pack'))
    ) {
      const service = reqUrl.pathname.endsWith('/git-upload-pack')
        ? 'git-upload-pack'
        : 'git-receive-pack';
      const subcmd = service.replace(/^git-/, '');
      const child = spawn('git', [subcmd, '--stateless-rpc', repoDir]);
      req.pipe(child.stdin);
      res.writeHead(200, {
        'Content-Type': `application/x-${service}-result`,
        'Cache-Control': 'no-cache',
      });
      child.stdout.pipe(res);
      return;
    }

    res.writeHead(404).end('Not found');
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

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

test('Module 9: Git Sync (DB/Yjs/Disk), Checkout-to-Live-Editor, Conflicts, Dirty Checkout, Binaries, Limits, RBAC & Credentials', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod9_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;
  const tempRoot = fs.mkdtempSync(path.join('/tmp', `devsync-mod9-${process.pid}-`));
  const gitDataDir = path.join(tempRoot, 'git-repos');
  const bareRepoDir = path.join(tempRoot, 'remote.git');
  const seedWorkDir = path.join(tempRoot, 'seed-work');
  const deepBareDir = path.join(tempRoot, 'deep-remote.git');
  const deepSeedDir = path.join(tempRoot, 'deep-seed');

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_DATA_DIR = gitDataDir;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'mod9-test-access-secret-123456';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'mod9-test-refresh-secret-123456';

  execFileSync('createdb', [testDbName]);
  execFileSync('npx', ['prisma', 'db', 'push', '--force-reset', '--accept-data-loss'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  // Prepare bare repo with nested files + PNG binary asset
  fs.mkdirSync(bareRepoDir, { recursive: true });
  runGit(bareRepoDir, ['init', '--bare']);
  runGit(bareRepoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

  fs.mkdirSync(path.join(seedWorkDir, 'src', 'utils'), { recursive: true });
  fs.mkdirSync(path.join(seedWorkDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(seedWorkDir, 'README.md'), '# Mod9 Repo\n');
  fs.writeFileSync(path.join(seedWorkDir, 'src', 'utils', 'math.js'), 'export const add = (a, b) => a + b;\n');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xfe]);
  fs.writeFileSync(path.join(seedWorkDir, 'assets', 'logo.png'), pngBytes);

  runGit(seedWorkDir, ['init', '-b', 'main']);
  runGit(seedWorkDir, ['add', '.']);
  runGit(seedWorkDir, ['commit', '-m', 'Initial repo with binary']);
  runGit(seedWorkDir, ['remote', 'add', 'origin', bareRepoDir]);
  runGit(seedWorkDir, ['push', '-u', 'origin', 'main']);

  // Prepare deep repo (>8 nested folders) to test limit rollback
  fs.mkdirSync(deepBareDir, { recursive: true });
  runGit(deepBareDir, ['init', '--bare']);
  runGit(deepBareDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const deepFolder = path.join(deepSeedDir, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9');
  fs.mkdirSync(deepFolder, { recursive: true });
  fs.writeFileSync(path.join(deepFolder, 'too-deep.txt'), 'nope\n');
  runGit(deepSeedDir, ['init', '-b', 'main']);
  runGit(deepSeedDir, ['add', '.']);
  runGit(deepSeedDir, ['commit', '-m', 'Too deep commit']);
  runGit(deepSeedDir, ['remote', 'add', 'origin', deepBareDir]);
  runGit(deepSeedDir, ['push', '-u', 'origin', 'main']);

  let activeRepoDir = bareRepoDir;
  let expectedToken = 'tok-initial-secret';
  const gitHttpServer = await startSmartGitHttpServer({
    repoDir: bareRepoDir,
    getExpectedToken: () => expectedToken,
  });
  // Separate server for deep repo (no auth)
  const deepHttpServer = await startSmartGitHttpServer({
    repoDir: deepBareDir,
    getExpectedToken: () => null,
  });

  const remotePort = gitHttpServer.address().port;
  const deepPort = deepHttpServer.address().port;
  const remoteUrl = `http://127.0.0.1:${remotePort}/repo.git`;
  const deepUrl = `http://127.0.0.1:${deepPort}/deep.git`;

  const { default: app } = await import('../src/app.js');
  const { initSocketServer } = await import('../src/sockets/index.js');
  const { yjsManager } = await import('../src/sockets/yjsManager.js');
  const { default: prisma } = await import('../src/db/prisma.js');

  const httpServer = http.createServer(app);
  initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    yjsManager.destroyAll();
    if (global.io) await new Promise((r) => global.io.close(r));
    else await new Promise((r) => httpServer.close(r));
    await new Promise((r) => gitHttpServer.close(r));
    await new Promise((r) => deepHttpServer.close(r));
    await prisma.$disconnect();
    execFileSync('dropdb', ['--if-exists', testDbName]);
    fs.rmSync(tempRoot, { recursive: true, force: true });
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

  const owner = await registerUser('owner-m9@devsync.io', 'Owner Nine');
  const editor = await registerUser('editor-m9@devsync.io', 'Editor Nine');
  const viewer = await registerUser('viewer-m9@devsync.io', 'Viewer Nine');

  // Create cloned project + empty project for clone rollback tests
  const projRes = await request(httpServer)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ name: 'Mod9 Git Workspace' });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.data.project.id;

  const deepProjRes = await request(httpServer)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ name: 'Mod9 Deep Rollback' });
  const deepProjectId = deepProjRes.body.data.project.id;

  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ email: editor.user.email, role: 'editor' });
  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ email: viewer.user.email, role: 'viewer' });

  // 1. Embedded credentials in URL rejected (422 VALIDATION_ERROR)
  const badUrlRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/clone`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ url: `http://user:pass@127.0.0.1:${remotePort}/repo.git`, branch: 'main' });
  assert.equal(badUrlRes.status, 422);

  // 2. Depth > 8 clone fails with recoverable rollback (no partial DB rows or gitRepo left behind)
  const deepCloneRes = await request(httpServer)
    .post(`/api/v1/projects/${deepProjectId}/git/clone`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ url: deepUrl, branch: 'main' });
  assert.equal(deepCloneRes.status, 400);
  assert.equal(await prisma.fileNode.count({ where: { projectId: deepProjectId } }), 0);
  assert.equal(await prisma.gitRepo.count({ where: { projectId: deepProjectId } }), 0);
  assert.equal(fs.existsSync(path.join(gitDataDir, deepProjectId)), false);

  // 3. Permission checks on clone (Viewer/Editor forbidden)
  const editorClone = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/clone`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ url: remoteUrl, token: expectedToken, branch: 'main' });
  assert.equal(editorClone.status, 403);

  // 4. Owner clones repo with nested text + PNG binary preservation
  const cloneRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/clone`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ url: remoteUrl, token: expectedToken, branch: 'main' });
  assert.equal(cloneRes.status, 201);
  assert.equal(cloneRes.body.data.repository.filesCloned, 2);
  assert.deepEqual(cloneRes.body.data.repository.skippedPaths, ['assets/logo.png']);

  // Binary preserved byte-for-byte on disk and not corrupted in DB FileNode
  const diskPng = fs.readFileSync(path.join(gitDataDir, projectId, 'assets', 'logo.png'));
  assert.equal(Buffer.compare(diskPng, pngBytes), 0);
  const treeNodes = await prisma.fileNode.findMany({ where: { projectId } });
  const mathNode = treeNodes.find((n) => n.name === 'math.js');
  assert.ok(mathNode);
  assert.equal(treeNodes.some((n) => n.name === 'logo.png'), false);

  // Non-disclosure: repo info never leaks token, and no plaintext auth file on disk
  const repoInfoRes = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/git`)
    .set('Authorization', `Bearer ${viewer.accessToken}`);
  assert.equal(repoInfoRes.status, 200);
  assert.equal(repoInfoRes.body.data.hasToken, true);
  assert.equal(JSON.stringify(repoInfoRes.body).includes(expectedToken), false);
  assert.equal(fs.existsSync(path.join(gitDataDir, projectId, '.git', 'devsync-auth.json')), false);

  // Cloning again into non-empty project fails with 409 PROJECT_NOT_EMPTY
  const reCloneRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/clone`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ url: remoteUrl, branch: 'main' });
  assert.equal(reCloneRes.status, 409);

  // 5. Connect collaborator socket watching math.js to verify checkout-to-live-editor updates Y.Doc!
  const editorSocket = ioClient(baseUrl, {
    auth: { token: editor.accessToken },
    transports: ['websocket'],
  });
  sockets.push(editorSocket);
  await onceEvent(editorSocket, 'connect');
  editorSocket.emit('project:join', { projectId });
  await new Promise((r) => setTimeout(r, 150));

  const ydoc = new Y.Doc();
  editorSocket.once('yjs:sync', (payload) => {
    Y.applyUpdate(ydoc, new Uint8Array(payload.update));
  });
  editorSocket.emit('file:join', { projectId, fileId: mathNode.id });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(ydoc.getText('monaco').toString().includes('a + b'));

  // Listen for live yjs:update on editorSocket
  const receivedYjsUpdates = [];
  editorSocket.on('yjs:update', (payload) => {
    if (payload.fileId === mathNode.id && payload.update) {
      Y.applyUpdate(ydoc, new Uint8Array(payload.update));
      receivedYjsUpdates.push(payload);
    }
  });

  // Editor creates branch 'feature/mul' & checks it out
  const branchRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/branches`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ name: 'feature/mul', checkout: true });
  assert.equal(branchRes.status, 201);

  // Edit math.js via live Y.Doc update on feature/mul
  const editDocUpdate = new Y.Doc();
  Y.applyUpdate(editDocUpdate, Y.encodeStateAsUpdate(ydoc));
  const ytext = editDocUpdate.getText('monaco');
  ytext.delete(0, ytext.length);
  ytext.insert(0, 'export const mul = (a, b) => a * b;\n');
  const diffFromY = Y.encodeStateAsUpdate(editDocUpdate, Y.encodeStateVector(ydoc));
  editorSocket.emit('yjs:update', {
    projectId,
    fileId: mathNode.id,
    update: Array.from(diffFromY),
  });
  await new Promise((r) => setTimeout(r, 150));
  await yjsManager.persistNow(mathNode.id, editor.user.id);

  // Git status reflects modified nested file + Explorer fileStatuses badge M while preserving binary
  const statusRes = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/git/status`)
    .set('Authorization', `Bearer ${viewer.accessToken}`);
  assert.equal(statusRes.status, 200);
  assert.ok(statusRes.body.data.status.modified.includes('src/utils/math.js'));
  assert.equal(statusRes.body.data.fileStatuses[mathNode.id], 'M');
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(gitDataDir, projectId, 'assets', 'logo.png')), pngBytes),
    0
  );

  // Viewer blocked from staging/commit
  const viewerStage = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/stage`)
    .set('Authorization', `Bearer ${viewer.accessToken}`)
    .send({ paths: ['src/utils/math.js'] });
  assert.equal(viewerStage.status, 403);

  // Stage & Commit on feature/mul
  const stageRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/stage`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ paths: ['src/utils/math.js'] });
  assert.equal(stageRes.status, 200);

  const commitRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/commit`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ message: 'feat: multiply helper' });
  assert.equal(commitRes.status, 201);
  const featureCommitSha = commitRes.body.data.commit.sha;

  // Binary file STILL untouched after commit!
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(gitDataDir, projectId, 'assets', 'logo.png')), pngBytes),
    0
  );

  // Check git log lists changed file & diff returns commit diff
  const logRes = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/git/log`)
    .set('Authorization', `Bearer ${viewer.accessToken}`);
  assert.equal(logRes.status, 200);
  assert.equal(logRes.body.data.items[0].sha, featureCommitSha);
  assert.ok(logRes.body.data.items[0].files.includes('src/utils/math.js'));

  const diffRes = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/git/diff`)
    .query({ path: 'src/utils/math.js', commit: featureCommitSha })
    .set('Authorization', `Bearer ${viewer.accessToken}`);
  assert.equal(diffRes.status, 200);
  assert.ok(diffRes.body.data.original.includes('a + b'));
  assert.ok(diffRes.body.data.modified.includes('a * b'));

  // 6. Checkout back to 'main' -> live editor Y.Doc & DB update immediately!
  const checkoutMain = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/checkout`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ branch: 'main' });
  assert.equal(checkoutMain.status, 200);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(ydoc.getText('monaco').toString().includes('a + b'));
  const updatedMathRow = await prisma.fileNode.findUnique({ where: { id: mathNode.id } });
  assert.ok(updatedMathRow.content.includes('a + b'));

  // 7. Dirty checkout blocked with 409 DIRTY_WORKING_TREE
  await request(httpServer)
    .put(`/api/v1/projects/${projectId}/files/${mathNode.id}/content`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ content: 'export const dirty = true;\n' });
  const dirtyCheckout = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/checkout`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ branch: 'feature/mul' });
  assert.equal(dirtyCheckout.status, 409);
  assert.equal(dirtyCheckout.body.error.code, 'DIRTY_WORKING_TREE');

  // Discard restores main content in DB & Y.Doc cleanly
  const discardRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/discard`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ paths: ['src/utils/math.js'] });
  assert.equal(discardRes.status, 200);
  assert.ok((await prisma.fileNode.findUnique({ where: { id: mathNode.id } })).content.includes('a + b'));

  // 8. Credential replacement & removal + pull/conflicts verification
  // Replace token on server & via PUT /git/remote
  expectedToken = 'tok-rotated-secret';
  const pullBeforeRotate = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/pull`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ branch: 'main' });
  assert.equal(pullBeforeRotate.status, 502); // Old token rejected by server

  const rotateRes = await request(httpServer)
    .put(`/api/v1/projects/${projectId}/git/remote`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ url: remoteUrl, token: expectedToken });
  assert.equal(rotateRes.status, 200);
  assert.equal(rotateRes.body.data.remote.hasToken, true);
  assert.equal(JSON.stringify(rotateRes.body).includes(expectedToken), false);

  // Editor cannot pull/push/setRemote
  const editorPull = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/pull`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ branch: 'main' });
  assert.equal(editorPull.status, 403);

  // Advance remote 'main' cleanly (fast-forward commit in seedWorkDir README.md)
  fs.writeFileSync(path.join(seedWorkDir, 'README.md'), '# Mod9 Repo Updated\n');
  runGit(seedWorkDir, ['add', 'README.md']);
  runGit(seedWorkDir, ['commit', '-m', 'Remote update README']);
  runGit(seedWorkDir, ['push', 'origin', 'main']);

  const ffPullRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/pull`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ branch: 'main' });
  assert.equal(ffPullRes.status, 200);
  assert.equal(ffPullRes.body.data.result, 'fast-forward');
  const readmeRow = (await prisma.fileNode.findMany({ where: { projectId } })).find(
    (n) => n.name === 'README.md'
  );
  assert.ok(readmeRow.content.includes('Updated'));

  // Pull merge conflict: modify README locally & commit, modify README differently on remote -> 409 MERGE_CONFLICTS
  await request(httpServer)
    .put(`/api/v1/projects/${projectId}/files/${readmeRow.id}/content`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ content: '# Local conflict side\n' });
  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/stage`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ paths: ['README.md'] });
  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/commit`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ message: 'Local README edit' });

  fs.writeFileSync(path.join(seedWorkDir, 'README.md'), '# Remote conflict side\n');
  runGit(seedWorkDir, ['add', 'README.md']);
  runGit(seedWorkDir, ['commit', '-m', 'Remote conflicting README']);
  runGit(seedWorkDir, ['push', 'origin', 'main']);

  const conflictPull = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/pull`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ branch: 'main' });
  assert.equal(conflictPull.status, 409);
  assert.equal(conflictPull.body.error.code, 'MERGE_CONFLICTS');
  assert.equal(
    (await prisma.fileNode.findUnique({ where: { id: readmeRow.id } })).content,
    '# Local conflict side\n'
  );

  // Remove saved token -> subsequent authenticated pull fails with 502
  const removeTokenRes = await request(httpServer)
    .put(`/api/v1/projects/${projectId}/git/remote`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ url: remoteUrl, token: null, removeToken: true });
  assert.equal(removeTokenRes.status, 200);
  assert.equal(removeTokenRes.body.data.remote.hasToken, false);

  const postRemovePull = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/git/pull`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ branch: 'main' });
  assert.equal(postRemovePull.status, 502);
});
