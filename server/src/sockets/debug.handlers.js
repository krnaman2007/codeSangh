import { findDebugSessionById } from '../repositories/debug.repo.js';
import { isDockerRunning } from '../config/docker.js';
import {
  SOCKET_EVENTS,
  SOCKET_SCHEMAS,
  createSocketThrottle,
  isUuid,
  validateSocketPayload,
} from './contracts.js';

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

/** @type {Map<string, Map<string, { socketId: string, userId: string, name: string, role: string, projectId: string }>>} */
export const debugRooms = new Map();
const debugRequestThrottle = createSocketThrottle(30, 1000);

function serializeParticipants(sessionId) {
  const room = debugRooms.get(sessionId);
  if (!room) return [];
  return Array.from(room.values()).map((u) => ({
    userId: u.userId,
    name: u.name,
    role: u.role,
  }));
}

export function leaveDebugRoomsForSocket(io, socket, filterProjectId = null) {
  const joined = socket.data?.joinedDebugSessions;
  for (const [sessionId, room] of debugRooms.entries()) {
    const participant = room.get(socket.id);
    if (!participant) continue;
    if (filterProjectId && participant.projectId !== filterProjectId) continue;

    room.delete(socket.id);
    socket.leave(`debug:${sessionId}`);
    joined?.delete(sessionId);

    if (room.size === 0) {
      debugRooms.delete(sessionId);
    } else {
      io.to(`debug:${sessionId}`).emit(SOCKET_EVENTS.DEBUG_PARTICIPANTS, {
        sessionId,
        users: serializeParticipants(sessionId),
      });
    }
  }
}

export function updateDebugParticipantRole(io, projectId, userId, nextRole) {
  for (const [sessionId, room] of debugRooms.entries()) {
    let changed = false;
    for (const participant of room.values()) {
      if (participant.projectId === projectId && participant.userId === userId) {
        participant.role = nextRole;
        changed = true;
      }
    }
    if (changed) {
      io.to(`debug:${sessionId}`).emit(SOCKET_EVENTS.DEBUG_PARTICIPANTS, {
        sessionId,
        users: serializeParticipants(sessionId),
      });
    }
  }
}

export function clearDebugThrottle(socketId) {
  debugRequestThrottle.clear(socketId);
}

export function registerDebugHandlers(io, socket, resolveSocketRole) {
  if (!socket.data.joinedDebugSessions) {
    socket.data.joinedDebugSessions = new Set();
  }

  socket.on(SOCKET_EVENTS.DEBUG_JOIN, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.DEBUG_JOIN], payload);
    if (!validated.ok) return ack?.(validated);

    const { sessionId } = validated.data;
    const projectId = socket.data.projectId;
    if (!projectId) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Join a project first' });
    }

    const role = await resolveSocketRole(socket, projectId);
    if (!role) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    }

    if (!isUuid(sessionId)) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Debug session not found' });
    }

    const session = await findDebugSessionById(sessionId, projectId);
    if (!session) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Debug session not found' });
    }

    await socket.join(`debug:${sessionId}`);
    socket.data.joinedDebugSessions.add(sessionId);

    if (!debugRooms.has(sessionId)) {
      debugRooms.set(sessionId, new Map());
    }
    debugRooms.get(sessionId).set(socket.id, {
      socketId: socket.id,
      userId: socket.data.user.id,
      name: socket.data.user.name,
      role,
      projectId,
    });

    io.to(`debug:${sessionId}`).emit(SOCKET_EVENTS.DEBUG_PARTICIPANTS, {
      sessionId,
      users: serializeParticipants(sessionId),
    });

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

  socket.on(SOCKET_EVENTS.DEBUG_LEAVE, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.DEBUG_LEAVE], payload);
    if (!validated.ok) return ack?.(validated);

    const { sessionId } = validated.data;
    if (sessionId) {
      socket.leave(`debug:${sessionId}`);
      socket.data.joinedDebugSessions?.delete(sessionId);
      const room = debugRooms.get(sessionId);
      if (room?.delete(socket.id)) {
        if (room.size === 0) {
          debugRooms.delete(sessionId);
        } else {
          io.to(`debug:${sessionId}`).emit(SOCKET_EVENTS.DEBUG_PARTICIPANTS, {
            sessionId,
            users: serializeParticipants(sessionId),
          });
        }
      }
    }
    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.DEBUG_REQUEST, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.DEBUG_REQUEST], payload);
    if (!validated.ok) return ack?.(validated);

    if (!debugRequestThrottle.allow(socket.id)) {
      return ack?.({
        ok: false,
        code: 'RATE_LIMITED',
        message: 'Debug request rate limit exceeded.',
      });
    }

    const { sessionId, command } = validated.data;
    if (!WHITELISTED_DAP_COMMANDS.has(command)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: `Unsupported debug command: ${command}` });
    }

    const projectId = socket.data.projectId;
    const role = projectId ? await resolveSocketRole(socket, projectId) : null;
    if (!role) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    }
    if (!['owner', 'editor'].includes(role)) {
      return ack?.({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Viewers cannot control a debug session.',
      });
    }

    if (!isUuid(sessionId)) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'No active debug session found' });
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
