import env from '../config/env.js';
import {
  voiceRooms,
  getVoiceSession,
  addVoiceParticipant,
  removeVoiceParticipant,
  setVoiceParticipantMute,
} from '../services/voice.service.js';

const MAX_SDP_BYTES = 16 * 1024;
const MAX_CANDIDATE_BYTES = 2 * 1024;

function getRoomSocketPeers(projectId, excludeSocketId) {
  const room = voiceRooms.get(projectId);
  if (!room) return [];
  const peers = [];
  for (const [socketId, participant] of room.entries()) {
    if (socketId !== excludeSocketId) {
      peers.push({
        socketId,
        userId: participant.userId,
        name: participant.name,
        avatarColor: participant.avatarColor,
        muted: Boolean(participant.muted),
      });
    }
  }
  return peers;
}

function areBothInVoiceRoom(projectId, socketA, socketB) {
  const room = voiceRooms.get(projectId);
  return Boolean(room && room.has(socketA) && room.has(socketB));
}

export function leaveAllVoiceRoomsForSocket(io, socket) {
  for (const [projectId, room] of voiceRooms.entries()) {
    if (!room.has(socket.id)) continue;
    const session = removeVoiceParticipant(projectId, socket.id);
    socket.leave(`voice:${projectId}`);
    io.to(`voice:${projectId}`).emit('voice:user-left', {
      socketId: socket.id,
      userId: socket.data.user.id,
    });
    io.to(`voice:${projectId}`).emit('voice:participants', {
      projectId,
      participants: session.participants,
    });
  }
}

export function registerVoiceHandlers(io, socket, resolveSocketRole) {
  socket.on('voice:join', async ({ projectId, muted = false, listenOnly = false } = {}, ack) => {
    if (!projectId) return ack?.({ ok: false, code: 'VALIDATION_ERROR', message: 'projectId is required' });

    const role = await resolveSocketRole(socket, projectId);
    if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

    const room = voiceRooms.get(projectId);
    const maxParticipants = env.VOICE_MAX_PARTICIPANTS || 8;
    if (room && !room.has(socket.id) && room.size >= maxParticipants) {
      return ack?.({
        ok: false,
        code: 'VOICE_ROOM_FULL',
        message: `Voice session is full (maximum ${maxParticipants} participants).`,
      });
    }

    const user = socket.data.user;
    const effectiveMuted = Boolean(muted || listenOnly);
    const session = addVoiceParticipant(projectId, socket.id, {
      userId: user.id,
      name: user.name,
      avatarColor: user.avatarColor || '#6366F1',
      muted: effectiveMuted,
    });

    await socket.join(`voice:${projectId}`);
    const peers = getRoomSocketPeers(projectId, socket.id);

    socket.to(`voice:${projectId}`).emit('voice:user-joined', {
      socketId: socket.id,
      userId: user.id,
      name: user.name,
      avatarColor: user.avatarColor || '#6366F1',
      muted: effectiveMuted,
    });

    io.to(`voice:${projectId}`).emit('voice:participants', {
      projectId,
      participants: session.participants,
    });

    return ack?.({
      ok: true,
      selfSocketId: socket.id,
      peers,
      participants: session.participants,
    });
  });

  socket.on('voice:leave', ({ projectId } = {}, ack) => {
    if (!projectId) return ack?.({ ok: true });
    const room = voiceRooms.get(projectId);
    if (!room || !room.has(socket.id)) {
      return ack?.({ ok: true });
    }

    const session = removeVoiceParticipant(projectId, socket.id);
    socket.leave(`voice:${projectId}`);

    socket.to(`voice:${projectId}`).emit('voice:user-left', {
      socketId: socket.id,
      userId: socket.data.user.id,
    });
    io.to(`voice:${projectId}`).emit('voice:participants', {
      projectId,
      participants: session.participants,
    });

    return ack?.({ ok: true });
  });

  socket.on('voice:mute', ({ projectId, muted } = {}, ack) => {
    if (!projectId) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
    const room = voiceRooms.get(projectId);
    if (!room || !room.has(socket.id)) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Not in voice session' });
    }

    const session = setVoiceParticipantMute(projectId, socket.id, Boolean(muted));
    socket.to(`voice:${projectId}`).emit('voice:muted', {
      socketId: socket.id,
      userId: socket.data.user.id,
      muted: Boolean(muted),
    });
    io.to(`voice:${projectId}`).emit('voice:participants', {
      projectId,
      participants: session.participants,
    });

    return ack?.({ ok: true });
  });

  socket.on('voice:speaking', ({ projectId, speaking } = {}) => {
    if (!projectId) return;
    const room = voiceRooms.get(projectId);
    if (!room || !room.has(socket.id)) return;
    socket.to(`voice:${projectId}`).emit('voice:speaking', {
      socketId: socket.id,
      userId: socket.data.user.id,
      speaking: Boolean(speaking),
    });
  });

  socket.on('voice:offer', ({ projectId, to, sdp } = {}, ack) => {
    if (!projectId || !to || !sdp) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
    if (!areBothInVoiceRoom(projectId, socket.id, to)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Peers must belong to the same voice room' });
    }
    if (Buffer.byteLength(JSON.stringify(sdp), 'utf8') > MAX_SDP_BYTES) {
      return ack?.({ ok: false, code: 'FILE_TOO_LARGE', message: 'SDP payload exceeds limit' });
    }
    io.to(to).emit('voice:offer', { projectId, from: socket.id, sdp });
    return ack?.({ ok: true });
  });

  socket.on('voice:answer', ({ projectId, to, sdp } = {}, ack) => {
    if (!projectId || !to || !sdp) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
    if (!areBothInVoiceRoom(projectId, socket.id, to)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Peers must belong to the same voice room' });
    }
    if (Buffer.byteLength(JSON.stringify(sdp), 'utf8') > MAX_SDP_BYTES) {
      return ack?.({ ok: false, code: 'FILE_TOO_LARGE', message: 'SDP payload exceeds limit' });
    }
    io.to(to).emit('voice:answer', { projectId, from: socket.id, sdp });
    return ack?.({ ok: true });
  });

  socket.on('voice:ice-candidate', ({ projectId, to, candidate } = {}, ack) => {
    if (!projectId || !to || !candidate) return ack?.({ ok: false, code: 'VALIDATION_ERROR' });
    if (!areBothInVoiceRoom(projectId, socket.id, to)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Peers must belong to the same voice room' });
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > MAX_CANDIDATE_BYTES) {
      return ack?.({ ok: false, code: 'FILE_TOO_LARGE', message: 'ICE candidate exceeds limit' });
    }
    io.to(to).emit('voice:ice-candidate', { projectId, from: socket.id, candidate });
    return ack?.({ ok: true });
  });
}

export { getVoiceSession };
