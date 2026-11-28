import crypto from 'node:crypto';
import { Server as SocketIOServer } from 'socket.io';
import * as Y from 'yjs';
import env from '../config/env.js';
import { verifyAccessToken } from '../services/token.service.js';
import { getRole } from '../repositories/project.repo.js';
import { findUserById } from '../repositories/user.repo.js';
import { yjsManager } from './yjsManager.js';
import { registerVoiceHandlers, leaveAllVoiceRoomsForSocket } from './voice.handlers.js';
import { registerTerminalHandlers, closeTerminalSessionForSocket } from './terminal.handlers.js';
import { registerDebugHandlers } from './debug.handlers.js';

/**
 * In-memory presence per project:
 * Map<projectId, Map<socketId, { userId, name, email, avatarColor, role, activeFileId }>>
 */
export const projectPresence = new Map();

function listProjectParticipants(projectId) {
  const roomMap = projectPresence.get(projectId);
  if (!roomMap) return [];

  const deduped = new Map();
  for (const entry of roomMap.values()) {
    deduped.set(entry.userId, entry);
  }
  return Array.from(deduped.values());
}

function broadcastPresence(io, projectId) {
  io.to(`project:${projectId}`).emit('presence:update', {
    projectId,
    participants: listProjectParticipants(projectId),
  });
}

async function resolveSocketRole(socket, projectId) {
  const role = await getRole(projectId, socket.data.user.id);
  if (!socket.data.roles) socket.data.roles = {};
  if (role) {
    socket.data.roles[projectId] = role;
  } else {
    delete socket.data.roles[projectId];
  }
  return role;
}

export function initSocketServer(httpServer) {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: env.CLIENT_ORIGIN,
      credentials: true,
    },
    maxHttpBufferSize: 2 * 1024 * 1024,
  });

  global.io = io;

  // Authenticate every socket connection via JWT
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) {
        return next(new Error('401 AUTH_REQUIRED: Missing access token'));
      }
      const decoded = verifyAccessToken(token);
      const user = await findUserById(decoded.sub);
      if (!user) {
        return next(new Error('401 AUTH_REQUIRED: User not found'));
      }
      socket.data.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarColor: user.avatarColor,
      };
      socket.data.roles = {};
      socket.data.joinedFiles = new Set();
      next();
    } catch (err) {
      const code = err?.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'AUTH_REQUIRED';
      next(new Error(`401 ${code}: Invalid or expired token`));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    void socket.join(`user:${user.id}`);

    socket.on('project:join', async ({ projectId } = {}, ack) => {
      if (!projectId) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
      const role = await resolveSocketRole(socket, projectId);
      if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

      if (socket.data.projectId && socket.data.projectId !== projectId) {
        const prevPid = socket.data.projectId;
        socket.leave(`project:${prevPid}`);
        projectPresence.get(prevPid)?.delete(socket.id);
        broadcastPresence(io, prevPid);
      }

      socket.data.projectId = projectId;
      await socket.join(`project:${projectId}`);

      if (!projectPresence.has(projectId)) {
        projectPresence.set(projectId, new Map());
      }
      projectPresence.get(projectId).set(socket.id, {
        userId: user.id,
        name: user.name,
        email: user.email,
        avatarColor: user.avatarColor,
        role,
        activeFileId: null,
      });

      broadcastPresence(io, projectId);
      return ack?.({
        ok: true,
        role,
        participants: listProjectParticipants(projectId),
      });
    });

    socket.on('project:leave', async ({ projectId } = {}, ack) => {
      const pid = projectId || socket.data.projectId;
      if (!pid) return ack?.({ ok: true });

      socket.leave(`project:${pid}`);
      projectPresence.get(pid)?.delete(socket.id);
      if (projectPresence.get(pid)?.size === 0) {
        projectPresence.delete(pid);
      } else {
        broadcastPresence(io, pid);
      }

      for (const fid of socket.data.joinedFiles) {
        socket.leave(`file:${fid}`);
        const roomSize = io.sockets.adapter.rooms.get(`file:${fid}`)?.size || 0;
        if (roomSize === 0) {
          await yjsManager.handleRoomEmpty(fid);
        }
      }
      socket.data.joinedFiles.clear();
      leaveAllVoiceRoomsForSocket(io, socket);
      closeTerminalSessionForSocket(socket.id);
      if (socket.data.projectId === pid) {
        socket.data.projectId = null;
      }
      return ack?.({ ok: true });
    });

    socket.on('file:join', async ({ projectId, fileId } = {}, ack) => {
      const pid = projectId || socket.data.projectId;
      if (!pid || !fileId) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });

      const role = await resolveSocketRole(socket, pid);
      if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

      const entry = await yjsManager.getOrLoadDoc(fileId);
      if (!entry || entry.projectId !== pid) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }

      await socket.join(`file:${fileId}`);
      socket.data.joinedFiles.add(fileId);

      const presenceEntry = projectPresence.get(pid)?.get(socket.id);
      if (presenceEntry) {
        presenceEntry.activeFileId = fileId;
        broadcastPresence(io, pid);
      }

      const fullUpdate = Y.encodeStateAsUpdate(entry.doc);
      socket.emit('yjs:sync', { fileId, update: Array.from(fullUpdate) });

      return ack?.({ ok: true, role });
    });

    socket.on('file:leave', async ({ fileId } = {}, ack) => {
      if (!fileId) return ack?.({ ok: true });
      socket.leave(`file:${fileId}`);
      socket.data.joinedFiles.delete(fileId);

      const pid = socket.data.projectId;
      const presenceEntry = pid ? projectPresence.get(pid)?.get(socket.id) : null;
      if (presenceEntry && presenceEntry.activeFileId === fileId) {
        presenceEntry.activeFileId = null;
        broadcastPresence(io, pid);
      }

      const roomSize = io.sockets.adapter.rooms.get(`file:${fileId}`)?.size || 0;
      if (roomSize === 0) {
        await yjsManager.handleRoomEmpty(fileId);
      }
      return ack?.({ ok: true });
    });

    socket.on('yjs:update', async ({ projectId, fileId, update } = {}, ack) => {
      const pid = projectId || socket.data.projectId;
      if (!pid || !fileId || !update) {
        return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
      }

      const role = socket.data.roles?.[pid] || (await resolveSocketRole(socket, pid));
      if (!role || !['owner', 'editor'].includes(role)) {
        return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Viewers cannot edit files' });
      }

      const result = await yjsManager.applyUpdate(fileId, update, socket.id);
      if (!result.ok) {
        return ack?.(result);
      }

      socket.to(`file:${fileId}`).emit('yjs:update', {
        fileId,
        update: Array.isArray(update) ? update : Array.from(new Uint8Array(update)),
      });
      yjsManager.schedulePersist(fileId, user.id);
      return ack?.({ ok: true });
    });

    socket.on('yjs:awareness', ({ fileId, update } = {}) => {
      if (!fileId || !update) return;
      socket.to(`file:${fileId}`).emit('yjs:awareness', {
        fileId,
        update: Array.isArray(update) ? update : Array.from(new Uint8Array(update)),
      });
    });

    registerVoiceHandlers(io, socket, resolveSocketRole);
    registerTerminalHandlers(socket, resolveSocketRole);
    registerDebugHandlers(io, socket, resolveSocketRole);

    socket.on('disconnect', async () => {
      const pid = socket.data.projectId;
      if (pid && projectPresence.has(pid)) {
        projectPresence.get(pid).delete(socket.id);
        if (projectPresence.get(pid).size === 0) {
          projectPresence.delete(pid);
        } else {
          broadcastPresence(io, pid);
        }
      }

      for (const fid of socket.data.joinedFiles) {
        const roomSize = io.sockets.adapter.rooms.get(`file:${fid}`)?.size || 0;
        if (roomSize === 0) {
          await yjsManager.handleRoomEmpty(fid);
        }
      }

      leaveAllVoiceRoomsForSocket(io, socket);
      closeTerminalSessionForSocket(socket.id);
    });
  });

  return io;
}

export function emitTreeEvent(projectId, type, nodeId, actorId) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit('tree:event', {
    eventId: crypto.randomUUID(),
    type,
    projectId,
    nodeId,
    actorId,
  });
}

export function emitProjectRoleChanged(projectId, userId, role) {
  if (!global.io) return;
  global.io.to(`user:${userId}`).emit('project:role-changed', { projectId, role });
}

export async function emitProjectAccessRevoked(projectId, userId) {
  if (!global.io) return;
  global.io.to(`user:${userId}`).emit('project:access-revoked', { projectId });

  const sockets = await global.io.in(`user:${userId}`).fetchSockets();
  for (const s of sockets) {
    if (s.data.roles) delete s.data.roles[projectId];
    if (s.data.projectId === projectId) {
      s.leave(`project:${projectId}`);
      projectPresence.get(projectId)?.delete(s.id);
    }
    leaveAllVoiceRoomsForSocket(global.io, s);
    closeTerminalSessionForSocket(s.id);
  }
  broadcastPresence(global.io, projectId);
}

export function emitEnvironmentStatus(projectId, payload) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit('environment:status', {
    projectId,
    ...payload,
  });
}

export function emitGitChanged(projectId, payload = {}) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit('git:changed', {
    projectId,
    ...payload,
  });
}

export function emitExecutionEvent(projectId, eventName, payload) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit(eventName, {
    projectId,
    ...payload,
  });
}

export function emitDebugEvent(projectId, eventName, payload) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit(eventName, {
    projectId,
    ...payload,
  });
}
