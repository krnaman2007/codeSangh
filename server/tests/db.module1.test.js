import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import git from 'isomorphic-git';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

test('Module 1: Versioned Migrations, Constraints, Repositories, Import & Cascades (PostgreSQL)', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod1_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  // Ensure isolated test database environment before importing env/prisma modules
  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');

  execFileSync('createdb', ['-h', 'localhost', testDbName], { stdio: 'pipe' });

  let prisma;
  let cleanupDone = false;

  async function teardown() {
    if (cleanupDone) return;
    cleanupDone = true;
    try {
      if (prisma) {
        await prisma.$disconnect();
      }
    } finally {
      try {
        execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  t.after(teardown);

  await t.test('1. Apply versioned Prisma migrations on an empty database and verify custom SQL', () => {
    const deployOut = execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: SERVER_ROOT,
      env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
      encoding: 'utf8',
    });
    assert.match(deployOut, /All migrations have been successfully applied/);

    const statusOut = execFileSync('npx', ['prisma', 'migrate', 'status'], {
      cwd: SERVER_ROOT,
      env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
      encoding: 'utf8',
    });
    assert.match(statusOut, /Database schema is up to date/);
  });

  // Dynamically import Prisma singleton & repositories after env vars point strictly to testDbUrl
  const { default: prismaClient } = await import('../src/db/prisma.js');
  prisma = prismaClient;

  // Verify the connected client is pointed at our throwaway local DB, never production
  const dbIdentity = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert.equal(dbIdentity[0].name, testDbName);

  const nodeRepo = await import('../src/repositories/node.repo.js');
  const debugRepo = await import('../src/repositories/debug.repo.js');
  const executionRepo = await import('../src/repositories/execution.repo.js');
  const settingsRepo = await import('../src/repositories/settings.repo.js');
  const envRepo = await import('../src/repositories/environment.repo.js');
  const aiRepo = await import('../src/repositories/ai.repo.js');
  const gitRepo = await import('../src/repositories/git.repo.js');
  const { encryptSecret, decryptSecret } = await import('../src/utils/crypto.js');
  const { importLegacyStorage } = await import('../src/db/importLegacyStorage.js');
  const { cleanupProjectResources } = await import('../src/services/cleanup.service.js');

  await t.test('2. Custom indexes and CHECK constraints exist and reject invalid rows', async () => {
    const indexes = await prisma.$queryRaw`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `;
    const indexNames = new Set(indexes.map((r) => r.indexname));
    assert.ok(indexNames.has('file_nodes_name_uq'));
    assert.ok(indexNames.has('debug_one_active_idx'));
    assert.ok(indexNames.has('users_email_prefix_idx'));

    // Invalid avatar color violates CHECK constraint users_color_fmt
    await assert.rejects(
      async () => {
        await prisma.user.create({
          data: {
            name: 'Bad Color',
            email: 'badcolor@test.dev',
            passwordHash: 'hash123456',
            avatarColor: 'not-hex',
          },
        });
      },
      (err) => String(err.message).includes('users_color_fmt')
    );
  });

  const owner = await prisma.user.create({
    data: {
      name: 'Module One Owner',
      email: 'owner.mod1@test.dev',
      passwordHash: 'hashed-password',
      avatarColor: '#3B82F6',
    },
  });

  const collaborator = await prisma.user.create({
    data: {
      name: 'Module One Editor',
      email: 'editor.mod1@test.dev',
      passwordHash: 'hashed-password',
      avatarColor: '#10B981',
    },
  });

  const project = await prisma.project.create({
    data: {
      name: 'Module 1 Integration Project',
      nameLower: 'module 1 integration project',
      ownerId: owner.id,
    },
  });

  await prisma.projectMember.create({
    data: {
      projectId: project.id,
      userId: collaborator.id,
      role: 'editor',
      invitedById: owner.id,
    },
  });

  await t.test('3. Root-aware case-insensitive sibling uniqueness & CTE move guards', async () => {
    const rootFile = await nodeRepo.createFile({
      projectId: project.id,
      parentId: null,
      name: 'App.js',
      language: 'javascript',
      content: 'console.log("root");',
      createdById: owner.id,
    });
    assert.equal(rootFile.name, 'App.js');

    // Creating 'app.js' at project root must fail case-insensitively
    await assert.rejects(
      async () => {
        await nodeRepo.createFile({
          projectId: project.id,
          parentId: null,
          name: 'app.js',
          language: 'javascript',
          content: '',
          createdById: owner.id,
        });
      },
      (err) => err.statusCode === 409 && err.code === 'NAME_CONFLICT'
    );

    // Direct DB insert bypass attempt must also hit COALESCE unique index `file_nodes_name_uq`
    await assert.rejects(
      async () => {
        await prisma.fileNode.create({
          data: {
            projectId: project.id,
            parentId: null,
            type: 'file',
            name: 'APP.JS',
            nameLower: 'app.js',
            language: 'javascript',
            content: '',
            size: 0,
          },
        });
      },
      (err) => err.code === 'P2002'
    );

    // Same name inside a child folder is allowed
    const srcFolder = await nodeRepo.createFolder({
      projectId: project.id,
      parentId: null,
      name: 'src',
      createdById: owner.id,
    });
    const childFile = await nodeRepo.createFile({
      projectId: project.id,
      parentId: srcFolder.id,
      name: 'app.js',
      language: 'javascript',
      content: 'export const nested = true;',
      createdById: owner.id,
    });

    // Moving child app.js back to root collides with App.js
    await assert.rejects(
      async () => {
        await nodeRepo.moveNode(childFile.id, project.id, null);
      },
      (err) => err.statusCode === 409 && err.code === 'NAME_CONFLICT'
    );

    // Moving folder into its own descendant must fail with INVALID_MOVE
    const nestedFolder = await nodeRepo.createFolder({
      projectId: project.id,
      parentId: srcFolder.id,
      name: 'utils',
      createdById: owner.id,
    });
    await assert.rejects(
      async () => {
        await nodeRepo.moveNode(srcFolder.id, project.id, nestedFolder.id);
      },
      (err) => err.statusCode === 400 && err.code === 'INVALID_MOVE'
    );
  });

  await t.test('4. Transaction-safe 500-node limit under parallel creates & recursive subtree delete', async () => {
    const limitProject = await prisma.project.create({
      data: {
        name: 'Concurrency Limit Project',
        nameLower: 'concurrency limit project',
        ownerId: owner.id,
      },
    });

    // Seed 495 nodes in bulk to get close to 500-node ceiling
    const bulkRows = Array.from({ length: 495 }, (_, idx) => ({
      projectId: limitProject.id,
      parentId: null,
      type: 'file',
      name: `seed_${idx}.txt`,
      nameLower: `seed_${idx}.txt`,
      language: 'text',
      content: '',
      size: 0,
      createdById: owner.id,
      lastModifiedById: owner.id,
    }));
    await prisma.fileNode.createMany({ data: bulkRows });

    // Fire 12 concurrent file creations; FOR UPDATE lock allows strictly 5 to succeed (total = 500)
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, idx) =>
        nodeRepo.createFile({
          projectId: limitProject.id,
          parentId: null,
          name: `race_${idx}.js`,
          language: 'javascript',
          content: `// ${idx}`,
          createdById: owner.id,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 5);
    assert.equal(rejected.length, 7);
    assert.ok(rejected.every((r) => r.reason.statusCode === 409 && r.reason.code === 'LIMIT_EXCEEDED'));

    const finalCount = await nodeRepo.countProjectNodes(limitProject.id);
    assert.equal(finalCount, 500);

    // Clean up limitProject explicitly
    await prisma.project.delete({ where: { id: limitProject.id } });
  });

  await t.test('5. One active debug session per project (partial index + 409) & breakpoints table', async () => {
    const debugFile = await nodeRepo.createFile({
      projectId: project.id,
      parentId: null,
      name: 'debug_target.js',
      language: 'javascript',
      content: 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\n',
      createdById: owner.id,
    });

    await nodeRepo.updateFileBreakpoints(
      debugFile.id,
      project.id,
      [
        { line: 1, condition: 'true' },
        { line: 2, condition: null },
      ],
      owner.id
    );
    const bps = await nodeRepo.getFileBreakpoints(debugFile.id, project.id);
    assert.equal(bps.length, 2);
    assert.equal(bps[0].line, 1);

    const session1 = await debugRepo.createDebugSession({
      projectId: project.id,
      fileId: debugFile.id,
      startedById: owner.id,
      language: 'javascript',
      debugAdapter: 'js-debug',
      breakpoints: bps,
      currentLine: 1,
    });
    assert.equal(session1.status, 'starting');
    assert.equal(session1.adapter, 'js-debug');
    assert.equal(session1.debugAdapter, 'js-debug');

    // Second active session via repo must return 409 DEBUG_SESSION_ACTIVE
    await assert.rejects(
      async () => {
        await debugRepo.createDebugSession({
          projectId: project.id,
          fileId: debugFile.id,
          startedById: collaborator.id,
          language: 'javascript',
          debugAdapter: 'js-debug',
        });
      },
      (err) => err.statusCode === 409 && err.code === 'DEBUG_SESSION_ACTIVE'
    );

    // Direct SQL / Prisma insert must also be blocked by partial unique index `debug_one_active_idx`
    await assert.rejects(
      async () => {
        await prisma.debugSession.create({
          data: {
            projectId: project.id,
            fileId: debugFile.id,
            startedById: collaborator.id,
            language: 'javascript',
            adapter: 'js-debug',
            status: 'paused',
          },
        });
      },
      (err) => err.code === 'P2002'
    );

    await debugRepo.stopDebugSession(session1.id, project.id, 'user_stopped');
    const stopped = await debugRepo.findDebugSessionById(session1.id, project.id);
    assert.equal(stopped.status, 'ended');
    assert.ok(stopped.endedAt instanceof Date);

    // After stopping, a new session is allowed
    const session2 = await debugRepo.createDebugSession({
      projectId: project.id,
      fileId: debugFile.id,
      startedById: collaborator.id,
      language: 'javascript',
      debugAdapter: 'js-debug',
    });
    assert.equal(session2.status, 'starting');
  });

  await t.test('6. Immutable execution snapshots survive folder/file deletion', async () => {
    const folder = await nodeRepo.createFolder({
      projectId: project.id,
      parentId: null,
      name: 'runner_dir',
      createdById: owner.id,
    });
    const runFile = await nodeRepo.createFile({
      projectId: project.id,
      parentId: folder.id,
      name: 'main.py',
      language: 'python',
      content: 'print("snapshot preserved")',
      createdById: owner.id,
    });

    const exec = await executionRepo.createExecution({
      projectId: project.id,
      fileId: runFile.id,
      userId: owner.id,
      fileName: 'main.py',
      filePath: '/runner_dir/main.py',
      language: 'python',
      languageId: 71,
      backend: 'judge0',
      sourceCode: 'print("snapshot preserved")',
      stdin: 'input-1',
      status: 'success',
      statusId: 3,
      statusDescription: 'Accepted',
      stdout: 'snapshot preserved\n',
      exitCode: 0,
      time: 0.042,
      memory: 4096,
      durationMs: 42,
    });

    // Delete parent folder & child file via recursive CTE
    const deletedIds = await nodeRepo.deleteNodeWithDescendants(folder.id, project.id);
    assert.equal(deletedIds.length, 2);
    assert.ok(deletedIds.includes(folder.id));
    assert.ok(deletedIds.includes(runFile.id));

    // Execution history still preserves the complete snapshot
    const detail = await executionRepo.getExecutionById(exec.id, project.id);
    assert.ok(detail);
    assert.equal(detail.fileId, runFile.id);
    assert.equal(detail.fileName, 'main.py');
    assert.equal(detail.filePath, '/runner_dir/main.py');
    assert.equal(detail.sourceCode, 'print("snapshot preserved")');
    assert.equal(detail.stdin, 'input-1');
    assert.equal(detail.exitCode, 0);
    assert.equal(detail.durationMs, 42);
    assert.equal(detail.file.name, 'main.py');
  });

  await t.test('7. Settings, Environment, AI & Encrypted Git Repositories', async () => {
    // Settings
    const updatedSettings = await settingsRepo.upsertProjectSettingsRecord(project.id, { aiEnabled: false });
    assert.equal(updatedSettings.aiEnabled, false);

    // Environment
    const savedEnv = await envRepo.upsertProjectEnvironmentRecord({
      projectId: project.id,
      runtime: 'node',
      runtimeVersion: '20',
      dependencies: [{ manager: 'npm', name: 'express', version: '4.19.2' }],
      envVars: { PORT: '8080' },
      setupCommand: 'npm install',
      executionMode: 'environment',
      configHash: 'a'.repeat(64),
      imageTag: 'devsync/proj-mod1:aaa',
      status: 'building',
      buildLog: 'step 1\n',
      updatedById: owner.id,
    });
    assert.equal(savedEnv.status, 'building');
    await envRepo.appendEnvironmentBuildLog(project.id, 'step 2\n');
    const fetchedEnv = await envRepo.getProjectEnvironmentRecord(project.id);
    assert.match(fetchedEnv.buildLog, /step 1\nstep 2/);

    // AI Conversations & Messages
    const conv = await aiRepo.createAiConversation({
      projectId: project.id,
      userId: owner.id,
      title: 'Explain Module 1',
    });
    await aiRepo.appendAiMessages({
      conversationId: conv.id,
      messages: [
        { role: 'user', content: 'How do migrations work?' },
        { role: 'assistant', content: 'Via Prisma Migrate.', model: 'gemini-2.5-flash', inputTokens: 10, outputTokens: 20 },
      ],
    });
    const convFull = await aiRepo.findAiConversationWithMessages({
      projectId: project.id,
      userId: owner.id,
      conversationId: conv.id,
    });
    assert.equal(convFull.messages.length, 2);
    // Privacy isolation: collaborator cannot view owner's conversation
    const otherAccess = await aiRepo.findAiConversationWithMessages({
      projectId: project.id,
      userId: collaborator.id,
      conversationId: conv.id,
    });
    assert.equal(otherAccess, null);

    // Git repo + AES-256-GCM encrypted credentials + commit cache
    await gitRepo.upsertGitRepoRecord({
      projectId: project.id,
      defaultBranch: 'main',
      currentBranch: 'main',
      remoteUrl: 'https://github.com/org/repo.git',
      createdById: owner.id,
    });
    const secretToken = 'ghp_module1_super_secret_pat_value';
    await gitRepo.upsertGitCredentialRecord({
      projectId: project.id,
      username: 'x-access-token',
      token: secretToken,
      createdById: owner.id,
    });

    const rawCredRow = await prisma.gitCredential.findUnique({ where: { projectId: project.id } });
    assert.ok(rawCredRow.tokenEnc instanceof Uint8Array);
    assert.equal(rawCredRow.iv.length, 12);
    assert.equal(rawCredRow.authTag.length, 16);
    assert.equal(Buffer.from(rawCredRow.tokenEnc).toString('utf8').includes(secretToken), false);

    const decrypted = await gitRepo.getDecryptedGitCredentialRecord(project.id);
    assert.equal(decrypted.token, secretToken);

    // Explicit crypto validation failures when key is missing or malformed
    assert.throws(() => encryptSecret(secretToken, ''), (err) => err.code === 'GIT_CRED_KEY_MISSING');
    assert.throws(() => decryptSecret(rawCredRow, 'short-key'), (err) => err.code === 'GIT_CRED_KEY_INVALID');

    await gitRepo.recordGitCommit({
      projectId: project.id,
      sha: '1'.repeat(40),
      branch: 'main',
      message: 'Initial module 1 commit',
      authorUserId: owner.id,
      authorName: owner.name,
      authorEmail: owner.email,
      committedAt: new Date(),
    });
    const commitLog = await gitRepo.listGitCommits({ projectId: project.id, branch: 'main' });
    assert.equal(commitLog.total, 1);
  });

  await t.test('8. Idempotent legacy JSON & .git/devsync-auth.json import preserves data', async () => {
    const legacyProj = await prisma.project.create({
      data: {
        name: 'Legacy Migrated Project',
        nameLower: 'legacy migrated project',
        ownerId: owner.id,
      },
    });

    const tmpStorage = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'devsync-legacy-'));
    try {
      await fs.promises.mkdir(path.join(tmpStorage, 'settings'), { recursive: true });
      await fs.promises.mkdir(path.join(tmpStorage, 'environments'), { recursive: true });
      await fs.promises.mkdir(path.join(tmpStorage, 'ai', legacyProj.id), { recursive: true });
      const legacyGitDir = path.join(tmpStorage, 'git', legacyProj.id);
      await fs.promises.mkdir(legacyGitDir, { recursive: true });

      await fs.promises.writeFile(
        path.join(tmpStorage, 'settings', `${legacyProj.id}.json`),
        JSON.stringify({ aiEnabled: false })
      );

      await fs.promises.writeFile(
        path.join(tmpStorage, 'environments', `${legacyProj.id}.json`),
        JSON.stringify({
          runtime: 'node',
          runtimeVersion: '20',
          dependencies: [{ manager: 'npm', name: 'express', version: '4.19.2' }],
          envVars: { PORT: '3000' },
          setupCommand: 'npm install',
          executionMode: 'environment',
          status: 'ready',
          updatedBy: { id: owner.id, name: owner.name },
        })
      );

      const convId = crypto.randomUUID();
      await fs.promises.writeFile(
        path.join(tmpStorage, 'ai', legacyProj.id, `${owner.id}.json`),
        JSON.stringify([
          {
            id: convId,
            title: 'Legacy AI thread',
            messages: [
              { id: crypto.randomUUID(), role: 'user', content: 'Legacy q' },
              { id: crypto.randomUUID(), role: 'assistant', content: 'Legacy a', model: 'gemini-2.5-flash' },
            ],
          },
        ])
      );

      await git.init({ fs, dir: legacyGitDir, defaultBranch: 'main' });
      await git.addRemote({ fs, dir: legacyGitDir, remote: 'origin', url: 'https://github.com/test/legacy.git' });
      await fs.promises.writeFile(path.join(legacyGitDir, 'README.md'), '# Legacy\n');
      await git.add({ fs, dir: legacyGitDir, filepath: 'README.md' });
      await git.commit({
        fs,
        dir: legacyGitDir,
        message: 'Legacy commit',
        author: { name: owner.name, email: owner.email },
      });
      await fs.promises.writeFile(
        path.join(legacyGitDir, '.git', 'devsync-auth.json'),
        JSON.stringify({ token: 'ghp_legacy_plaintext_token' })
      );

      const firstRun = await importLegacyStorage({ storageDir: tmpStorage, db: prisma });
      assert.equal(firstRun.settingsImported, 1);
      assert.equal(firstRun.environmentsImported, 1);
      assert.equal(firstRun.conversationsImported, 1);
      assert.equal(firstRun.messagesImported, 2);
      assert.equal(firstRun.gitReposImported, 1);
      assert.equal(firstRun.gitCredentialsImported, 1);
      assert.equal(firstRun.gitCommitsImported, 1);

      // Plaintext token file must be scrubbed and stored encrypted in DB
      assert.equal(fs.existsSync(path.join(legacyGitDir, '.git', 'devsync-auth.json')), false);
      const importedCred = await gitRepo.getDecryptedGitCredentialRecord(legacyProj.id);
      assert.equal(importedCred.token, 'ghp_legacy_plaintext_token');

      // Second run must be completely idempotent (0 new inserts)
      const secondRun = await importLegacyStorage({ storageDir: tmpStorage, db: prisma });
      assert.equal(secondRun.settingsImported, 0);
      assert.equal(secondRun.environmentsImported, 0);
      assert.equal(secondRun.conversationsImported, 0);
      assert.equal(secondRun.messagesImported, 0);
      assert.equal(secondRun.gitReposImported, 0);
      assert.equal(secondRun.gitCredentialsImported, 0);
      assert.equal(secondRun.gitCommitsImported, 0);

      await prisma.project.delete({ where: { id: legacyProj.id } });
    } finally {
      await fs.promises.rm(tmpStorage, { recursive: true, force: true });
    }
  });

  await t.test('9. Project deletion cascades across all DB tables and cleans external resources', async () => {
    const tmpStorage = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'devsync-cleanup-'));
    try {
      const projWorkspace = path.join(tmpStorage, 'workspaces', project.id);
      const projGit = path.join(tmpStorage, 'git', project.id);
      await fs.promises.mkdir(projWorkspace, { recursive: true });
      await fs.promises.mkdir(projGit, { recursive: true });
      await fs.promises.writeFile(path.join(projWorkspace, 'scratch.txt'), 'temp');

      const fileRows = await prisma.fileNode.findMany({
        where: { projectId: project.id, type: 'file' },
        select: { id: true },
      });

      await prisma.project.delete({ where: { id: project.id } });
      await cleanupProjectResources(project.id, {
        fileIds: fileRows.map((f) => f.id),
        storageRoot: tmpStorage,
      });

      const remaining = await Promise.all([
        prisma.projectMember.count({ where: { projectId: project.id } }),
        prisma.fileNode.count({ where: { projectId: project.id } }),
        prisma.execution.count({ where: { projectId: project.id } }),
        prisma.projectSettings.count({ where: { projectId: project.id } }),
        prisma.projectEnvironment.count({ where: { projectId: project.id } }),
        prisma.debugSession.count({ where: { projectId: project.id } }),
        prisma.debugBreakpoint.count({ where: { projectId: project.id } }),
        prisma.gitRepo.count({ where: { projectId: project.id } }),
        prisma.gitCredential.count({ where: { projectId: project.id } }),
        prisma.gitCommit.count({ where: { projectId: project.id } }),
        prisma.aiConversation.count({ where: { projectId: project.id } }),
      ]);
      assert.deepEqual(remaining, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      assert.equal(fs.existsSync(projWorkspace), false);
      assert.equal(fs.existsSync(projGit), false);
    } finally {
      await fs.promises.rm(tmpStorage, { recursive: true, force: true });
    }
  });
});
