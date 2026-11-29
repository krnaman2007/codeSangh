import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import env from '../config/env.js';
import { docker, isDockerRunning } from '../config/docker.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { projectPresence } from '../sockets/index.js';
import { voiceRooms } from './voice.service.js';
import { getActiveDebugSession } from '../repositories/debug.repo.js';
import { stopDapSession, stopProjectDebugRuntimes } from './debug.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '../..');

function resolveDir(configuredPath, fallbackRel) {
  const target = configuredPath || fallbackRel;
  return path.isAbsolute(target) ? target : path.resolve(SERVER_ROOT, target);
}

async function removePathIfExists(targetPath) {
  if (!targetPath) return;
  try {
    await fs.promises.rm(targetPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Cleans up in-memory collaboration docs and file rooms after node/subtree deletion.
 */
export async function cleanupDeletedNodes(projectId, deletedIds = []) {
  const activeDebug = await getActiveDebugSession(projectId).catch(() => null);
  if (activeDebug && deletedIds.includes(activeDebug.fileId)) {
    await stopDapSession(activeDebug.id, projectId, { reason: 'file_deleted' }).catch(() => {});
  }

  for (const id of deletedIds) {
    try {
      yjsManager.destroyFile(id);
    } catch {
      // Ignore individual Yjs doc destruction error
    }

    if (global.io) {
      try {
        global.io.to(`file:${id}`).emit('file:deleted', { projectId, fileId: id });
        global.io.in(`file:${id}`).socketsLeave(`file:${id}`);
      } catch {
        // Non-fatal in non-socket test runs
      }
    }
  }
}

/**
 * Post-delete cleanup for project resources outside PostgreSQL FK cascades:
 * - Broadcasts project:deleted and clears Socket.IO rooms/presence/voice state
 * - Destroys in-memory Y.Docs for deleted project files
 * - Stops/removes project Docker container and image (when Docker is running)
 * - Removes project workspace, git repository directory, and any legacy JSON files
 */
export async function cleanupProjectResources(
  projectId,
  { fileIds = [], imageTag = null, storageRoot = null } = {}
) {
  // 1. Socket.IO room teardown & presence cleanup
  if (global.io) {
    try {
      global.io.to(`project:${projectId}`).emit('project:deleted', { projectId });
      global.io.in(`project:${projectId}`).socketsLeave(`project:${projectId}`);
      global.io.in(`voice:${projectId}`).socketsLeave(`voice:${projectId}`);
    } catch {
      // Ignore socket broadcast errors outside runtime
    }
  }

  projectPresence.delete(projectId);
  voiceRooms.delete(projectId);
  await stopProjectDebugRuntimes(projectId, 'project_deleted').catch(() => {});

  // 2. Yjs in-memory docs cleanup
  await cleanupDeletedNodes(projectId, fileIds);

  // 3. Docker container and image cleanup
  try {
    if (await isDockerRunning()) {
      try {
        const container = docker.getContainer(`devsync-${projectId}`);
        await container.stop().catch(() => {});
        await container.remove({ force: true }).catch(() => {});
      } catch {
        // Container may not exist
      }

      if (imageTag) {
        try {
          const image = docker.getImage(imageTag);
          await image.remove({ force: true }).catch(() => {});
        } catch {
          // Image may not exist
        }
      }
    }
  } catch {
    // Ignore Docker check errors when daemon is absent
  }

  // 4. Filesystem directories (workspace, git repo, and any legacy storage directories)
  const workspaceDir = storageRoot
    ? path.join(storageRoot, 'workspaces', projectId)
    : path.join(resolveDir(env.WORKSPACE_DIR, 'storage/workspaces'), projectId);
  const gitDir = storageRoot
    ? path.join(storageRoot, 'git', projectId)
    : path.join(resolveDir(env.GIT_DATA_DIR, 'storage/git'), projectId);
  const baseStorage = storageRoot || path.resolve(SERVER_ROOT, 'storage');

  await Promise.all([
    removePathIfExists(workspaceDir),
    removePathIfExists(gitDir),
    removePathIfExists(path.join(baseStorage, 'settings', `${projectId}.json`)),
    removePathIfExists(path.join(baseStorage, 'environments', `${projectId}.json`)),
    removePathIfExists(path.join(baseStorage, 'ai', projectId)),
  ]);
}
