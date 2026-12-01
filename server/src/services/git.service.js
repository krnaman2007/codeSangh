import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import env from '../config/env.js';
import ApiError from '../utils/ApiError.js';
import { isSafeGitUrl } from '../validators/git.schema.js';
import { LIMITS } from '../constants/limits.js';
import { getLanguageByExt } from '../constants/languages.js';
import {
  getGitRepoRecord,
  upsertGitRepoRecord,
  updateGitRepoState,
  upsertGitCredentialRecord,
  hasGitCredentialRecord,
  getDecryptedGitCredentialRecord,
  deleteGitCredentialRecord,
  recordGitCommit,
  recordGitCommitsBatch,
  deleteGitRepoRecords,
} from '../repositories/git.repo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const GIT_BASE_DIR = path.isAbsolute(env.GIT_DATA_DIR || '')
  ? env.GIT_DATA_DIR
  : path.resolve(__dirname, '../..', env.GIT_DATA_DIR || 'storage/git');

const defaultGitRepo = {
  getRepo: getGitRepoRecord,
  upsertRepo: upsertGitRepoRecord,
  updateRepoState: updateGitRepoState,
  upsertCredential: upsertGitCredentialRecord,
  hasCredential: hasGitCredentialRecord,
  getDecryptedCredential: getDecryptedGitCredentialRecord,
  deleteCredential: deleteGitCredentialRecord,
  recordCommit: recordGitCommit,
  recordCommitsBatch: recordGitCommitsBatch,
  deleteRepoRecords: deleteGitRepoRecords,
};

let activeGitRepo = defaultGitRepo;

export function setGitRepository(repo) {
  activeGitRepo = repo || defaultGitRepo;
}

function validateSafeGitRemoteUrl(url) {
  if (!url || /^https?:\/\/[^/@]+@/i.test(url)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Remote URL must not embed plaintext credentials (provide token separately)'
    );
  }
  if (!isSafeGitUrl(url)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Valid HTTPS Git remote URL without embedded credentials is required'
    );
  }
}

async function getSkippedPathsSet(projectId) {
  try {
    const repoMeta = await activeGitRepo.getRepo?.(projectId);
    return new Set(Array.isArray(repoMeta?.skippedPaths) ? repoMeta.skippedPaths : []);
  } catch {
    return new Set();
  }
}

export async function rollbackClonedGitRepo(projectId) {
  const dir = getProjectGitDir(projectId);
  await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  await activeGitRepo.deleteRepoRecords?.(projectId).catch(() => {});
}

/**
 * Gets path to project git working directory
 */
export function getProjectGitDir(projectId) {
  return path.join(GIT_BASE_DIR, projectId);
}

/**
 * Checks if a project has an initialized git repository
 */
export function isGitInitialized(projectId) {
  const gitDir = path.join(getProjectGitDir(projectId), '.git');
  return fs.existsSync(gitDir);
}

/**
 * Gets repository status and information (Endpoint #38 - Mastermind M2)
 */
export async function getGitRepositoryInfo(projectId) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    return {
      initialized: false,
      branch: null,
      remote: null,
      headCommit: null,
    };
  }

  try {
    const currentBranch = await git.currentBranch({ fs, dir });

    let headCommit = null;
    try {
      const commits = await git.log({ fs, dir, depth: 1 });
      if (commits && commits.length > 0) {
        const c = commits[0];
        headCommit = {
          hash: c.oid,
          message: c.commit.message.trim(),
          author: c.commit.author.name,
          timestamp: new Date(c.commit.author.timestamp * 1000).toISOString(),
        };
      }
    } catch {
      // Empty repo with no commits yet
    }

    let remote = null;
    try {
      const remotes = await git.listRemotes({ fs, dir });
      remote = remotes.length > 0 ? remotes[0].url : null;
    } catch {
      // No remotes configured
    }

    const repoMeta = await activeGitRepo.getRepo(projectId);
    const hasToken = await activeGitRepo.hasCredential(projectId);

    return {
      initialized: true,
      branch: currentBranch || repoMeta?.currentBranch || 'main',
      remote: remote || repoMeta?.remoteUrl || null,
      hasToken,
      skippedPaths: repoMeta?.skippedPaths || [],
      lastFetchAt: repoMeta?.lastFetchAt || null,
      headCommit,
    };
  } catch (err) {
    throw new ApiError(500, 'GIT_ERROR', `Failed to read git repository: ${err.message}`);
  }
}

/**
 * Initializes a real Git repository with initial project files (Endpoint #39 - Mastermind M2)
 */
export async function initGitRepository({
  projectId,
  defaultBranch = 'main',
  user,
  files = [],
}) {
  const dir = getProjectGitDir(projectId);

  if (isGitInitialized(projectId)) {
    throw new ApiError(409, 'ALREADY_INITIALIZED', 'Git repository is already initialized for this project');
  }

  try {
    await fs.promises.mkdir(dir, { recursive: true });

    // Initialize actual Git repository
    await git.init({
      fs,
      dir,
      defaultBranch,
    });

    let headCommit = null;

    // If project has files, write them to disk and create initial commit
    if (files.length > 0) {
      for (const file of files) {
        // Strip leading slash if present
        const cleanPath = (file.path || file.name).replace(/^\/+/, '');
        const targetPath = path.join(dir, cleanPath);

        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.promises.writeFile(targetPath, file.content || '', 'utf8');

        await git.add({
          fs,
          dir,
          filepath: cleanPath,
        });
      }

      const commitOid = await git.commit({
        fs,
        dir,
        message: 'Initial commit',
        author: {
          name: user?.name || 'DevSync Developer',
          email: user?.email || 'dev@devsync.io',
        },
      });

      headCommit = {
        hash: commitOid,
        message: 'Initial commit',
        author: user?.name || 'DevSync Developer',
        timestamp: new Date().toISOString(),
      };
    }

    await activeGitRepo.upsertRepo({
      projectId,
      defaultBranch,
      currentBranch: defaultBranch,
      remoteName: 'origin',
      remoteUrl: null,
      createdById: user?.id || null,
    });

    if (headCommit) {
      await activeGitRepo.recordCommit({
        projectId,
        sha: headCommit.hash,
        branch: defaultBranch,
        message: headCommit.message,
        parents: [],
        authorUserId: user?.id || null,
        authorName: user?.name || 'DevSync Developer',
        authorEmail: user?.email || 'dev@devsync.io',
        committedAt: new Date(headCommit.timestamp),
      });
    }

    return {
      initialized: true,
      branch: defaultBranch,
      remote: null,
      headCommit,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'GIT_INIT_FAILED', `Failed to initialize git repository: ${err.message}`);
  }
}

/**
 * Sets remote URL and credentials for project repository (Endpoint #40 - Mastermind M2)
 */
export async function setGitRemote({
  projectId,
  url,
  token,
  removeToken = false,
  name = 'origin',
  username = 'x-access-token',
  userId = null,
}) {
  validateSafeGitRemoteUrl(url);
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  try {
    try {
      await git.deleteRemote({ fs, dir, remote: name });
    } catch {
      // Remote didn't exist yet, ignore
    }

    await git.addRemote({
      fs,
      dir,
      remote: name,
      url,
    });

    // Persist remote metadata and encrypted credentials in PostgreSQL (never plaintext JSON on disk)
    const currentBranch = (await git.currentBranch({ fs, dir })) || 'main';
    await activeGitRepo.updateRepoState(projectId, {
      remoteName: name,
      remoteUrl: url,
      currentBranch,
      createdById: userId,
    });

    if (removeToken || token === null) {
      await activeGitRepo.deleteCredential?.(projectId);
    } else if (typeof token === 'string' && token.length > 0) {
      await activeGitRepo.upsertCredential({
        projectId,
        username,
        token,
        createdById: userId,
      });
    }

    // Remove any legacy plaintext credential file if it exists on disk
    const legacyAuthFile = path.join(dir, '.git', 'devsync-auth.json');
    if (fs.existsSync(legacyAuthFile)) {
      await fs.promises.unlink(legacyAuthFile).catch(() => {});
    }

    const hasToken = await activeGitRepo.hasCredential(projectId);

    return {
      name,
      url,
      hasToken,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'GIT_REMOTE_FAILED', `Failed to configure git remote: ${err.message}`);
  }
}

/**
 * Connects and clones an existing remote repository (Endpoint #41 - Mastermind M2)
 */
export async function cloneGitRepository({
  projectId,
  url,
  token,
  branch = 'main',
  username = 'x-access-token',
  userId = null,
}) {
  validateSafeGitRemoteUrl(url);
  const dir = getProjectGitDir(projectId);

  if (isGitInitialized(projectId)) {
    throw new ApiError(409, 'ALREADY_INITIALIZED', 'Git repository is already initialized for this project');
  }

  try {
    await fs.promises.mkdir(dir, { recursive: true });

    await git.clone({
      fs,
      http,
      dir,
      url,
      ref: branch,
      singleBranch: true,
      depth: 10,
      onAuth: () => (token ? { username: username || 'x-access-token', password: token } : undefined),
    });

    await activeGitRepo.upsertRepo({
      projectId,
      defaultBranch: branch,
      currentBranch: branch,
      remoteName: 'origin',
      remoteUrl: url,
      lastFetchAt: new Date(),
      createdById: userId,
    });

    if (token) {
      await activeGitRepo.upsertCredential({
        projectId,
        username,
        token,
        createdById: userId,
      });
    }

    try {
      const clonedCommits = await git.log({ fs, dir, ref: branch, depth: 10 });
      await activeGitRepo.recordCommitsBatch(
        projectId,
        clonedCommits.map((c) => ({
          sha: c.oid,
          branch,
          message: c.commit.message.trim(),
          parents: c.commit.parent || [],
          authorName: c.commit.author.name,
          authorEmail: c.commit.author.email,
          committedAt: new Date(c.commit.author.timestamp * 1000),
        }))
      );
    } catch {
      // Empty remote repository
    }

    return {
      initialized: true,
      branch,
      remote: url,
      dir,
    };
  } catch (err) {
    await rollbackClonedGitRepo(projectId);
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, 'GIT_REMOTE_ERROR', `Failed to clone repository: ${err.message}`);
  }
}

/**
 * Gets real changed files status from Git working directory (Endpoint #42 - Mastermind M2)
 */
export async function getGitStatus(projectId) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  try {
    const skippedSet = await getSkippedPathsSet(projectId);
    const currentBranch = await git.currentBranch({ fs, dir });
    const matrix = await git.statusMatrix({ fs, dir });

    const staged = [];
    const modified = [];
    const untracked = [];
    const deleted = [];

    for (const row of matrix) {
      const [filepath, head, workdir, stage] = row;

      // Skip .git folder and preserved non-editable binaries/skipped paths
      if (filepath.startsWith('.git/') || skippedSet.has(filepath)) continue;

      // Untracked: not in HEAD, in WORKDIR, not in index
      if (head === 0 && workdir === 2 && stage === 0) {
        untracked.push(filepath);
      }
      // Staged new: not in HEAD, in WORKDIR, in index
      else if (head === 0 && workdir === 2 && stage === 2) {
        staged.push(filepath);
      }
      // Modified workdir: in HEAD, in WORKDIR, workdir != stage
      else if (head === 1 && workdir === 2 && stage === 1) {
        modified.push(filepath);
      }
      // Staged modified: in HEAD, in WORKDIR, workdir == stage, stage != head
      else if (head === 1 && workdir === 2 && stage === 2) {
        staged.push(filepath);
      }
      // Staged deleted: in HEAD, removed from workdir and index
      else if (head === 1 && workdir === 0 && stage === 0) {
        staged.push(filepath);
      }
      // Deleted from workdir (unstaged): in HEAD, workdir == 0
      else if (head === 1 && workdir === 0) {
        deleted.push(filepath);
      }
    }

    const clean =
      staged.length === 0 &&
      modified.length === 0 &&
      untracked.length === 0 &&
      deleted.length === 0;

    return {
      clean,
      branch: currentBranch || 'main',
      staged,
      modified,
      untracked,
      deleted,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'GIT_STATUS_FAILED', `Failed to get git status: ${err.message}`);
  }
}

// In-memory mutex for per-project mutating Git operations (Blueprint Section 7.9 & Page 30)
const projectLocks = new Set();

export async function withGitLock(projectId, fn) {
  if (projectLocks.has(projectId)) {
    throw new ApiError(409, 'GIT_BUSY', 'Another Git operation is currently running on this project');
  }
  projectLocks.add(projectId);
  try {
    return await fn();
  } finally {
    projectLocks.delete(projectId);
  }
}

/**
 * Stages paths or entire working directory (Endpoint #43 - Mastermind M2)
 */
export async function stageGitPaths({ projectId, paths }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    try {
      let stagedCount = 0;
      const skippedSet = await getSkippedPathsSet(projectId);

      if (paths.includes('.')) {
        const matrix = await git.statusMatrix({ fs, dir });
        for (const [filepath, head, workdir] of matrix) {
          if (filepath.startsWith('.git/') || skippedSet.has(filepath)) continue;
          if (workdir === 0 && head === 1) {
            // Deleted in workdir, remove from git index
            await git.remove({ fs, dir, filepath });
            stagedCount++;
          } else if (workdir === 2) {
            // New or modified in workdir, add to git index
            await git.add({ fs, dir, filepath });
            stagedCount++;
          }
        }
      } else {
        for (const p of paths) {
          const cleanPath = p.replace(/^\/+/, '');
          const targetPath = path.join(dir, cleanPath);
          const exists = fs.existsSync(targetPath);

          if (exists) {
            await git.add({ fs, dir, filepath: cleanPath });
          } else {
            try {
              await git.remove({ fs, dir, filepath: cleanPath });
            } catch {
              // File wasn't tracked, ignore
            }
          }
          stagedCount++;
        }
      }

      return { staged: stagedCount };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_STAGE_FAILED', `Failed to stage paths: ${err.message}`);
    }
  });
}

/**
 * Unstages paths from the Git index (Endpoint #44 - Mastermind M2)
 */
export async function unstageGitPaths({ projectId, paths }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    try {
      let unstagedCount = 0;

      if (paths.includes('.')) {
        const matrix = await git.statusMatrix({ fs, dir });
        for (const [filepath, head, , stage] of matrix) {
          if (filepath.startsWith('.git/')) continue;
          if (head !== stage) {
            await git.resetIndex({ fs, dir, filepath });
            unstagedCount++;
          }
        }
      } else {
        for (const p of paths) {
          const cleanPath = p.replace(/^\/+/, '');
          await git.resetIndex({ fs, dir, filepath: cleanPath });
          unstagedCount++;
        }
      }

      return { unstaged: unstagedCount };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_UNSTAGE_FAILED', `Failed to unstage paths: ${err.message}`);
    }
  });
}

/**
 * Discards working copy changes, restoring HEAD content (Endpoint #45 - Mastermind M2)
 */
export async function discardGitChanges({ projectId, paths }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    try {
      const skippedSet = await getSkippedPathsSet(projectId);
      let discardedCount = 0;
      let targetPaths = [];

      if (paths.includes('.')) {
        const matrix = await git.statusMatrix({ fs, dir });
        for (const [filepath, head, workdir, stage] of matrix) {
          if (filepath.startsWith('.git/') || skippedSet.has(filepath)) continue;
          if (head !== workdir || head !== stage) {
            targetPaths.push(filepath);
          }
        }
      } else {
        targetPaths = paths.map((p) => p.replace(/^\/+/, ''));
      }

      for (const filepath of targetPaths) {
        const targetPath = path.join(dir, filepath);
        let inHead = false;
        try {
          const matrix = await git.statusMatrix({ fs, dir, filter: (f) => f === filepath });
          if (matrix.length > 0 && matrix[0][1] === 1) {
            inHead = true;
          }
        } catch {
          // Ignore
        }

        if (inHead) {
          // Restore working directory content from HEAD
          await git.checkout({ fs, dir, filepaths: [filepath], force: true });
          // Reset index entry as well
          await git.resetIndex({ fs, dir, filepath });
        } else {
          // Untracked file: remove from working copy
          if (fs.existsSync(targetPath)) {
            await fs.promises.unlink(targetPath);
          }
          await git.resetIndex({ fs, dir, filepath }).catch(() => {});
        }
        discardedCount++;
      }

      return { discarded: discardedCount };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_DISCARD_FAILED', `Failed to discard changes: ${err.message}`);
    }
  });
}

/**
 * Commits staged changes to the repository (Endpoint #46 - Mastermind M2)
 */
export async function commitStagedChanges({ projectId, message, user }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    try {
      const matrix = await git.statusMatrix({ fs, dir });
      const stagedFiles = matrix.filter(([filepath, head, , stage]) => {
        if (filepath.startsWith('.git/')) return false;
        return head !== stage;
      });

      if (stagedFiles.length === 0) {
        throw new ApiError(400, 'NOTHING_TO_COMMIT', 'No changes staged to commit');
      }

      const author = {
        name: user?.name || 'DevSync Developer',
        email: user?.email || 'dev@devsync.io',
      };

      const currentBranch = (await git.currentBranch({ fs, dir })) || 'main';
      let parents = [];
      try {
        const parentOid = await git.resolveRef({ fs, dir, ref: currentBranch });
        if (parentOid) parents = [parentOid];
      } catch {
        // First commit on branch
      }

      const sha = await git.commit({
        fs,
        dir,
        message,
        author,
      });

      const committedAt = new Date();

      await activeGitRepo.recordCommit({
        projectId,
        sha,
        branch: currentBranch,
        message,
        parents,
        authorUserId: user?.id || null,
        authorName: author.name,
        authorEmail: author.email,
        committedAt,
      });

      return {
        commit: {
          sha,
          message,
          author: {
            userId: user?.id,
            name: author.name,
            email: author.email,
          },
          committedAt: committedAt.toISOString(),
        },
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_COMMIT_FAILED', `Failed to commit staged changes: ${err.message}`);
    }
  });
}

/**
 * Gets paginated commit history for a branch (Endpoint #47 - Mastermind M2)
 */
export async function getGitLog({ projectId, branch, page = 1, limit = 20 }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  try {
    const currentBranch = branch || (await git.currentBranch({ fs, dir })) || 'main';
    let rawCommits = [];

    try {
      rawCommits = await git.log({
        fs,
        dir,
        ref: currentBranch,
        depth: 500,
      });
    } catch (err) {
      // Empty repo with no commits yet returns empty items
      if (err.name === 'NotFoundError' || err.code === 'NotFoundError') {
        return {
          items: [],
          page: Number(page),
          limit: Number(limit),
          total: 0,
        };
      }
      throw err;
    }

    const allCommits = rawCommits.map((c) => ({
      sha: c.oid,
      message: c.commit.message.trim(),
      author: {
        name: c.commit.author.name,
        email: c.commit.author.email,
      },
      committedAt: new Date(c.commit.author.timestamp * 1000).toISOString(),
      parents: c.commit.parent || [],
    }));

    const pageNum = Number(page) || 1;
    const limitNum = Number(limit) || 20;
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedCommits = allCommits.slice(startIndex, startIndex + limitNum);

    for (const commitItem of paginatedCommits) {
      try {
        const parentSha = commitItem.parents?.[0];
        const trees = parentSha
          ? [git.TREE({ ref: parentSha }), git.TREE({ ref: commitItem.sha })]
          : [git.TREE({ ref: commitItem.sha })];
        const changed = [];
        await git.walk({
          fs,
          dir,
          trees,
          map: async (filepath, entries) => {
            if (filepath === '.') return;
            const [a, b] = parentSha ? entries : [null, entries[0]];
            const typeA = await a?.type();
            const typeB = await b?.type();
            if (typeA === 'tree' || typeB === 'tree') return;
            const oidA = await a?.oid();
            const oidB = await b?.oid();
            if (oidA !== oidB) {
              changed.push(filepath);
            }
          },
        });
        commitItem.files = changed;
      } catch {
        commitItem.files = [];
      }
    }

    return {
      items: paginatedCommits,
      page: pageNum,
      limit: limitNum,
      total: allCommits.length,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'GIT_LOG_FAILED', `Failed to retrieve git log: ${err.message}`);
  }
}

/**
 * Gets file diff between working copy/index and HEAD, or commit vs parent (Endpoint #48 - Mastermind M2)
 */
export async function getGitDiff({ projectId, path: rawPath, staged, commit }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  const cleanPath = rawPath.replace(/^\/+/, '');
  const targetPath = path.join(dir, cleanPath);
  const ext = path.extname(cleanPath);
  const langConfig = getLanguageByExt(ext);
  const language = langConfig ? langConfig.key : 'text';

  let original = '';
  let modified = '';

  try {
    if (commit) {
      // 1. Commit vs Parent Commit diff
      let commitObj;
      try {
        commitObj = await git.readCommit({ fs, dir, oid: commit });
      } catch (err) {
        throw new ApiError(404, 'NOT_FOUND', `Commit '${commit}' not found`);
      }

      // Read modified blob at commit
      try {
        const { blob } = await git.readBlob({ fs, dir, oid: commit, filepath: cleanPath });
        modified = Buffer.from(blob).toString('utf8');
      } catch {
        modified = '';
      }

      // Read original blob at parent commit (if any)
      const parentSha = commitObj.commit.parent && commitObj.commit.parent[0];
      if (parentSha) {
        try {
          const { blob } = await git.readBlob({ fs, dir, oid: parentSha, filepath: cleanPath });
          original = Buffer.from(blob).toString('utf8');
        } catch {
          original = '';
        }
      }

      if (!modified && !original) {
        throw new ApiError(404, 'NOT_FOUND', `File '${cleanPath}' not found in commit ${commit} or its parent`);
      }
    } else {
      // 2. Working copy or Staged diff vs HEAD
      let headSha = null;
      try {
        headSha = await git.resolveRef({ fs, dir, ref: 'HEAD' });
      } catch {
        // No HEAD commits yet
      }

      if (headSha) {
        try {
          const { blob } = await git.readBlob({ fs, dir, oid: headSha, filepath: cleanPath });
          original = Buffer.from(blob).toString('utf8');
        } catch {
          original = '';
        }
      }

      // Modified side: staged index blob (when staged=true) or working tree file on disk
      let readStaged = false;
      if (staged === true || staged === 'true') {
        try {
          let stageBuf = null;
          await git.walk({
            fs,
            dir,
            trees: [git.STAGE()],
            map: async (filepath, [stageEntry]) => {
              if (filepath === cleanPath && stageEntry) {
                const raw = await stageEntry.content();
                if (raw) stageBuf = Buffer.from(raw);
              }
              return undefined;
            },
          });
          if (stageBuf !== null) {
            modified = stageBuf.includes(0)
              ? '[Binary file content omitted]'
              : stageBuf.toString('utf8');
            readStaged = true;
          }
        } catch {
          readStaged = false;
        }
      }

      if (!readStaged) {
        if (fs.existsSync(targetPath)) {
          try {
            const raw = await fs.promises.readFile(targetPath);
            modified = raw.includes(0)
              ? '[Binary file content omitted]'
              : raw.toString('utf8');
          } catch {
            modified = '';
          }
        } else {
          modified = '';
        }
      }

      if (!original && !modified) {
        throw new ApiError(404, 'NOT_FOUND', `File '${cleanPath}' not found in HEAD or working directory`);
      }
    }

    return {
      path: cleanPath,
      language,
      original,
      modified,
      diff: {
        path: cleanPath,
        language,
        original,
        modified,
      },
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'GIT_DIFF_FAILED', `Failed to generate git diff: ${err.message}`);
  }
}

/**
 * Lists all local and remote branches (Endpoint #49 - Mastermind M2)
 */
export async function getGitBranches(projectId) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  try {
    const current = (await git.currentBranch({ fs, dir })) || 'main';
    const localBranchNames = await git.listBranches({ fs, dir });

    if (localBranchNames.length === 0) {
      return {
        current,
        branches: [
          {
            name: current,
            sha: null,
            current: true,
          },
        ],
      };
    }

    const branches = [];
    for (const name of localBranchNames) {
      let sha = null;
      try {
        sha = await git.resolveRef({ fs, dir, ref: name });
      } catch {
        // Branch without commits yet
      }

      branches.push({
        name,
        sha,
        current: name === current,
      });
    }

    // Include remote branches if available
    try {
      const remoteBranchNames = await git.listBranches({ fs, dir, remote: 'origin' });
      for (const rName of remoteBranchNames) {
        const fullRemoteName = `origin/${rName}`;
        let sha = null;
        try {
          sha = await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${rName}` });
        } catch {
          // Ignore
        }
        branches.push({
          name: fullRemoteName,
          sha,
          current: false,
        });
      }
    } catch {
      // No remotes configured
    }

    return {
      current,
      branches,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'GIT_BRANCHES_FAILED', `Failed to list branches: ${err.message}`);
  }
}

/**
 * Creates a new branch from a specified ref or current branch (Endpoint #50 - Mastermind M2)
 */
export async function createGitBranch({ projectId, name, from, checkout = false }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    const existing = await git.listBranches({ fs, dir });
    if (existing.includes(name)) {
      throw new ApiError(409, 'BRANCH_EXISTS', `Branch '${name}' already exists`);
    }

    try {
      const fromRef = from || (await git.currentBranch({ fs, dir })) || 'main';
      await git.branch({ fs, dir, ref: name, object: fromRef });

      let sha = null;
      try {
        sha = await git.resolveRef({ fs, dir, ref: name });
      } catch {
        // Empty repo
      }

      if (checkout) {
        await git.checkout({ fs, dir, ref: name, force: true });
        await activeGitRepo.updateRepoState(projectId, { currentBranch: name });
      }

      return {
        branch: {
          name,
          sha,
        },
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_BRANCH_FAILED', `Failed to create branch: ${err.message}`);
    }
  });
}

/**
 * Checks out an existing branch (Endpoint #51 - Mastermind M2)
 */
export async function checkoutGitBranch({ projectId, branch, force = false }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    const existing = await git.listBranches({ fs, dir });
    if (!existing.includes(branch)) {
      throw new ApiError(404, 'NOT_FOUND', `Branch '${branch}' not found`);
    }

    if (!force) {
      const status = await getGitStatus(projectId);
      if (!status.clean) {
        throw new ApiError(409, 'DIRTY_WORKING_TREE', 'Checkout blocked: working tree has uncommitted changes');
      }
    }

    try {
      await git.checkout({ fs, dir, ref: branch, force: Boolean(force) });
      await activeGitRepo.updateRepoState(projectId, { currentBranch: branch });

      return {
        branch,
        changedFiles: 0,
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_CHECKOUT_FAILED', `Failed to checkout branch: ${err.message}`);
    }
  });
}

/**
 * Deletes a branch by name (Endpoint #52 - Mastermind M2)
 */
export async function deleteGitBranch({ projectId, name }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    const current = (await git.currentBranch({ fs, dir })) || 'main';
    if (name === current) {
      throw new ApiError(400, 'CANNOT_DELETE_CURRENT', 'Cannot delete the currently checked out branch');
    }

    const existing = await git.listBranches({ fs, dir });
    if (!existing.includes(name)) {
      throw new ApiError(404, 'NOT_FOUND', `Branch '${name}' not found`);
    }

    try {
      await git.deleteBranch({ fs, dir, ref: name });
      return { success: true };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, 'GIT_DELETE_BRANCH_FAILED', `Failed to delete branch: ${err.message}`);
    }
  });
}

/**
 * Pulls changes from remote repository (Endpoint #53 - Mastermind M2)
 */
export async function pullGitRepository({ projectId, branch, user }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    // 1. Check uncommitted changes in working tree
    const status = await getGitStatus(projectId);
    if (!status.clean) {
      throw new ApiError(409, 'DIRTY_WORKING_TREE', 'Pull blocked: working tree has uncommitted changes');
    }

    // 2. Check remote configured
    const remotes = await git.listRemotes({ fs, dir });
    if (!remotes || remotes.length === 0) {
      throw new ApiError(400, 'NO_REMOTE', 'No remote configured. Use PUT /git/remote first.');
    }

    const currentBranch = branch || (await git.currentBranch({ fs, dir })) || 'main';
    const credential = await activeGitRepo.getDecryptedCredential(projectId);
    const token = credential?.token || null;

    try {
      const prevHead = await git.resolveRef({ fs, dir, ref: 'HEAD' }).catch(() => null);
      await git.pull({
        fs,
        http,
        dir,
        ref: currentBranch,
        singleBranch: true,
        author: {
          name: user?.name || 'DevSync Developer',
          email: user?.email || 'dev@devsync.io',
        },
        onAuth: () => (token ? { username: credential?.username || 'x-access-token', password: token } : undefined),
      });
      const nextHead = await git.resolveRef({ fs, dir, ref: 'HEAD' }).catch(() => null);

      await activeGitRepo.updateRepoState(projectId, {
        currentBranch,
        lastFetchAt: new Date(),
      });

      try {
        const recentCommits = await git.log({ fs, dir, ref: currentBranch, depth: 20 });
        await activeGitRepo.recordCommitsBatch(
          projectId,
          recentCommits.map((c) => ({
            sha: c.oid,
            branch: currentBranch,
            message: c.commit.message.trim(),
            parents: c.commit.parent || [],
            authorName: c.commit.author.name,
            authorEmail: c.commit.author.email,
            committedAt: new Date(c.commit.author.timestamp * 1000),
          }))
        );
      } catch {
        // Non-fatal cache sync error
      }

      return {
        result: prevHead && nextHead && prevHead === nextHead ? 'up-to-date' : 'fast-forward',
        head: nextHead,
      };
    } catch (err) {
      if (err.name === 'MergeConflictError' || err.code === 'MergeConflictError') {
        const conflicts = err.data?.filepaths || [];
        throw new ApiError(409, 'MERGE_CONFLICTS', 'Pull aborted due to merge conflicts', conflicts);
      }
      throw new ApiError(502, 'GIT_REMOTE_ERROR', `Git remote error: ${err.message}`);
    }
  });
}

/**
 * Pushes changes to remote repository (Endpoint #54 - Mastermind M2)
 */
export async function pushGitRepository({ projectId, branch }) {
  const dir = getProjectGitDir(projectId);

  if (!isGitInitialized(projectId)) {
    throw new ApiError(400, 'GIT_NOT_INITIALIZED', 'Git repository is not initialized for this project');
  }

  return withGitLock(projectId, async () => {
    // 1. Check remote configured
    const remotes = await git.listRemotes({ fs, dir });
    if (!remotes || remotes.length === 0) {
      throw new ApiError(400, 'NO_REMOTE', 'No remote configured. Use PUT /git/remote first.');
    }

    const currentBranch = branch || (await git.currentBranch({ fs, dir })) || 'main';
    const credential = await activeGitRepo.getDecryptedCredential(projectId);
    const token = credential?.token || null;

    try {
      const pushResult = await git.push({
        fs,
        http,
        dir,
        remote: 'origin',
        ref: currentBranch,
        onAuth: () => (token ? { username: credential?.username || 'x-access-token', password: token } : undefined),
      });

      return {
        pushed: true,
        ref: `refs/heads/${currentBranch}`,
        result: pushResult,
      };
    } catch (err) {
      if (err.name === 'PushRejectedError' || err.code === 'PushRejectedError') {
        throw new ApiError(409, 'NON_FAST_FORWARD', 'Push rejected: remote has newer changes. Pull first.');
      }
      throw new ApiError(502, 'GIT_REMOTE_ERROR', `Git remote error: ${err.message}`);
    }
  });
}
