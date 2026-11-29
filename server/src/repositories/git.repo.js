import prisma from '../db/prisma.js';
import { encryptSecret, decryptSecret } from '../utils/crypto.js';

/**
 * Git Metadata, Encrypted Credential, and Commit Cache Repository (Blueprint Section 5.8)
 */

export async function getGitRepoRecord(projectId) {
  return prisma.gitRepo.findUnique({
    where: { projectId },
  });
}

export async function upsertGitRepoRecord({
  projectId,
  defaultBranch = 'main',
  currentBranch = 'main',
  remoteName = 'origin',
  remoteUrl = null,
  skippedPaths = [],
  lastFetchAt = undefined,
  createdById = null,
}) {
  const createData = {
    projectId,
    defaultBranch,
    currentBranch,
    remoteName,
    remoteUrl,
    skippedPaths,
    ...(lastFetchAt !== undefined ? { lastFetchAt } : {}),
    createdById,
  };

  const updateData = {
    defaultBranch,
    currentBranch,
    remoteName,
    remoteUrl,
    skippedPaths,
    ...(lastFetchAt !== undefined ? { lastFetchAt } : {}),
  };

  return prisma.gitRepo.upsert({
    where: { projectId },
    create: createData,
    update: updateData,
  });
}

export async function updateGitRepoState(projectId, patch) {
  const existing = await prisma.gitRepo.findUnique({
    where: { projectId },
    select: { projectId: true },
  });

  if (!existing) {
    return prisma.gitRepo.create({
      data: {
        projectId,
        defaultBranch: patch.defaultBranch || 'main',
        currentBranch: patch.currentBranch || patch.defaultBranch || 'main',
        remoteName: patch.remoteName || 'origin',
        remoteUrl: patch.remoteUrl ?? null,
        skippedPaths: patch.skippedPaths || [],
        lastFetchAt: patch.lastFetchAt ?? null,
        createdById: patch.createdById || null,
      },
    });
  }

  return prisma.gitRepo.update({
    where: { projectId },
    data: patch,
  });
}

export async function upsertGitCredentialRecord({
  projectId,
  username = 'x-access-token',
  token,
  createdById = null,
}) {
  const { tokenEnc, iv, authTag } = encryptSecret(token);

  return prisma.gitCredential.upsert({
    where: { projectId },
    create: {
      projectId,
      username: String(username || 'x-access-token').slice(0, 100),
      tokenEnc,
      iv,
      authTag,
      createdById,
    },
    update: {
      username: String(username || 'x-access-token').slice(0, 100),
      tokenEnc,
      iv,
      authTag,
      ...(createdById ? { createdById } : {}),
    },
    select: {
      projectId: true,
      username: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export async function hasGitCredentialRecord(projectId) {
  const row = await prisma.gitCredential.findUnique({
    where: { projectId },
    select: { projectId: true },
  });
  return Boolean(row);
}

/**
 * Decrypts and returns { username, token } strictly for backend isomorphic-git transport calls.
 * Never pass the returned token back in API responses or logs.
 */
export async function getDecryptedGitCredentialRecord(projectId) {
  const row = await prisma.gitCredential.findUnique({
    where: { projectId },
    select: {
      username: true,
      tokenEnc: true,
      iv: true,
      authTag: true,
    },
  });
  if (!row) return null;

  const token = decryptSecret({
    tokenEnc: row.tokenEnc,
    iv: row.iv,
    authTag: row.authTag,
  });

  return {
    username: row.username,
    token,
  };
}

export async function deleteGitCredentialRecord(projectId) {
  return prisma.gitCredential.deleteMany({
    where: { projectId },
  });
}

export async function recordGitCommit({
  projectId,
  sha,
  branch = 'main',
  message,
  parents = [],
  authorUserId = null,
  authorName,
  authorEmail,
  committedAt = new Date(),
}) {
  return prisma.gitCommit.upsert({
    where: {
      projectId_sha_branch: {
        projectId,
        sha,
        branch,
      },
    },
    create: {
      projectId,
      sha,
      branch,
      message,
      parents,
      authorUserId,
      authorName: String(authorName || 'DevSync Developer').slice(0, 100),
      authorEmail: String(authorEmail || 'dev@devsync.io').slice(0, 254),
      committedAt: committedAt instanceof Date ? committedAt : new Date(committedAt),
    },
    update: {
      message,
      parents,
      ...(authorUserId ? { authorUserId } : {}),
    },
  });
}

export async function recordGitCommitsBatch(projectId, commits) {
  if (!commits || commits.length === 0) return { count: 0 };
  return prisma.gitCommit.createMany({
    data: commits.map((c) => ({
      projectId,
      sha: c.sha,
      branch: c.branch || 'main',
      message: c.message,
      parents: c.parents || [],
      authorUserId: c.authorUserId || null,
      authorName: String(c.authorName || 'DevSync Developer').slice(0, 100),
      authorEmail: String(c.authorEmail || 'dev@devsync.io').slice(0, 254),
      committedAt: c.committedAt instanceof Date ? c.committedAt : new Date(c.committedAt),
    })),
    skipDuplicates: true,
  });
}

export async function listGitCommits({ projectId, branch, page = 1, limit = 20 }) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const where = {
    projectId,
    ...(branch ? { branch } : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.gitCommit.count({ where }),
    prisma.gitCommit.findMany({
      where,
      orderBy: { committedAt: 'desc' },
      skip: (p - 1) * l,
      take: l,
    }),
  ]);

  return { total, items: rows, page: p, limit: l };
}

export async function deleteGitRepoRecords(projectId) {
  return prisma.$transaction([
    prisma.gitCommit.deleteMany({ where: { projectId } }),
    prisma.gitCredential.deleteMany({ where: { projectId } }),
    prisma.gitRepo.deleteMany({ where: { projectId } }),
  ]);
}
