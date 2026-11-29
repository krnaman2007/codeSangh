import fs from 'node:fs';
import path from 'node:path';
import prisma from '../db/prisma.js';
import ApiError from '../utils/ApiError.js';
import { LIMITS } from '../constants/limits.js';
import {
  getProjectGitDir,
  isGitInitialized,
  getGitRepositoryInfo,
  initGitRepository,
  setGitRemote,
  cloneGitRepository,
  rollbackClonedGitRepo,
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
import { getGitRepoRecord, updateGitRepoState } from '../repositories/git.repo.js';
import { findNodeById } from '../repositories/node.repo.js';
import { emitGitChanged, emitTreeEvent } from '../sockets/index.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { getLanguageByExt } from '../constants/languages.js';
import { sendSuccess } from '../utils/respond.js';
import asyncHandler from '../utils/asyncHandler.js';

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);

function isBinaryBuffer(buf) {
  return buf.includes(0);
}

function buildPathMap(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const pathToNode = new Map();
  const nodeToPath = new Map();

  for (const node of nodes) {
    const parts = [];
    let curr = node;
    const seen = new Set();
    while (curr && !seen.has(curr.id)) {
      seen.add(curr.id);
      parts.unshift(curr.name);
      curr = curr.parentId ? byId.get(curr.parentId) : null;
    }
    const rel = parts.join('/').replace(/^\/+/, '');
    if (rel) {
      pathToNode.set(rel, node);
      nodeToPath.set(node.id, rel);
    }
  }
  return { pathToNode, nodeToPath };
}

/**
 * Syncs live project files (including active Yjs buffers) to the git working directory
 * without disturbing .git/ or preserved binary/skipped files so Git status, stage, commit,
 * and diff reflect current editor state.
 */
async function syncDbFilesToGitDir(projectId) {
  if (!isGitInitialized(projectId)) return;
  const dir = getProjectGitDir(projectId);
  const [nodes, repoRecord] = await Promise.all([
    prisma.fileNode.findMany({
      where: { projectId },
      select: { id: true, name: true, type: true, content: true, parentId: true },
    }),
    getGitRepoRecord(projectId).catch(() => null),
  ]);

  const skippedSet = new Set(Array.isArray(repoRecord?.skippedPaths) ? repoRecord.skippedPaths : []);
  const { nodeToPath } = buildPathMap(nodes);
  const expectedFilePaths = new Set();
  const expectedFolderPaths = new Set();

  for (const node of nodes) {
    const rel = nodeToPath.get(node.id);
    if (!rel) continue;
    const abs = path.join(dir, rel);
    if (node.type === 'folder') {
      expectedFolderPaths.add(rel);
      await fs.promises.mkdir(abs, { recursive: true });
    } else {
      expectedFilePaths.add(rel);
      if (skippedSet.has(rel)) continue;
      const live = yjsManager.getLiveContent(node.id);
      const text = live !== null ? live : node.content || '';
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, text, 'utf8');
    }
  }

  async function pruneRemovedEntries(currentDir, prefix = '') {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    let hasPreservedChild = false;
    for (const entry of entries) {
      if (SKIP_DIR_NAMES.has(entry.name)) {
        hasPreservedChild = true;
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        const childKept = await pruneRemovedEntries(abs, rel);
        if (!childKept && !expectedFolderPaths.has(rel)) {
          await fs.promises.rmdir(abs).catch(() => {});
        } else {
          hasPreservedChild = true;
        }
      } else if (entry.isFile()) {
        if (!expectedFilePaths.has(rel) && !skippedSet.has(rel)) {
          await fs.promises.unlink(abs);
        } else {
          hasPreservedChild = true;
        }
      }
    }
    return hasPreservedChild;
  }
  await pruneRemovedEntries(dir);
}

/**
 * Syncs git working directory files back into PostgreSQL/Yjs after discard, checkout, or pull.
 */
async function syncGitDirToDbFiles(projectId, userId) {
  if (!isGitInitialized(projectId)) return { changedFiles: 0 };
  const dir = getProjectGitDir(projectId);
  const [existingNodes, repoRecord] = await Promise.all([
    prisma.fileNode.findMany({
      where: { projectId },
      select: { id: true, name: true, type: true, content: true, parentId: true },
    }),
    getGitRepoRecord(projectId).catch(() => null),
  ]);

  const skippedSet = new Set(Array.isArray(repoRecord?.skippedPaths) ? repoRecord.skippedPaths : []);
  let skippedChanged = false;
  const { pathToNode } = buildPathMap(existingNodes);
  const pathToFile = new Map();
  const pathToFolder = new Map();
  for (const [rel, node] of pathToNode.entries()) {
    if (node.type === 'file') pathToFile.set(rel, node);
    else if (node.type === 'folder') pathToFolder.set(rel, node);
  }

  const diskFiles = new Set();
  const diskFolders = new Set();
  let changedFiles = 0;

  async function walk(currentDir, parentId = null, prefix = '') {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (skippedSet.has(rel)) continue;
      const abs = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        diskFolders.add(rel);
        let folder = pathToFolder.get(rel);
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
          pathToFolder.set(rel, folder);
          emitTreeEvent(projectId, 'node:created', { nodeId: folder.id, node: folder }, userId);
        }
        await walk(abs, folder.id, rel);
      } else if (entry.isFile()) {
        const raw = await fs.promises.readFile(abs);
        if (isBinaryBuffer(raw) || raw.length > LIMITS.FILE_CONTENT_MAX_BYTES) {
          if (!skippedSet.has(rel)) {
            skippedSet.add(rel);
            skippedChanged = true;
          }
          continue;
        }
        diskFiles.add(rel);
        const content = raw.toString('utf8');
        const size = raw.length;
        const existing = pathToFile.get(rel);

        if (existing) {
          const prevLive = yjsManager.getLiveContent(existing.id);
          const prevContent = prevLive !== null ? prevLive : existing.content || '';
          if (prevContent !== content) {
            await prisma.fileNode.update({
              where: { id: existing.id },
              data: { content, size, lastModifiedById: userId },
            });
            const diffUpdate = await yjsManager.applyExternalContent(existing.id, content, 'git-sync');
            if (diffUpdate) {
              await yjsManager.persistNow(existing.id, userId);
              if (global.io) {
                global.io.to(`file:${existing.id}`).emit('yjs:update', {
                  fileId: existing.id,
                  update: Buffer.from(diffUpdate),
                  origin: 'git-sync',
                });
              }
            }
            changedFiles++;
          }
        } else {
          const langConfig = getLanguageByExt(path.extname(entry.name));
          const created = await prisma.fileNode.create({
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
          emitTreeEvent(projectId, 'node:created', { nodeId: created.id, node: created }, userId);
          changedFiles++;
        }
      }
    }
  }

  await walk(dir);

  if (skippedChanged) {
    await updateGitRepoState(projectId, { skippedPaths: Array.from(skippedSet) }).catch(() => {});
  }

  // Delete files removed on disk
  for (const [rel, node] of pathToFile.entries()) {
    if (!diskFiles.has(rel) && !skippedSet.has(rel)) {
      yjsManager.destroyFile(node.id);
      await prisma.fileNode.delete({ where: { id: node.id } }).catch(() => {});
      emitTreeEvent(projectId, 'node:deleted', { nodeId: node.id, deletedIds: [node.id] }, userId);
      changedFiles++;
    }
  }

  // Remove folders absent on disk bottom-up (longest relative paths first)
  const sortedFolders = Array.from(pathToFolder.entries()).sort(
    ([a], [b]) => b.split('/').length - a.split('/').length
  );
  for (const [rel, folder] of sortedFolders) {
    if (!diskFolders.has(rel)) {
      const remainingChild = await prisma.fileNode.count({
        where: { projectId, parentId: folder.id },
      });
      if (remainingChild === 0) {
        await prisma.fileNode.delete({ where: { id: folder.id } }).catch(() => {});
        emitTreeEvent(
          projectId,
          'node:deleted',
          { nodeId: folder.id, deletedIds: [folder.id] },
          userId
        );
      }
    }
  }

  return { changedFiles };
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
  const { url, token, removeToken, name } = req.body;

  const remote = await setGitRemote({
    projectId,
    url,
    token,
    removeToken,
    name: name || 'origin',
    userId: req.user.id,
  });
  emitGitChanged(projectId, { reason: 'remote', by: req.user.id });

  return sendSuccess(res, { remote }, 200);
});

async function computeDirBytes(dir) {
  let total = 0;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await computeDirBytes(fullPath);
    } else if (entry.isFile()) {
      const st = await fs.promises.stat(fullPath);
      total += st.size;
    }
  }
  return total;
}

/**
 * POST /api/v1/projects/:projectId/git/clone (Endpoint #41)
 * Connect existing remote repository by cloning into an empty project.
 * Enforces repository byte, node count, depth, and binary/1MB file limits with full rollback on error.
 * Access: Owner (Blueprint & PDF Page 6)
 */
export const cloneRepo = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { url, token, branch } = req.body;

  const existingNodeCount = await prisma.fileNode.count({ where: { projectId } });
  if (existingNodeCount > 0) {
    throw new ApiError(
      409,
      'PROJECT_NOT_EMPTY',
      'Cannot clone into a project that already contains files or folders'
    );
  }

  const cloneResult = await cloneGitRepository({
    projectId,
    url,
    token,
    branch: branch || 'main',
    userId: req.user.id,
  });

  try {
    const totalRepoBytes = await computeDirBytes(cloneResult.dir);
    if (totalRepoBytes > LIMITS.GIT_MAX_REPO_BYTES) {
      throw new ApiError(
        413,
        'FILE_TOO_LARGE',
        `Cloned repository (${Math.ceil(totalRepoBytes / (1024 * 1024))} MB) exceeds the 100 MB limit`
      );
    }

    const importPlan = [];
    const skippedPaths = [];
    let totalNodes = 0;

    async function collectTree(currentDir, parentRel = null, depth = 1) {
      if (depth > LIMITS.FOLDER_NESTING_DEPTH + 1) {
        throw new ApiError(
          400,
          'LIMIT_EXCEEDED',
          `Cloned repository exceeds maximum folder nesting depth (${LIMITS.FOLDER_NESTING_DEPTH})`
        );
      }

      const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = parentRel ? `${parentRel}/${entry.name}` : entry.name;
        if (entry.name === '.git') continue;
        if (entry.name === 'node_modules') {
          skippedPaths.push(rel);
          continue;
        }

        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          if (depth > LIMITS.FOLDER_NESTING_DEPTH) {
            throw new ApiError(
              400,
              'LIMIT_EXCEEDED',
              `Cloned repository exceeds maximum folder nesting depth (${LIMITS.FOLDER_NESTING_DEPTH})`
            );
          }
          totalNodes++;
          if (totalNodes > LIMITS.NODES_PER_PROJECT) {
            throw new ApiError(
              400,
              'LIMIT_EXCEEDED',
              `Cloned repository exceeds the ${LIMITS.NODES_PER_PROJECT}-item workspace limit`
            );
          }
          importPlan.push({
            type: 'folder',
            rel,
            parentRel,
            name: entry.name,
          });
          await collectTree(fullPath, rel, depth + 1);
        } else if (entry.isFile()) {
          const raw = await fs.promises.readFile(fullPath);
          if (isBinaryBuffer(raw) || raw.length > LIMITS.FILE_CONTENT_MAX_BYTES) {
            skippedPaths.push(rel);
            continue;
          }
          totalNodes++;
          if (totalNodes > LIMITS.NODES_PER_PROJECT) {
            throw new ApiError(
              400,
              'LIMIT_EXCEEDED',
              `Cloned repository exceeds the ${LIMITS.NODES_PER_PROJECT}-item workspace limit`
            );
          }
          const langConfig = getLanguageByExt(path.extname(entry.name));
          importPlan.push({
            type: 'file',
            rel,
            parentRel,
            name: entry.name,
            language: langConfig ? langConfig.key : 'text',
            content: raw.toString('utf8'),
            size: raw.length,
          });
        }
      }
    }

    await collectTree(cloneResult.dir, null, 1);

    const createdNodes = [];
    await prisma.$transaction(async (tx) => {
      const relToId = new Map();
      for (const item of importPlan) {
        const parentId = item.parentRel ? relToId.get(item.parentRel) ?? null : null;
        const created = await tx.fileNode.create({
          data: {
            projectId,
            parentId,
            name: item.name,
            nameLower: item.name.toLowerCase(),
            type: item.type,
            ...(item.type === 'file'
              ? {
                  language: item.language,
                  content: item.content,
                  size: item.size,
                  lastModifiedById: req.user.id,
                }
              : {}),
            createdById: req.user.id,
          },
        });
        relToId.set(item.rel, created.id);
        createdNodes.push(created);
      }

      if (skippedPaths.length > 0) {
        await tx.gitRepo.update({
          where: { projectId },
          data: { skippedPaths },
        });
      }
    });

    for (const node of createdNodes) {
      emitTreeEvent(projectId, 'node:created', { nodeId: node.id, node }, req.user.id);
    }
    emitGitChanged(projectId, { branch: cloneResult.branch, reason: 'clone', by: req.user.id });

    const filesCloned = importPlan.filter((i) => i.type === 'file').length;
    return sendSuccess(
      res,
      {
        repository: {
          initialized: true,
          branch: cloneResult.branch,
          remote: cloneResult.remote,
          filesCloned,
          skippedPaths,
        },
      },
      201
    );
  } catch (err) {
    await rollbackClonedGitRepo(projectId);
    throw err;
  }
});

/**
 * GET /api/v1/projects/:projectId/git/status (Endpoint #42)
 * Get list of changed files (staged, modified, untracked, deleted) plus node ID status map.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getStatus = asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  await syncDbFilesToGitDir(projectId);
  const status = await getGitStatus(projectId);
  const nodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: { id: true, name: true, type: true, parentId: true },
  });
  const { pathToNode } = buildPathMap(nodes);
  const fileStatuses = {};
  const setBadge = (paths, state) => {
    for (const rel of paths) {
      const node = pathToNode.get(rel);
      if (node && !fileStatuses[node.id]) {
        fileStatuses[node.id] = state;
      }
    }
  };
  // Prioritize working tree indicators over staged if needed, or expose both cleanly
  setBadge(status.deleted || [], 'D');
  setBadge(status.modified || [], 'M');
  setBadge(status.untracked || [], 'U');
  setBadge(status.staged || [], 'A');

  return sendSuccess(res, { status, fileStatuses }, 200);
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
  const syncResult = await syncGitDirToDbFiles(projectId, req.user.id);
  emitGitChanged(projectId, { branch, reason: 'checkout', by: req.user.id });

  return sendSuccess(res, { ...result, changedFiles: syncResult.changedFiles }, 200);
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
