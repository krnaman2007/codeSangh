import { findDebugSessionById } from '../repositories/debug.repo.js';
import { isDockerRunning } from '../config/docker.js';
import { createSocketThrottle } from './contracts.js';

const debugThrottle = createSocketThrottle(20, 1000);

export function clearDebugThrottle(socketId) {
  debugThrottle.clear(socketId);
}

export function leaveDebugRoomsForSocket(io, socket, filterProjectId = null) {
  if (socket?.id) {
    debugThrottle.clear(socket.id);
  }
  if (!socket?.rooms) return;
  for (const room of Array.from(socket.rooms)) {
    if (typeof room === 'string' && room.startsWith('debug:')) {
      socket.leave(room);
    }
  }
}

export function updateDebugParticipantRole(io, projectId, userId, role) {
  if (!io) return;
  io.to(`project:${projectId}`).emit('debug:role-updated', { projectId, userId, role });
}

const WHITELISTED_DAP_COMMANDS = new Set([
  'continue',
  'next',
  'stepIn',
  'stepOut',
  'pause',
  'stackTrace',
  'scopes',
  'variables',
  'evaluate',
  'restart',
  'terminate',
]);

export function registerDebugHandlers(io, socket, resolveSocketRole) {
  socket.on('debug:join', async ({ sessionId } = {}, ack) => {
    if (!sessionId) {
      return ack?.({ ok: false, code: 'VALIDATION_ERROR', message: 'sessionId is required' });
    }

    const projectId = socket.data.projectId;
    if (!projectId) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Join a project first' });
    }

    const role = await resolveSocketRole(socket, projectId);
    if (!role) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    }

    const session = await findDebugSessionById(sessionId, projectId);
    if (!session) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Debug session not found' });
    }

    await socket.join(`debug:${sessionId}`);
    return ack?.({
      ok: true,
      role,
      state: {
        id: session.id,
        status: session.status,
        currentLine: session.currentLine,
        variables: session.variables,
        callStack: session.callStack,
        breakpoints: session.breakpoints,
      },
    });
  });

  socket.on('debug:leave', ({ sessionId } = {}, ack) => {
    if (sessionId) {
      socket.leave(`debug:${sessionId}`);
    }
    return ack?.({ ok: true });
  });

  socket.on('debug:request', async ({ sessionId, command } = {}, ack) => {
    if (!sessionId || !command) {
      return ack?.({ ok: false, code: 'VALIDATION_ERROR', message: 'sessionId and command are required' });
    }

    if (!WHITELISTED_DAP_COMMANDS.has(command)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: `Unsupported debug command: ${command}` });
    }

    const projectId = socket.data.projectId;
    const role = projectId ? await resolveSocketRole(socket, projectId) : null;
    if (!role || !['owner', 'editor'].includes(role)) {
      return ack?.({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Viewers cannot control a debug session.',
      });
    }

    const session = await findDebugSessionById(sessionId, projectId);
    if (!session || !['starting', 'running', 'paused'].includes(session.status)) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'No active debug session found' });
    }

    const dockerAvailable = await isDockerRunning();
    if (!dockerAvailable) {
      return ack?.({
        ok: false,
        code: 'DOCKER_UNAVAILABLE',
        message: 'Docker daemon is unavailable. Live DAP stepping requires a running container runtime.',
      });
    }

    return ack?.({
      ok: false,
      code: 'DOCKER_UNAVAILABLE',
      message: 'Live DAP adapter process is not attached to this session.',
    });
  });
}
