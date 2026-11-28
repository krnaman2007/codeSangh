import fs from 'node:fs';
import path from 'node:path';
import prisma from '../db/prisma.js';
import {
  getProjectGitDir,
  isGitInitialized,
  getGitRepositoryInfo,
  initGitRepository,
  setGitRemote,
  cloneGitRepository,
  getGitStatus,
  stageGitPaths,
  unstageGitPaths,
  discardGitChanges,
  commitStagedChanges,
  getGitLog,
  getGitDiff,
  getGitBranches,
  createGitBranch,
  checkoutGitBranch,
  deleteGitBranch,
  pullGitRepository,
  pushGitRepository,
} from '../services/git.service.js';
import { findNodeById } from '../repositories/node.repo.js';
import { emitGitChanged } from '../sockets/index.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { getLanguageByExt } from '../constants/languages.js';
import { sendSuccess } from '../utils/respond.js';
import asyncHandler from '../utils/asyncHandler.js';

/**
 * Syncs live project files (including active Yjs buffers) to the git working directory
 * without disturbing .git/ so Git status, stage, commit, and diff reflect current editor state.
 */
async function syncDbFilesToGitDir(projectId) {
  if (!isGitInitialized(projectId)) return;
  const dir = getProjectGitDir(projectId);
  const nodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: { id: true, name: true, type: true, content: true, parentId: true },
  });

  const expectedPaths = new Set();
  for (const node of nodes) {
    const rel = (await computeNodePath(node, findNodeById)).replace(/^\/+/, '');
    if (!rel) continue;
    const abs = path.join(dir, rel);
    if (node.type === 'folder') {
      await fs.promises.mkdir(abs, { recursive: true });
    } else {
      expectedPaths.add(rel);
      const live = yjsManager.getLiveContent(node.id);
      const text = live !== null ? live : node.content || '';
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, text, 'utf8');
    }
  }

  async function pruneRemovedFiles(currentDir, prefix = '') {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await pruneRemovedFiles(abs, rel);
      } else if (entry.isFile() && !expectedPaths.has(rel)) {
        await fs.promises.unlink(abs);
      }
    }
  }
  await pruneRemovedFiles(dir);
}

/**
 * Syncs git working directory files back into PostgreSQL/Yjs after discard, checkout, or pull.
 */
async function syncGitDirToDbFiles(projectId, userId) {
  if (!isGitInitialized(projectId)) return;
  const dir = getProjectGitDir(projectId);
  const existingNodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: { id: true, name: true, type: true, parentId: true },
  });

  const pathToFile = new Map();
  for (const node of existingNodes) {
    const rel = (await computeNodePath(node, findNodeById)).replace(/^\/+/, '');
    if (rel && node.type === 'file') {
      pathToFile.set(rel, node);
    }
  }

  const diskFiles = new Set();
  async function walk(currentDir, parentId = null, prefix = '') {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        let folder = await prisma.fileNode.findFirst({
          where: { projectId, parentId, nameLower: entry.name.toLowerCase(), type: 'folder' },
        });
        if (!folder) {
          folder = await prisma.fileNode.create({
            data: {
              projectId,
              parentId,
              name: entry.name,
              nameLower: entry.name.toLowerCase(),
              type: 'folder',
              createdById: userId,
            },
          });
        }
        await walk(abs, folder.id, rel);
      } else if (entry.isFile()) {
        diskFiles.add(rel);
        const content = await fs.promises.readFile(abs, 'utf8');
        const size = Buffer.byteLength(content, 'utf8');
        const existing = pathToFile.get(rel);
        if (existing) {
          await prisma.fileNode.update({
            where: { id: existing.id },
            data: { content, size, lastModifiedById: userId },
          });
          await yjsManager.applyExternalContent(existing.id, content, 'git-sync');
        } else {
          const langConfig = getLanguageByExt(path.extname(entry.name));
          await prisma.fileNode.create({
            data: {
              projectId,
              parentId,
              name: entry.name,
              nameLower: entry.name.toLowerCase(),
              type: 'file',
              language: langConfig ? langConfig.key : 'text',
              content,
              size,
              createdById: userId,
              lastModifiedById: userId,
            },
          });
        }
      }
    }
  }

  await walk(dir);
  for (const [rel, node] of pathToFile.entries()) {
    if (!diskFiles.has(rel)) {
      yjsManager.destroyFile(node.id);
      await prisma.fileNode.delete({ where: { id: node.id } }).catch(() => {});
    }
  }
}

/**
 * GET /api/v1/projects/:projectId/git (Endpoint #38)
 * Get repository info.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getRepoInfo = asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  const repoInfo = await getGitRepositoryInfo(projectId);

  return sendSuccess(res, repoInfo, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/init (Endpoint #39)
 * Initialize real Git repository with initial project files.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const initRepo = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { defaultBranch } = req.body;

  // Fetch all file nodes for this project
  const fileNodes = await prisma.fileNode.findMany({
    where: { projectId, type: 'file' },
    select: {
      id: true,
      name: true,
      content: true,
      parentId: true,
      type: true,
    },
  });

  // Compute forward-slash paths for all files
  const fileItems = [];
  for (const file of fileNodes) {
    const filePath = await computeNodePath(file, findNodeById);
    fileItems.push({
      path: filePath,
      content: file.content,
    });
  }

  const repository = await initGitRepository({
    projectId,
    defaultBranch: defaultBranch || 'main',
    user: req.user,
    files: fileItems,
  });

  return sendSuccess(res, { repository }, 201);
});

/**
 * PUT /api/v1/projects/:projectId/git/remote (Endpoint #40)
 * Set remote URL and authentication token.
 * Access: Owner (Blueprint & PDF Page 6)
 */
export const setRemote = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { url, token, name } = req.body;

  const remote = await setGitRemote({
    projectId,
    url,
    token,
    name: name || 'origin',
    userId: req.user.id,
  });

  return sendSuccess(res, { remote }, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/clone (Endpoint #41)
 * Connect existing remote repository by cloning.
 * Access: Owner (Blueprint & PDF Page 6)
 */
export const cloneRepo = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { url, token, branch } = req.body;

  const cloneResult = await cloneGitRepository({
    projectId,
    url,
    token,
    branch: branch || 'main',
    userId: req.user.id,
  });

  // Sync cloned files from disk into FileNode database
  let fileCount = 0;
  async function syncDiskFilesToDb(currentDir, parentId = null) {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        const folder = await prisma.fileNode.create({
          data: {
            projectId,
            parentId,
            name: entry.name,
            nameLower: entry.name.toLowerCase(),
            type: 'folder',
            createdById: req.user.id,
          },
        });
        await syncDiskFilesToDb(fullPath, folder.id);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name);
        const langConfig = getLanguageByExt(ext);
        const content = await fs.promises.readFile(fullPath, 'utf8');

        await prisma.fileNode.create({
          data: {
            projectId,
            parentId,
            name: entry.name,
            nameLower: entry.name.toLowerCase(),
            type: 'file',
            language: langConfig ? langConfig.key : 'text',
            content,
            size: Buffer.byteLength(content, 'utf8'),
            createdById: req.user.id,
          },
        });
        fileCount++;
      }
    }
  }

  await syncDiskFilesToDb(cloneResult.dir, null);

  return sendSuccess(
    res,
    {
      repository: {
        initialized: true,
        branch: cloneResult.branch,
        remote: cloneResult.remote,
        filesCloned: fileCount,
      },
    },
    201
  );
});

/**
 * GET /api/v1/projects/:projectId/git/status (Endpoint #42)
 * Get list of changed files (staged, modified, untracked, deleted).
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getStatus = asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  await syncDbFilesToGitDir(projectId);
  const status = await getGitStatus(projectId);

  return sendSuccess(res, { status }, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/stage (Endpoint #43)
 * Stage specific paths or all files (".").
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const stage = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { paths } = req.body;

  await syncDbFilesToGitDir(projectId);
  const result = await stageGitPaths({ projectId, paths });
  emitGitChanged(projectId, { reason: 'stage', by: req.user.id });

  return sendSuccess(res, result, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/unstage (Endpoint #44)
 * Unstage specific paths or all files (".").
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const unstage = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { paths } = req.body;

  const result = await unstageGitPaths({ projectId, paths });
  emitGitChanged(projectId, { reason: 'unstage', by: req.user.id });

  return sendSuccess(res, result, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/discard (Endpoint #45)
 * Discard working copy changes of specific paths or all files (".").
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const discard = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { paths } = req.body;

  await syncDbFilesToGitDir(projectId);
  const result = await discardGitChanges({ projectId, paths });
  await syncGitDirToDbFiles(projectId, req.user.id);
  emitGitChanged(projectId, { reason: 'discard', by: req.user.id });

  return sendSuccess(res, result, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/commit (Endpoint #46)
 * Commit staged changes with commit message.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const commit = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { message } = req.body;

  await syncDbFilesToGitDir(projectId);
  const result = await commitStagedChanges({
    projectId,
    message,
    user: req.user,
  });
  emitGitChanged(projectId, { reason: 'commit', by: req.user.id });

  return sendSuccess(res, result, 201);
});

/**
 * GET /api/v1/projects/:projectId/git/log (Endpoint #47)
 * Get commit history for a branch.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getLog = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { branch, page, limit } = req.query;

  const result = await getGitLog({
    projectId,
    branch,
    page,
    limit,
  });

  return sendSuccess(res, result, 200);
});

/**
 * GET /api/v1/projects/:projectId/git/diff (Endpoint #48)
 * Get file diff between working copy/index and HEAD, or commit vs parent.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getDiff = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { path: rawPath, staged, commit: commitSha } = req.query;

  await syncDbFilesToGitDir(projectId);
  const result = await getGitDiff({
    projectId,
    path: rawPath,
    staged,
    commit: commitSha,
  });

  return sendSuccess(res, result, 200);
});

/**
 * GET /api/v1/projects/:projectId/git/branches (Endpoint #49)
 * List all local and remote branches.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getBranches = asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  const result = await getGitBranches(projectId);

  return sendSuccess(res, result, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/branches (Endpoint #50)
 * Create a new branch.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const createBranch = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { name, from, checkout } = req.body;

  const result = await createGitBranch({
    projectId,
    name,
    from,
    checkout,
  });
  if (checkout) {
    await syncGitDirToDbFiles(projectId, req.user.id);
  }
  emitGitChanged(projectId, { branch: name, reason: 'branch', by: req.user.id });

  return sendSuccess(res, result, 201);
});

/**
 * POST /api/v1/projects/:projectId/git/checkout (Endpoint #51)
 * Switch branch.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const checkoutBranch = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { branch, force } = req.body;

  await syncDbFilesToGitDir(projectId);
  const result = await checkoutGitBranch({
    projectId,
    branch,
    force,
  });
  await syncGitDirToDbFiles(projectId, req.user.id);
  emitGitChanged(projectId, { branch, reason: 'checkout', by: req.user.id });

  return sendSuccess(res, result, 200);
});

/**
 * DELETE /api/v1/projects/:projectId/git/branches/:name (Endpoint #52)
 * Delete a branch.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const deleteBranch = asyncHandler(async (req, res) => {
  const { projectId, name } = req.params;

  await deleteGitBranch({
    projectId,
    name,
  });
  emitGitChanged(projectId, { reason: 'delete-branch', by: req.user.id });

  return res.status(204).end();
});

/**
 * POST /api/v1/projects/:projectId/git/pull (Endpoint #53)
 * Pull from remote repository.
 * Access: Owner (Blueprint & PDF Page 6)
 */
export const pull = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { branch } = req.body || {};

  await syncDbFilesToGitDir(projectId);
  const result = await pullGitRepository({
    projectId,
    branch,
    user: req.user,
  });
  await syncGitDirToDbFiles(projectId, req.user.id);
  emitGitChanged(projectId, { reason: 'pull', by: req.user.id });

  return sendSuccess(res, result, 200);
});

/**
 * POST /api/v1/projects/:projectId/git/push (Endpoint #54)
 * Push to remote repository.
 * Access: Owner (Blueprint & PDF Page 6)
 */
export const push = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { branch } = req.body || {};

  const result = await pushGitRepository({
    projectId,
    branch,
  });
  emitGitChanged(projectId, { reason: 'push', by: req.user.id });

  return sendSuccess(res, result, 200);
});
