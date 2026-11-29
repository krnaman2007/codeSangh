import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import git from 'isomorphic-git';
import prisma from '../db/prisma.js';
import { encryptSecret } from '../utils/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_STORAGE_DIR = path.resolve(__dirname, '../../storage');
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Idempotently imports legacy JSON storage (`storage/settings`, `storage/environments`,
 * `storage/ai`) and `.git/devsync-auth.json` + local git metadata/commits into PostgreSQL.
 * Safe to re-run repeatedly without overwriting newer DB state or creating duplicates.
 */
export async function importLegacyStorage({
  storageDir = DEFAULT_STORAGE_DIR,
  db = prisma,
  removePlaintextGitAuth = true,
  logger = console,
} = {}) {
  const report = {
    settingsImported: 0,
    environmentsImported: 0,
    conversationsImported: 0,
    messagesImported: 0,
    gitReposImported: 0,
    gitCredentialsImported: 0,
    gitCommitsImported: 0,
    skippedOrphans: [],
  };

  if (!fs.existsSync(storageDir)) {
    return report;
  }

  // Helper to verify project existence before importing FK-dependent rows
  const projectExistsCache = new Map();
  async function projectExists(projectId) {
    if (!isUuid(projectId)) return false;
    if (projectExistsCache.has(projectId)) return projectExistsCache.get(projectId);
    const found = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
    const exists = Boolean(found);
    projectExistsCache.set(projectId, exists);
    return exists;
  }

  const userExistsCache = new Map();
  async function userExists(userId) {
    if (!isUuid(userId)) return false;
    if (userExistsCache.has(userId)) return userExistsCache.get(userId);
    const found = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
    const exists = Boolean(found);
    userExistsCache.set(userId, exists);
    return exists;
  }

  // 1. Settings: storage/settings/<projectId>.json
  const settingsDir = path.join(storageDir, 'settings');
  if (fs.existsSync(settingsDir)) {
    for (const file of fs.readdirSync(settingsDir)) {
      if (!file.endsWith('.json')) continue;
      const projectId = file.slice(0, -5);
      if (!(await projectExists(projectId))) {
        report.skippedOrphans.push({ type: 'settings', file });
        continue;
      }

      const raw = JSON.parse(await fs.promises.readFile(path.join(settingsDir, file), 'utf8'));
      const existing = await db.projectSettings.findUnique({ where: { projectId } });
      if (!existing) {
        await db.projectSettings.create({
          data: {
            projectId,
            aiEnabled: raw.aiEnabled !== undefined ? Boolean(raw.aiEnabled) : true,
          },
        });
        report.settingsImported += 1;
      }
    }
  }

  // 2. Environments: storage/environments/<projectId>.json
  const envDir = path.join(storageDir, 'environments');
  if (fs.existsSync(envDir)) {
    for (const file of fs.readdirSync(envDir)) {
      if (!file.endsWith('.json')) continue;
      const projectId = file.slice(0, -5);
      if (!(await projectExists(projectId))) {
        report.skippedOrphans.push({ type: 'environment', file });
        continue;
      }

      const raw = JSON.parse(await fs.promises.readFile(path.join(envDir, file), 'utf8'));
      const existing = await db.projectEnvironment.findUnique({ where: { projectId } });
      if (!existing && raw.runtime && raw.runtimeVersion) {
        const candidateUserId = raw.updatedBy?.id;
        const validUpdaterId = (await userExists(candidateUserId)) ? candidateUserId : null;
        const allowedStatuses = new Set(['draft', 'building', 'ready', 'failed']);
        const status = allowedStatuses.has(raw.status) ? raw.status : 'draft';
        const executionMode = raw.executionMode === 'judge0' ? 'judge0' : 'environment';

        await db.projectEnvironment.create({
          data: {
            projectId,
            runtime: String(raw.runtime).slice(0, 20),
            runtimeVersion: String(raw.runtimeVersion).slice(0, 20),
            dependencies: Array.isArray(raw.dependencies) ? raw.dependencies : [],
            envVars: raw.envVars && typeof raw.envVars === 'object' ? raw.envVars : {},
            setupCommand: raw.setupCommand || null,
            runCommand: raw.runCommand || null,
            executionMode,
            configHash: raw.configHash || null,
            imageTag: raw.imageTag || null,
            status,
            buildLog: raw.buildLog || '',
            builtAt: raw.builtAt ? new Date(raw.builtAt) : null,
            updatedById: validUpdaterId,
          },
        });
        report.environmentsImported += 1;
      }
    }
  }

  // 3. AI Conversations & Messages: storage/ai/<projectId>/<userId>.json
  const aiDir = path.join(storageDir, 'ai');
  if (fs.existsSync(aiDir)) {
    for (const projectId of fs.readdirSync(aiDir)) {
      const projDir = path.join(aiDir, projectId);
      if (!fs.statSync(projDir).isDirectory()) continue;
      if (!(await projectExists(projectId))) {
        report.skippedOrphans.push({ type: 'ai_project', projectId });
        continue;
      }

      for (const file of fs.readdirSync(projDir)) {
        if (!file.endsWith('.json')) continue;
        const userId = file.slice(0, -5);
        if (!(await userExists(userId))) {
          report.skippedOrphans.push({ type: 'ai_user', projectId, file });
          continue;
        }

        const conversations = JSON.parse(await fs.promises.readFile(path.join(projDir, file), 'utf8'));
        if (!Array.isArray(conversations)) continue;

        for (const conv of conversations) {
          if (!isUuid(conv?.id)) continue;
          const existingConv = await db.aiConversation.findUnique({ where: { id: conv.id } });
          if (!existingConv) {
            await db.aiConversation.create({
              data: {
                id: conv.id,
                projectId,
                userId,
                title: conv.title ? String(conv.title).slice(0, 120) : null,
                ...(conv.createdAt ? { createdAt: new Date(conv.createdAt) } : {}),
              },
            });
            report.conversationsImported += 1;
          }

          if (Array.isArray(conv.messages)) {
            for (const msg of conv.messages) {
              if (!isUuid(msg?.id)) continue;
              const existingMsg = await db.aiMessage.findUnique({ where: { id: msg.id } });
              if (!existingMsg) {
                const role = msg.role === 'assistant' ? 'assistant' : 'user';
                await db.aiMessage.create({
                  data: {
                    id: msg.id,
                    conversationId: conv.id,
                    role,
                    content: String(msg.content || ''),
                    context: msg.context ?? undefined,
                    model: msg.model || null,
                    inputTokens: Number.isInteger(msg.inputTokens) ? msg.inputTokens : null,
                    outputTokens: Number.isInteger(msg.outputTokens) ? msg.outputTokens : null,
                    ...(msg.createdAt ? { createdAt: new Date(msg.createdAt) } : {}),
                  },
                });
                report.messagesImported += 1;
              }
            }
          }
        }
      }
    }
  }

  // 4. Git Repositories, Encrypted Auth Tokens, and Commit Cache: storage/git/<projectId>
  const gitDirRoot = path.join(storageDir, 'git');
  if (fs.existsSync(gitDirRoot)) {
    for (const projectId of fs.readdirSync(gitDirRoot)) {
      const repoDir = path.join(gitDirRoot, projectId);
      if (!fs.statSync(repoDir).isDirectory()) continue;
      if (!fs.existsSync(path.join(repoDir, '.git'))) continue;
      if (!(await projectExists(projectId))) {
        report.skippedOrphans.push({ type: 'git', projectId });
        continue;
      }

      let currentBranch = 'main';
      let remoteName = 'origin';
      let remoteUrl = null;
      try {
        currentBranch = (await git.currentBranch({ fs, dir: repoDir })) || 'main';
        const remotes = await git.listRemotes({ fs, dir: repoDir });
        if (remotes.length > 0) {
          remoteName = remotes[0].remote || 'origin';
          remoteUrl = remotes[0].url || null;
        }
      } catch {
        // Fallback defaults when .git is minimal
      }

      const existingRepo = await db.gitRepo.findUnique({ where: { projectId } });
      if (!existingRepo) {
        await db.gitRepo.create({
          data: {
            projectId,
            defaultBranch: currentBranch,
            currentBranch,
            remoteName,
            remoteUrl,
          },
        });
        report.gitReposImported += 1;
      }

      // Encrypt legacy plaintext .git/devsync-auth.json token into git_credentials
      const legacyAuthFile = path.join(repoDir, '.git', 'devsync-auth.json');
      if (fs.existsSync(legacyAuthFile)) {
        try {
          const rawAuth = JSON.parse(await fs.promises.readFile(legacyAuthFile, 'utf8'));
          if (rawAuth?.token) {
            const existingCred = await db.gitCredential.findUnique({ where: { projectId } });
            if (!existingCred) {
              const { tokenEnc, iv, authTag } = encryptSecret(rawAuth.token);
              await db.gitCredential.create({
                data: {
                  projectId,
                  username: String(rawAuth.username || 'x-access-token').slice(0, 100),
                  tokenEnc,
                  iv,
                  authTag,
                },
              });
              report.gitCredentialsImported += 1;
            }
            if (removePlaintextGitAuth) {
              await fs.promises.unlink(legacyAuthFile).catch(() => {});
            }
          }
        } catch (err) {
          logger?.warn?.(`Failed migrating git auth for ${projectId}: ${err.message}`);
        }
      }

      // Backfill git commits cache for current branch
      try {
        const commits = await git.log({ fs, dir: repoDir, ref: currentBranch, depth: 200 });
        if (commits.length > 0) {
          const inserted = await db.gitCommit.createMany({
            data: commits.map((c) => ({
              projectId,
              sha: c.oid,
              branch: currentBranch,
              message: c.commit.message.trim(),
              parents: c.commit.parent || [],
              authorName: String(c.commit.author.name || 'DevSync Developer').slice(0, 100),
              authorEmail: String(c.commit.author.email || 'dev@devsync.io').slice(0, 254),
              committedAt: new Date(c.commit.author.timestamp * 1000),
            })),
            skipDuplicates: true,
          });
          report.gitCommitsImported += inserted.count || 0;
        }
      } catch {
        // Empty repo with no commits yet
      }
    }
  }

  return report;
}

// CLI execution when invoked directly: `node src/db/importLegacyStorage.js`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  importLegacyStorage()
    .then((report) => {
      console.log('Legacy storage import completed:', JSON.stringify(report, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Legacy storage import failed:', err);
      process.exit(1);
    });
}
