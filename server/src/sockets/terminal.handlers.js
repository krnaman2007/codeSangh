import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import prisma from '../db/prisma.js';
import env from '../config/env.js';
import { docker, isDockerRunning } from '../config/docker.js';
import { getProjectEnvironment } from '../services/environment.service.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { findNodeById } from '../repositories/node.repo.js';
import { LIMITS } from '../constants/limits.js';
import {
  SOCKET_EVENTS,
  SOCKET_SCHEMAS,
  createSocketThrottle,
  validateSocketPayload,
} from './contracts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_BASE_DIR = path.resolve(__dirname, '../../', env.WORKSPACE_DIR || 'storage/workspaces');

/** @type {Map<string, { projectId: string, exec: any, stream: any }>} */
const ptySessions = new Map();
const terminalInputThrottle = createSocketThrottle(100, 1000);

async function syncProjectWorkspaceToDisk(projectId) {
  const workspaceDir = path.join(WORKSPACE_BASE_DIR, projectId);
  await fs.promises.mkdir(workspaceDir, { recursive: true });

  const nodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: { id: true, name: true, type: true, content: true, parentId: true },
  });

  for (const node of nodes) {
    const relPath = await computeNodePath(node, findNodeById);
    const cleanRel = relPath.replace(/^\/+/, '');
    if (!cleanRel) continue;
    const absPath = path.join(workspaceDir, cleanRel);
    if (node.type === 'folder') {
      await fs.promises.mkdir(absPath, { recursive: true });
    } else {
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
      await fs.promises.writeFile(absPath, node.content || '', 'utf8');
    }
  }

  return workspaceDir;
}

async function ensureProjectContainer(projectId, imageTag, workspaceDir) {
  const containerName = `devsync-${projectId}`;
  let container;
  try {
    container = docker.getContainer(containerName);
    const info = await container.inspect();
    if (!info.State.Running) {
      await container.start();
    }
    return container;
  } catch {
    container = await docker.createContainer({
      name: containerName,
      Image: imageTag,
      Cmd: ['sleep', 'infinity'],
      WorkingDir: '/workspace',
      Tty: false,
      User: 'dev',
      HostConfig: {
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        NanoCpus: (env.ENV_CONTAINER_CPUS || LIMITS.ENV_CONTAINER_CPUS) * 1e9,
        Memory: (env.ENV_CONTAINER_MEMORY_MB || LIMITS.ENV_CONTAINER_MEMORY_MB) * 1024 * 1024,
        PidsLimit: env.ENV_CONTAINER_PIDS || LIMITS.ENV_CONTAINER_PIDS,
        Binds: [`${workspaceDir}:/workspace`],
        Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      },
    });
    await container.start();
    return container;
  }
}

export function closeTerminalSessionForSocket(socketId, filterProjectId = null) {
  const session = ptySessions.get(socketId);
  if (!session) return null;
  if (filterProjectId && session.projectId !== filterProjectId) return null;

  try {
    session.stream?.end?.();
    session.stream?.destroy?.();
  } catch {
    // Ignore close errors
  }
  ptySessions.delete(socketId);
  return session;
}

export function clearTerminalThrottle(socketId) {
  terminalInputThrottle.clear(socketId);
}

export function hasActiveTerminalSession(socketId, projectId = null) {
  const session = ptySessions.get(socketId);
  if (!session) return false;
  return projectId ? session.projectId === projectId : true;
}

export function registerTerminalHandlers(socket, resolveSocketRole) {
  socket.on(SOCKET_EVENTS.TERMINAL_OPEN, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.TERMINAL_OPEN], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, cols, rows } = validated.data;
    const role = await resolveSocketRole(socket, projectId);
    if (!role) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    }
    if (!['owner', 'editor'].includes(role)) {
      return ack?.({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Terminal container sessions require Editor or Owner access.',
      });
    }

    const projectEnv = await getProjectEnvironment(projectId);
    if (!projectEnv.configured || projectEnv.status !== 'ready' || !projectEnv.imageTag) {
      return ack?.({
        ok: false,
        code: 'ENV_NOT_READY',
        message:
          'Shared environment is not built and ready. Configure and build an environment first to attach a container shell.',
      });
    }

    const dockerAvailable = await isDockerRunning();
    if (!dockerAvailable) {
      return ack?.({
        ok: false,
        code: 'DOCKER_UNAVAILABLE',
        message: 'Docker daemon is unavailable. Container PTY terminal cannot start; keeping virtual shell.',
      });
    }

    try {
      closeTerminalSessionForSocket(socket.id);
      const workspaceDir = await syncProjectWorkspaceToDisk(projectId);
      const container = await ensureProjectContainer(projectId, projectEnv.imageTag, workspaceDir);

      const exec = await container.exec({
        Cmd: ['/bin/sh'],
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Env: Object.entries(projectEnv.envVars || {}).map(([k, v]) => `${k}=${v}`),
      });

      const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
      await exec.resize({ h: rows, w: cols }).catch(() => {});

      ptySessions.set(socket.id, { projectId, exec, stream });

      stream.on('data', (chunk) => {
        socket.emit(SOCKET_EVENTS.TERMINAL_OUTPUT, { projectId, data: chunk.toString('utf8') });
      });

      stream.on('end', () => {
        ptySessions.delete(socket.id);
        socket.emit(SOCKET_EVENTS.TERMINAL_CLOSED, { projectId, code: 0 });
      });

      socket.emit(SOCKET_EVENTS.TERMINAL_READY, { projectId, mode: 'container' });
      return ack?.({ ok: true, mode: 'container' });
    } catch (err) {
      return ack?.({
        ok: false,
        code: 'DOCKER_UNAVAILABLE',
        message: `Failed to attach container PTY: ${err.message}`,
      });
    }
  });

  socket.on(SOCKET_EVENTS.TERMINAL_INPUT, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.TERMINAL_INPUT], payload);
    if (!validated.ok) return ack?.(validated);

    if (!terminalInputThrottle.allow(socket.id)) {
      return ack?.({
        ok: false,
        code: 'RATE_LIMITED',
        message: 'Terminal input rate limit exceeded.',
      });
    }

    const session = ptySessions.get(socket.id);
    if (!session) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'No active container terminal session' });
    }

    const role = socket.data.roles?.[session.projectId] ?? (await resolveSocketRole(socket, session.projectId));
    if (!role || !['owner', 'editor'].includes(role)) {
      closeTerminalSessionForSocket(socket.id);
      socket.emit(SOCKET_EVENTS.TERMINAL_CLOSED, { projectId: session.projectId, code: 0, reason: 'FORBIDDEN' });
      return ack?.({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Terminal input requires Editor or Owner access.',
      });
    }

    session.stream.write(validated.data.data);
    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.TERMINAL_RESIZE, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.TERMINAL_RESIZE], payload);
    if (!validated.ok) return ack?.(validated);

    const session = ptySessions.get(socket.id);
    if (!session) return ack?.({ ok: true });
    await session.exec.resize({ h: validated.data.rows, w: validated.data.cols }).catch(() => {});
    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.TERMINAL_CLOSE, (_payload = {}, ack) => {
    const existing = closeTerminalSessionForSocket(socket.id);
    if (existing) {
      socket.emit(SOCKET_EVENTS.TERMINAL_CLOSED, { projectId: existing.projectId, code: 0 });
    }
    return ack?.({ ok: true });
  });
}
