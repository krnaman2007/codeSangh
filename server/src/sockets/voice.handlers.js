import env from '../config/env.js';
import {
  voiceRooms,
  getVoiceSession,
  addVoiceParticipant,
  removeVoiceParticipant,
  setVoiceParticipantMute,
} from '../services/voice.service.js';
import {
  SOCKET_EVENTS,
  SOCKET_SCHEMAS,
  createSocketThrottle,
  validateSocketPayload,
} from './contracts.js';

const MAX_SDP_BYTES = 16 * 1024;
const MAX_CANDIDATE_BYTES = 2 * 1024;
const speakingThrottle = createSocketThrottle(4, 1000); // max 4/s (Blueprint Section 8.2)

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

export function clearVoiceThrottle(socketId) {
  speakingThrottle.clear(socketId);
}

export function leaveAllVoiceRoomsForSocket(io, socket, filterProjectId = null) {
  speakingThrottle.clear(socket.id);
  for (const [projectId, room] of voiceRooms.entries()) {
    if (filterProjectId && projectId !== filterProjectId) continue;
    if (!room.has(socket.id)) continue;

    const session = removeVoiceParticipant(projectId, socket.id);
    socket.leave(`voice:${projectId}`);
    io.to(`voice:${projectId}`).emit(SOCKET_EVENTS.VOICE_USER_LEFT, {
      socketId: socket.id,
      userId: socket.data.user.id,
    });
    io.to(`project:${projectId}`).emit(SOCKET_EVENTS.VOICE_PARTICIPANTS, {
      projectId,
      participants: session.participants,
    });
  }
}

export function registerVoiceHandlers(io, socket, resolveSocketRole) {
  socket.on(SOCKET_EVENTS.VOICE_JOIN, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_JOIN], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, muted, listenOnly } = validated.data;
    const role = await resolveSocketRole(socket, projectId);
    if (!role) return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });

    const room = voiceRooms.get(projectId);
    const maxParticipants =
      parseInt(process.env.VOICE_MAX_PARTICIPANTS, 10) || env.VOICE_MAX_PARTICIPANTS || 8;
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

    socket.to(`voice:${projectId}`).emit(SOCKET_EVENTS.VOICE_USER_JOINED, {
      socketId: socket.id,
      userId: user.id,
      name: user.name,
      avatarColor: user.avatarColor || '#6366F1',
      muted: effectiveMuted,
    });

    io.to(`project:${projectId}`).emit(SOCKET_EVENTS.VOICE_PARTICIPANTS, {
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

  socket.on(SOCKET_EVENTS.VOICE_LEAVE, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_LEAVE], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId } = validated.data;
    if (!projectId) {
      leaveAllVoiceRoomsForSocket(io, socket);
      return ack?.({ ok: true });
    }

    const room = voiceRooms.get(projectId);
    if (!room || !room.has(socket.id)) {
      return ack?.({ ok: true });
    }

    speakingThrottle.clear(socket.id);
    const session = removeVoiceParticipant(projectId, socket.id);
    socket.leave(`voice:${projectId}`);

    socket.to(`voice:${projectId}`).emit(SOCKET_EVENTS.VOICE_USER_LEFT, {
      socketId: socket.id,
      userId: socket.data.user.id,
    });
    io.to(`project:${projectId}`).emit(SOCKET_EVENTS.VOICE_PARTICIPANTS, {
      projectId,
      participants: session.participants,
    });

    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.VOICE_MUTE, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_MUTE], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, muted } = validated.data;
    const room = voiceRooms.get(projectId);
    if (!room || !room.has(socket.id)) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Not in voice session' });
    }

    const session = setVoiceParticipantMute(projectId, socket.id, Boolean(muted));
    socket.to(`voice:${projectId}`).emit(SOCKET_EVENTS.VOICE_MUTED, {
      socketId: socket.id,
      userId: socket.data.user.id,
      muted: Boolean(muted),
    });
    io.to(`project:${projectId}`).emit(SOCKET_EVENTS.VOICE_PARTICIPANTS, {
      projectId,
      participants: session.participants,
    });

    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.VOICE_SPEAKING, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_SPEAKING], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, speaking } = validated.data;
    const room = voiceRooms.get(projectId);
    if (!room || !room.has(socket.id)) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Not in voice session' });
    }

    if (!speakingThrottle.allow(socket.id)) {
      return ack?.({ ok: false, code: 'RATE_LIMITED', message: 'Speaking updates throttled' });
    }

    socket.to(`voice:${projectId}`).emit(SOCKET_EVENTS.VOICE_SPEAKING, {
      socketId: socket.id,
      userId: socket.data.user.id,
      speaking: Boolean(speaking),
    });
    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.VOICE_OFFER, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_OFFER], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, to, sdp } = validated.data;
    if (!areBothInVoiceRoom(projectId, socket.id, to)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Peers must belong to the same voice room' });
    }
    if (Buffer.byteLength(JSON.stringify(sdp), 'utf8') > MAX_SDP_BYTES) {
      return ack?.({ ok: false, code: 'FILE_TOO_LARGE', message: 'SDP payload exceeds limit' });
    }
    io.to(to).emit(SOCKET_EVENTS.VOICE_OFFER, { projectId, from: socket.id, sdp });
    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.VOICE_ANSWER, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_ANSWER], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, to, sdp } = validated.data;
    if (!areBothInVoiceRoom(projectId, socket.id, to)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Peers must belong to the same voice room' });
    }
    if (Buffer.byteLength(JSON.stringify(sdp), 'utf8') > MAX_SDP_BYTES) {
      return ack?.({ ok: false, code: 'FILE_TOO_LARGE', message: 'SDP payload exceeds limit' });
    }
    io.to(to).emit(SOCKET_EVENTS.VOICE_ANSWER, { projectId, from: socket.id, sdp });
    return ack?.({ ok: true });
  });

  socket.on(SOCKET_EVENTS.VOICE_ICE_CANDIDATE, (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.VOICE_ICE_CANDIDATE], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, to, candidate } = validated.data;
    if (!areBothInVoiceRoom(projectId, socket.id, to)) {
      return ack?.({ ok: false, code: 'FORBIDDEN', message: 'Peers must belong to the same voice room' });
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > MAX_CANDIDATE_BYTES) {
      return ack?.({ ok: false, code: 'FILE_TOO_LARGE', message: 'ICE candidate exceeds limit' });
    }
    io.to(to).emit(SOCKET_EVENTS.VOICE_ICE_CANDIDATE, { projectId, from: socket.id, candidate });
    return ack?.({ ok: true });
  });
}

export { getVoiceSession };
