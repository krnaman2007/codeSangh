import crypto from 'node:crypto';
import { Server as SocketIOServer } from 'socket.io';
import env, { isOriginAllowed } from '../config/env.js';
import { verifyAccessToken } from '../services/token.service.js';
import { getRole } from '../repositories/project.repo.js';
import { findUserById } from '../repositories/user.repo.js';
import {
  yjsManager,
  createAwarenessRemovalUpdate,
  validateAndSanitizeAwarenessUpdate,
} from './yjsManager.js';
import {
  registerVoiceHandlers,
  leaveAllVoiceRoomsForSocket,
  clearVoiceThrottle,
} from './voice.handlers.js';
import {
  registerTerminalHandlers,
  closeTerminalSessionForSocket,
  clearTerminalThrottle,
} from './terminal.handlers.js';
import {
  registerDebugHandlers,
  leaveDebugRoomsForSocket,
  updateDebugParticipantRole,
  clearDebugThrottle,
} from './debug.handlers.js';
import { notifyDebugCodeChanged } from '../services/debug.service.js';
import {
  SOCKET_EVENTS,
  SOCKET_SCHEMAS,
  createSocketThrottle,
  isUuid,
  validateSocketPayload,
} from './contracts.js';

/**
 * In-memory presence per project:
 * Map<projectId, Map<socketId, { userId, name, email, avatarColor, role, activeFileId }>>
 */
export const projectPresence = new Map();

const yjsUpdateThrottle = createSocketThrottle(120, 1000);

function listProjectParticipants(projectId) {
  const roomMap = projectPresence.get(projectId);
  if (!roomMap) return [];

  const deduped = new Map();
  for (const entry of roomMap.values()) {
    const existing = deduped.get(entry.userId);
    if (!existing) {
      deduped.set(entry.userId, entry);
    } else if (!existing.activeFileId && entry.activeFileId) {
      deduped.set(entry.userId, entry);
    }
  }
  return Array.from(deduped.values());
}

function broadcastPresence(io, projectId) {
  const participants = listProjectParticipants(projectId);
  io.to(`project:${projectId}`).emit(SOCKET_EVENTS.PRESENCE_UPDATE, {
    projectId,
    participants,
    users: participants,
  });
}

async function resolveSocketRole(socket, projectId) {
  if (!isUuid(projectId)) return null;
  const role = await getRole(projectId, socket.data.user.id);
  if (!socket.data.roles) socket.data.roles = {};
  if (role) {
    socket.data.roles[projectId] = role;
  } else {
    delete socket.data.roles[projectId];
  }
  return role;
}

function broadcastAwarenessRemoval(io, socket, fileId) {
  const ownersMap = io?._fileAwarenessOwners;
  const fileOwners = ownersMap?.get(fileId);
  const ownedIds = new Set();

  const map = socket.data?.awarenessClients;
  const clientSet = map?.get(fileId);
  if (clientSet) {
    for (const id of clientSet) ownedIds.add(id);
    clientSet.clear();
    map.delete(fileId);
  }
  if (fileOwners) {
    for (const [cid, owner] of fileOwners.entries()) {
      if (owner.socketId === socket.id) {
        ownedIds.add(cid);
        fileOwners.delete(cid);
      }
    }
    if (fileOwners.size === 0) {
      ownersMap.delete(fileId);
    }
  }

  if (ownedIds.size === 0) return;

  const removal = createAwarenessRemovalUpdate(Array.from(ownedIds));
  io.to(`file:${fileId}`).emit(SOCKET_EVENTS.AWARENESS_UPDATE, {
    fileId,
    update: Array.from(removal),
  });
}

export function initSocketServer(httpServer) {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
    },
    maxHttpBufferSize: 2 * 1024 * 1024,
  });

  io._fileAwarenessOwners = new Map();
  global.io = io;
  const isFileRoomOccupied = (fid) => (io.sockets.adapter.rooms.get(`file:${fid}`)?.size || 0) > 0;

  // Authenticate every socket connection via JWT
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) {
        const err = new Error('401 AUTH_REQUIRED: Missing access token');
        err.data = { code: 'AUTH_REQUIRED', status: 401 };
        return next(err);
      }

      const decoded = verifyAccessToken(token);
      if (!isUuid(decoded?.sub)) {
        const err = new Error('401 AUTH_REQUIRED: Invalid token subject');
        err.data = { code: 'AUTH_REQUIRED', status: 401 };
        return next(err);
      }

      const user = await findUserById(decoded.sub);
      if (!user) {
        const err = new Error('401 AUTH_REQUIRED: User not found');
        err.data = { code: 'AUTH_REQUIRED', status: 401 };
        return next(err);
      }

      socket.data.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarColor: user.avatarColor,
      };
      socket.data.roles = {};
      socket.data.joinedFiles = new Set();
      socket.data.joinedDebugSessions = new Set();
      socket.data.awarenessClients = new Map();
      socket.data.socketEpoch = 0;
      socket.data.projectLifecycleSeq = 0;
      socket.data.fileLifecycleSeq = 0;
      socket.data.fileDesiredAction = new Map();
      next();
    } catch (err) {
      const code = err?.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'AUTH_REQUIRED';
      const socketErr = new Error(`401 ${code}: Invalid or expired token`);
      socketErr.data = { code, status: 401 };
      next(socketErr);
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    void socket.join(`user:${user.id}`);

    socket.on(SOCKET_EVENTS.PROJECT_JOIN, async (payload = {}, ack) => {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.PROJECT_JOIN], payload);
      if (!validated.ok) return ack?.(validated);
      if (!socket.connected) {
        return ack?.({ ok: false, code: 'DISCONNECTED', message: 'Socket disconnected' });
      }

      const { projectId } = validated.data;
      const projSeq = ++socket.data.projectLifecycleSeq;
      const role = await resolveSocketRole(socket, projectId);
      if (!socket.connected || socket.data.projectLifecycleSeq !== projSeq) {
        return ack?.({ ok: false, code: 'JOIN_CANCELLED', message: 'Project join superseded or disconnected' });
      }
      if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

      if (socket.data.projectId && socket.data.projectId !== projectId) {
        const prevPid = socket.data.projectId;
        socket.data.socketEpoch += 1;
        socket.data.fileDesiredAction.clear();
        socket.leave(`project:${prevPid}`);
        projectPresence.get(prevPid)?.delete(socket.id);
        if (projectPresence.get(prevPid)?.size === 0) {
          projectPresence.delete(prevPid);
        } else {
          broadcastPresence(io, prevPid);
        }
        for (const fid of Array.from(socket.data.joinedFiles)) {
          socket.leave(`file:${fid}`);
          socket.data.joinedFiles.delete(fid);
          broadcastAwarenessRemoval(io, socket, fid);
          if (!isFileRoomOccupied(fid)) {
            await yjsManager.handleRoomEmpty(fid, isFileRoomOccupied);
          }
        }
        leaveDebugRoomsForSocket(io, socket, prevPid);
        leaveAllVoiceRoomsForSocket(io, socket, prevPid);
        closeTerminalSessionForSocket(socket.id, prevPid);
      }

      if (!socket.connected || socket.data.projectLifecycleSeq !== projSeq) {
        return ack?.({ ok: false, code: 'JOIN_CANCELLED', message: 'Project join superseded or disconnected' });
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
      const participants = listProjectParticipants(projectId);
      return ack?.({
        ok: true,
        role,
        participants,
        presence: participants,
      });
    });

    socket.on(SOCKET_EVENTS.PROJECT_LEAVE, async (payload = {}, ack) => {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.PROJECT_LEAVE], payload);
      if (!validated.ok) return ack?.(validated);

      socket.data.socketEpoch += 1;
      socket.data.projectLifecycleSeq += 1;
      socket.data.fileDesiredAction.clear();

      const pid = validated.data.projectId || socket.data.projectId;
      if (!pid) return ack?.({ ok: true });

      socket.leave(`project:${pid}`);
      projectPresence.get(pid)?.delete(socket.id);
      if (projectPresence.get(pid)?.size === 0) {
        projectPresence.delete(pid);
      } else {
        broadcastPresence(io, pid);
      }

      for (const fid of Array.from(socket.data.joinedFiles)) {
        socket.leave(`file:${fid}`);
        socket.data.joinedFiles.delete(fid);
        broadcastAwarenessRemoval(io, socket, fid);
        if (!isFileRoomOccupied(fid)) {
          await yjsManager.handleRoomEmpty(fid, isFileRoomOccupied);
        }
      }

      leaveDebugRoomsForSocket(io, socket, pid);
      leaveAllVoiceRoomsForSocket(io, socket, pid);
      closeTerminalSessionForSocket(socket.id, pid);
      if (socket.data.projectId === pid) {
        socket.data.projectId = null;
      }
      return ack?.({ ok: true });
    });

    socket.on(SOCKET_EVENTS.FILE_JOIN, async (payload = {}, ack) => {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.FILE_JOIN], payload);
      if (!validated.ok) return ack?.(validated);

      if (!socket.connected) {
        return ack?.({ ok: false, code: 'DISCONNECTED', message: 'Socket disconnected' });
      }

      const pid = validated.data.projectId || socket.data.projectId;
      const { fileId } = validated.data;
      if (!pid) return ack?.({ ok: false, code: 'VALIDATION_ERROR', message: 'projectId is required' });

      const joinEpoch = socket.data.socketEpoch;
      const joinSeq = ++socket.data.fileLifecycleSeq;
      socket.data.fileDesiredAction.set(fileId, { seq: joinSeq, action: 'join', projectId: pid });

      const isJoinCurrent = () => {
        const desired = socket.data.fileDesiredAction.get(fileId);
        return Boolean(
          socket.connected &&
            socket.data.socketEpoch === joinEpoch &&
            (!socket.data.projectId || socket.data.projectId === pid) &&
            desired &&
            desired.seq === joinSeq &&
            desired.action === 'join'
        );
      };

      const role = await resolveSocketRole(socket, pid);
      if (!isJoinCurrent()) {
        return ack?.({ ok: false, code: 'JOIN_CANCELLED', message: 'File join cancelled or superseded' });
      }
      if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

      if (!isUuid(fileId)) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }

      const entry = await yjsManager.getOrLoadDoc(fileId);
      if (!isJoinCurrent()) {
        return ack?.({ ok: false, code: 'JOIN_CANCELLED', message: 'File join cancelled or superseded' });
      }
      if (!entry || entry.projectId !== pid) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }

      await socket.join(`file:${fileId}`);
      if (!isJoinCurrent()) {
        socket.leave(`file:${fileId}`);
        return ack?.({ ok: false, code: 'JOIN_CANCELLED', message: 'File join cancelled or superseded' });
      }

      socket.data.joinedFiles.add(fileId);
      socket.to(`file:${fileId}`).emit(SOCKET_EVENTS.FILE_AWARENESS_REQUEST, { fileId });

      const presenceEntry = projectPresence.get(pid)?.get(socket.id);
      if (presenceEntry) {
        presenceEntry.activeFileId = fileId;
        broadcastPresence(io, pid);
      }

      const fullUpdate = yjsManager.encodeState(fileId);
      const serverSV = yjsManager.encodeStateVector(fileId);
      const serverSVArr = serverSV ? Array.from(serverSV) : [];
      socket.emit(SOCKET_EVENTS.YJS_SYNC, { fileId, update: Array.from(fullUpdate) });
      socket.emit(SOCKET_EVENTS.YJS_SYNC_STEP1, { fileId, stateVector: serverSVArr });

      return ack?.({ ok: true, role, stateVector: serverSVArr });
    });

    socket.on(SOCKET_EVENTS.FILE_LEAVE, async (payload = {}, ack) => {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.FILE_LEAVE], payload);
      if (!validated.ok) return ack?.(validated);

      const { fileId } = validated.data;
      const leaveSeq = ++socket.data.fileLifecycleSeq;
      socket.data.fileDesiredAction.set(fileId, { seq: leaveSeq, action: 'leave' });

      socket.leave(`file:${fileId}`);
      socket.data.joinedFiles.delete(fileId);
      broadcastAwarenessRemoval(io, socket, fileId);

      const pid = socket.data.projectId;
      const presenceEntry = pid ? projectPresence.get(pid)?.get(socket.id) : null;
      if (presenceEntry && presenceEntry.activeFileId === fileId) {
        presenceEntry.activeFileId = null;
        broadcastPresence(io, pid);
      }

      if (!isFileRoomOccupied(fileId)) {
        await yjsManager.handleRoomEmpty(fileId, isFileRoomOccupied);
      }
      return ack?.({ ok: true });
    });

    socket.on(SOCKET_EVENTS.YJS_SYNC_STEP1, async (payload = {}, ack) => {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.YJS_SYNC_STEP1], payload);
      if (!validated.ok) return ack?.(validated);

      const pid = validated.data.projectId || socket.data.projectId;
      const { fileId, stateVector } = validated.data;
      if (!pid) return ack?.({ ok: false, code: 'VALIDATION_ERROR', message: 'projectId is required' });

      const role = socket.data.roles?.[pid] ?? (await resolveSocketRole(socket, pid));
      if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

      if (!isUuid(fileId)) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      const entry = await yjsManager.getOrLoadDoc(fileId);
      if (!entry || entry.projectId !== pid) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }

      const diff = yjsManager.encodeSyncStep2(fileId, stateVector);
      const diffArr = Array.from(diff);
      const serverSV = yjsManager.encodeStateVector(fileId);
      const serverSVArr = serverSV ? Array.from(serverSV) : [];
      socket.emit(SOCKET_EVENTS.YJS_SYNC_STEP2, { fileId, update: diffArr });
      socket.emit(SOCKET_EVENTS.YJS_SYNC_STEP1, { fileId, stateVector: serverSVArr });
      return ack?.({ ok: true, fileId, update: diffArr, serverStateVector: serverSVArr });
    });

    async function handleIncomingYjsMutation(payload = {}, ack) {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.YJS_UPDATE], payload);
      if (!validated.ok) return ack?.(validated);

      if (!yjsUpdateThrottle.allow(socket.id)) {
        return ack?.({ ok: false, code: 'RATE_LIMITED', message: 'Yjs update rate limit exceeded' });
      }

      const pid = validated.data.projectId || socket.data.projectId;
      const { fileId, update } = validated.data;
      if (!pid) {
        return ack?.({ ok: false, code: 'VALIDATION_ERROR', message: 'projectId is required' });
      }

      const role = socket.data.roles?.[pid] ?? (await resolveSocketRole(socket, pid));
      if (!role) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
      }
      if (!['owner', 'editor'].includes(role)) {
        return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Viewers cannot edit files' });
      }

      if (!isUuid(fileId)) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }

      const existingEntry = await yjsManager.getOrLoadDoc(fileId);
      if (!existingEntry || existingEntry.projectId !== pid) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }

      const result = await yjsManager.applyUpdate(fileId, update, socket.id);
      if (!result.ok) {
        return ack?.(result);
      }

      if (result.changed) {
        const nextLen = result.entry?.doc?.getText('monaco')?.length ?? -1;
        console.info(`[yjs:update] file=${fileId} by=${user.name} (${user.id}) newLen=${nextLen}`);
        socket.to(`file:${fileId}`).emit(SOCKET_EVENTS.YJS_UPDATE, {
          fileId,
          update: Array.isArray(update) ? update : Array.from(new Uint8Array(update)),
          userId: user.id,
          userName: user.name,
        });
        yjsManager.schedulePersist(fileId, user.id);
        notifyDebugCodeChanged(pid, fileId);
      }
      return ack?.({ ok: true, changed: Boolean(result.changed) });
    }

    socket.on(SOCKET_EVENTS.YJS_UPDATE, handleIncomingYjsMutation);
    socket.on(SOCKET_EVENTS.YJS_SYNC_STEP2, handleIncomingYjsMutation);

    async function handleAwarenessUpdate(payload = {}, ack) {
      const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.AWARENESS_UPDATE], payload);
      if (!validated.ok) return ack?.(validated);

      const { fileId, update } = validated.data;
      const pid = validated.data.projectId || socket.data.projectId;
      if (!pid) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Join a project first' });

      const role = socket.data.roles?.[pid] ?? (await resolveSocketRole(socket, pid));
      if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
      if (!socket.data.joinedFiles.has(fileId)) {
        return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Join this file before sharing cursor awareness' });
      }
      const entry = await yjsManager.getOrLoadDoc(fileId);
      if (!entry || entry.projectId !== pid) {
        return ack?.({ ok: false, code: 'NOT_FOUND', message: 'File not found' });
      }
      if (!socket.data.joinedFiles.has(fileId)) {
        return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Join this file before sharing cursor awareness' });
      }

      const awarenessResult = validateAndSanitizeAwarenessUpdate(update, {
        fileId,
        socketId: socket.id,
        user,
        ownersMap: io._fileAwarenessOwners,
      });
      if (!awarenessResult.ok) {
        return ack?.({
          ok: false,
          code: awarenessResult.code,
          message: awarenessResult.message,
        });
      }

      if (awarenessResult.clientIds.length > 0 || awarenessResult.removedClientIds.length > 0) {
        if (!socket.data.awarenessClients.has(fileId)) {
          socket.data.awarenessClients.set(fileId, new Set());
        }
        const tracked = socket.data.awarenessClients.get(fileId);
        for (const id of awarenessResult.clientIds) tracked.add(id);
        for (const id of awarenessResult.removedClientIds) tracked.delete(id);
        if (tracked.size === 0) socket.data.awarenessClients.delete(fileId);
      }

      socket.to(`file:${fileId}`).emit(SOCKET_EVENTS.AWARENESS_UPDATE, {
        fileId,
        update: Array.from(awarenessResult.sanitizedUpdate),
      });
      return ack?.({ ok: true });
    }

    socket.on(SOCKET_EVENTS.AWARENESS_UPDATE, handleAwarenessUpdate);
    socket.on(SOCKET_EVENTS.YJS_AWARENESS, handleAwarenessUpdate);

    registerVoiceHandlers(io, socket, resolveSocketRole);
    registerTerminalHandlers(socket, resolveSocketRole);
    registerDebugHandlers(io, socket, resolveSocketRole);

    socket.on('disconnect', async () => {
      socket.data.socketEpoch += 1;
      socket.data.projectLifecycleSeq += 1;
      socket.data.fileDesiredAction.clear();

      const pid = socket.data.projectId;
      if (pid && projectPresence.has(pid)) {
        projectPresence.get(pid).delete(socket.id);
        if (projectPresence.get(pid).size === 0) {
          projectPresence.delete(pid);
        } else {
          broadcastPresence(io, pid);
        }
      }

      for (const fid of Array.from(socket.data.joinedFiles)) {
        broadcastAwarenessRemoval(io, socket, fid);
        if (!isFileRoomOccupied(fid)) {
          await yjsManager.handleRoomEmpty(fid, isFileRoomOccupied);
        }
      }
      socket.data.joinedFiles.clear();

      leaveDebugRoomsForSocket(io, socket);
      leaveAllVoiceRoomsForSocket(io, socket);
      closeTerminalSessionForSocket(socket.id);
      yjsUpdateThrottle.clear(socket.id);
      clearTerminalThrottle(socket.id);
      clearDebugThrottle(socket.id);
      clearVoiceThrottle(socket.id);
    });
  });

  return io;
}

const TREE_EVENT_MAP = {
  'node:created': SOCKET_EVENTS.TREE_CREATED,
  'node:renamed': SOCKET_EVENTS.TREE_RENAMED,
  'node:moved': SOCKET_EVENTS.TREE_MOVED,
  'node:deleted': SOCKET_EVENTS.TREE_DELETED,
  'file:language': SOCKET_EVENTS.FILE_LANGUAGE,
};

export function emitTreeEvent(projectId, type, payloadOrNodeId, actorId) {
  if (!global.io) return;
  const eventId = crypto.randomUUID();
  const isObj = typeof payloadOrNodeId === 'object' && payloadOrNodeId !== null;
  const node = isObj ? payloadOrNodeId.node || null : null;
  const nodeId = isObj ? payloadOrNodeId.nodeId || node?.id : payloadOrNodeId;
  const deletedIds = isObj ? payloadOrNodeId.deletedIds : undefined;

  const eventPayload = {
    eventId,
    type,
    projectId,
    nodeId,
    node,
    deletedIds,
    actorId,
  };

  global.io.to(`project:${projectId}`).emit(SOCKET_EVENTS.TREE_EVENT, eventPayload);

  const specificEvent = TREE_EVENT_MAP[type];
  if (specificEvent) {
    global.io.to(`project:${projectId}`).emit(specificEvent, eventPayload);
  }
}

export function emitProjectCreated(userId, project) {
  if (!global.io) return;
  global.io.to(`user:${userId}`).emit(SOCKET_EVENTS.PROJECT_CREATED, { project });
}

export function emitProjectRenamed(projectId, name, recipientUserIds = []) {
  if (!global.io) return;
  const payload = { projectId, name };
  global.io.to(`project:${projectId}`).emit(SOCKET_EVENTS.PROJECT_RENAMED, payload);
  for (const uid of new Set(recipientUserIds)) {
    global.io.to(`user:${uid}`).emit(SOCKET_EVENTS.PROJECT_RENAMED, payload);
  }
}

export function emitProjectDeleted(projectId, name, recipientUserIds = []) {
  if (!global.io) return;
  const payload = { projectId, name };
  for (const uid of new Set(recipientUserIds)) {
    global.io.to(`user:${uid}`).emit(SOCKET_EVENTS.PROJECT_DELETED, payload);
  }
}

export function emitCollabChanged(projectId, payload) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit(SOCKET_EVENTS.COLLAB_CHANGED, {
    projectId,
    ...payload,
  });
}

export async function emitProjectRoleChanged(projectId, userId, role, projectName = undefined) {
  if (!global.io) return;

  const sockets = await global.io.in(`user:${userId}`).fetchSockets();
  for (const s of sockets) {
    if (!s.data.roles) s.data.roles = {};
    s.data.roles[projectId] = role;

    const pres = projectPresence.get(projectId)?.get(s.id);
    if (pres) {
      pres.role = role;
    }

    if (role === 'viewer') {
      const closed = closeTerminalSessionForSocket(s.id, projectId);
      if (closed) {
        s.emit(SOCKET_EVENTS.TERMINAL_CLOSED, {
          projectId,
          code: 0,
          reason: 'ROLE_DOWNGRADED',
        });
      }
    }
  }

  updateDebugParticipantRole(global.io, projectId, userId, role);
  if (projectPresence.has(projectId)) {
    broadcastPresence(global.io, projectId);
  }

  global.io.to(`user:${userId}`).emit(SOCKET_EVENTS.ACCESS_CHANGED, {
    projectId,
    role,
    projectName,
  });
  global.io.to(`user:${userId}`).emit(SOCKET_EVENTS.PROJECT_ROLE_CHANGED, { projectId, role });
}

export async function emitProjectAccessRevoked(projectId, userId, projectName = undefined) {
  if (!global.io) return;

  global.io.to(`user:${userId}`).emit(SOCKET_EVENTS.ACCESS_CHANGED, {
    projectId,
    role: null,
    projectName,
  });
  global.io.to(`user:${userId}`).emit(SOCKET_EVENTS.PROJECT_ACCESS_REVOKED, { projectId });

  const sockets = await global.io.in(`user:${userId}`).fetchSockets();
  for (const s of sockets) {
    if (s.data.roles) delete s.data.roles[projectId];
    if (s.data.projectId === projectId) {
      s.data.socketEpoch = (s.data.socketEpoch || 0) + 1;
      s.data.projectLifecycleSeq = (s.data.projectLifecycleSeq || 0) + 1;
      s.data.fileDesiredAction?.clear();
    }

    // Leave project room & remove presence
    if (s.data.projectId === projectId) {
      s.leave(`project:${projectId}`);
      projectPresence.get(projectId)?.delete(s.id);
      s.data.projectId = null;
    }

    // Leave all file rooms belonging to this project & remove awareness cursors
    for (const fid of Array.from(s.data.joinedFiles || [])) {
      const entry = yjsManager.docs.get(fid);
      if (!entry || entry.projectId === projectId) {
        s.leave(`file:${fid}`);
        s.data.joinedFiles.delete(fid);
        broadcastAwarenessRemoval(global.io, s, fid);
        const isOccupied = (id) => (global.io.sockets.adapter.rooms.get(`file:${id}`)?.size || 0) > 0;
        if (!isOccupied(fid)) {
          await yjsManager.handleRoomEmpty(fid, isOccupied);
        }
      }
    }

    // Evict from debug, voice, and terminal sessions for this project
    leaveDebugRoomsForSocket(global.io, s, projectId);
    leaveAllVoiceRoomsForSocket(global.io, s, projectId);

    const closedTerm = closeTerminalSessionForSocket(s.id, projectId);
    if (closedTerm) {
      s.emit(SOCKET_EVENTS.TERMINAL_CLOSED, {
        projectId,
        code: 0,
        reason: 'ACCESS_REVOKED',
      });
    }
  }

  if (projectPresence.get(projectId)?.size === 0) {
    projectPresence.delete(projectId);
  } else if (projectPresence.has(projectId)) {
    broadcastPresence(global.io, projectId);
  }
}

export function emitEnvironmentStatus(projectId, payload) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit(SOCKET_EVENTS.ENVIRONMENT_STATUS, {
    projectId,
    ...payload,
  });
}

export function emitGitChanged(projectId, payload = {}) {
  if (!global.io) return;
  global.io.to(`project:${projectId}`).emit(SOCKET_EVENTS.GIT_CHANGED, {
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
