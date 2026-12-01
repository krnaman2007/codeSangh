// server/src/services/voice.service.js
// DevSync Real-Time Voice WebRTC Service (Endpoints #61, #62 - Mastermind M4)
// Blueprint Section 7.11 & Section 9.7

import crypto from 'node:crypto';
import env from '../config/env.js';

/**
 * In-memory map of active project voice sessions (Blueprint Section 9.7)
 * voiceRooms: Map<projectId, Map<socketId, { userId, name, avatarColor, muted, joinedAt }>>
 */
export const voiceRooms = new Map();

const PLACEHOLDER_TURN_HOST_RE = /(?:^|[:/@.])(?:turn\.)?example\.(?:com|org|net)(?:[:/?]|$)/i;
const PLACEHOLDER_SECRET_RE = /^(?:devsync-coturn-super-secret-key-change-me|change-me|<.*>)$/i;
const managedTurnCache = {
  url: '',
  expiresAt: 0,
  iceServers: null,
};

function getStunUrls() {
  return (process.env.STUN_URLS || env.STUN_URLS || 'stun:stun.l.google.com:19302')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
}

function parseTurnUrls(rawTurn) {
  return String(rawTurn || '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => /^turns?:/i.test(u) && !PLACEHOLDER_TURN_HOST_RE.test(u));
}

function expandTurnTransportUrls(baseUrls) {
  const expanded = [];
  for (const base of baseUrls) {
    if (/[?&]transport=/i.test(base)) {
      expanded.push(base);
    } else {
      const sep = base.includes('?') ? '&' : '?';
      expanded.push(`${base}${sep}transport=udp`);
      expanded.push(`${base}${sep}transport=tcp`);
    }
  }
  return expanded;
}

/**
 * Generates STUN/TURN ICE server configuration with coturn REST credentials
 * or static TURN credentials.
 * (Endpoint #61 - Mastermind M4)
 * Blueprint Section 7.11 & Page 34
 */
export function getIceServersConfig({ userId }) {
  const ttl = parseInt(process.env.TURN_CREDENTIAL_TTL_SEC, 10) || env.TURN_CREDENTIAL_TTL_SEC || 3600;
  const expiryUnix = Math.floor(Date.now() / 1000) + ttl;
  const staticUsername = (process.env.TURN_USERNAME ?? env.TURN_USERNAME ?? '').trim();
  const staticCredential = (process.env.TURN_CREDENTIAL ?? env.TURN_CREDENTIAL ?? '').trim();
  const usingStaticCreds = Boolean(staticUsername && staticCredential);
  const username = usingStaticCreds ? staticUsername : `${expiryUnix}:${userId}`;
  const turnSecret = (process.env.TURN_SECRET ?? env.TURN_SECRET ?? '').trim();

  const stunUrls = getStunUrls();

  // Include TURN when a real non-placeholder TURN_URL + (coturn TURN_SECRET or static TURN_USERNAME/TURN_CREDENTIAL) are configured
  const rawTurn = process.env.TURN_URL !== undefined ? process.env.TURN_URL : env.TURN_URL;
  const validTurnBases = parseTurnUrls(rawTurn);
  const hasUsableSecret = Boolean(turnSecret && !PLACEHOLDER_SECRET_RE.test(turnSecret));
  const turnConfigured = validTurnBases.length > 0 && (usingStaticCreds || hasUsableSecret);

  const iceServers = [{ urls: stunUrls }];
  if (turnConfigured) {
    const credential = usingStaticCreds
      ? staticCredential
      : crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
    iceServers.push({
      urls: expandTurnTransportUrls(validTurnBases),
      username,
      credential,
    });
  }

  return {
    iceServers,
    ttl,
    maxParticipants: parseInt(process.env.VOICE_MAX_PARTICIPANTS, 10) || env.VOICE_MAX_PARTICIPANTS || 8,
    turnConfigured,
    relayAvailable: turnConfigured,
    natTraversalMode: turnConfigured ? 'stun+turn' : 'stun-only',
    warning: turnConfigured
      ? null
      : 'STUN-only mode: no TURN relay server is configured. Cross-network calls behind strict NAT/firewalls require TURN_URL and TURN_SECRET (or TURN_API_URL).',
  };
}

/**
 * Async ICE server resolver supporting managed TURN REST APIs (e.g. Metered TURN_API_URL)
 * in addition to coturn HMAC-SHA1 and static TURN credentials.
 */
export async function resolveIceServersConfig({ userId }) {
  const turnApiUrl = (process.env.TURN_API_URL ?? env.TURN_API_URL ?? '').trim();
  if (turnApiUrl) {
    const now = Date.now();
    if (
      managedTurnCache.iceServers &&
      managedTurnCache.url === turnApiUrl &&
      now < managedTurnCache.expiresAt
    ) {
      return {
        iceServers: managedTurnCache.iceServers,
        ttl: 300,
        maxParticipants:
          parseInt(process.env.VOICE_MAX_PARTICIPANTS, 10) || env.VOICE_MAX_PARTICIPANTS || 8,
        turnConfigured: true,
        relayAvailable: true,
        natTraversalMode: 'stun+turn',
        warning: null,
      };
    }

    try {
      const res = await fetch(turnApiUrl, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const fetched = await res.json();
        const servers = Array.isArray(fetched)
          ? fetched
          : Array.isArray(fetched?.iceServers)
            ? fetched.iceServers
            : null;
        if (servers && servers.length > 0) {
          const iceServers = [{ urls: getStunUrls() }, ...servers];
          managedTurnCache.url = turnApiUrl;
          managedTurnCache.iceServers = iceServers;
          managedTurnCache.expiresAt = now + 5 * 60 * 1000;
          return {
            iceServers,
            ttl: 300,
            maxParticipants:
              parseInt(process.env.VOICE_MAX_PARTICIPANTS, 10) || env.VOICE_MAX_PARTICIPANTS || 8,
            turnConfigured: true,
            relayAvailable: true,
            natTraversalMode: 'stun+turn',
            warning: null,
          };
        }
      }
    } catch {
      // Fall back to configured coturn/static/STUN settings
    }
  }

  return getIceServersConfig({ userId });
}

/**
 * Retrieves the current voice session participants for a project
 * (Endpoint #62 - Mastermind M4)
 * Blueprint Section 7.11 & Page 34
 */
export function getVoiceSession(projectId) {
  const room = voiceRooms.get(projectId);

  if (!room || room.size === 0) {
    return {
      active: false,
      participants: [],
    };
  }

  // Deduplicate by userId if user has multiple sockets open
  const userMap = new Map();
  for (const participant of room.values()) {
    if (!userMap.has(participant.userId)) {
      userMap.set(participant.userId, {
        userId: participant.userId,
        name: participant.name,
        avatarColor: participant.avatarColor,
        muted: Boolean(participant.muted),
      });
    }
  }

  const participants = Array.from(userMap.values());

  return {
    active: participants.length > 0,
    participants,
  };
}

/**
 * Helper to add a participant to a project voice room (called by Socket.IO voice signalling)
 */
export function addVoiceParticipant(projectId, socketId, { userId, name, avatarColor, muted = false }) {
  if (!voiceRooms.has(projectId)) {
    voiceRooms.set(projectId, new Map());
  }

  const room = voiceRooms.get(projectId);
  room.set(socketId, {
    userId,
    name,
    avatarColor,
    muted,
    joinedAt: new Date().toISOString(),
  });

  return getVoiceSession(projectId);
}

/**
 * Helper to remove a participant from a project voice room
 */
export function removeVoiceParticipant(projectId, socketId) {
  const room = voiceRooms.get(projectId);
  if (!room) return { active: false, participants: [] };

  room.delete(socketId);
  if (room.size === 0) {
    voiceRooms.delete(projectId);
  }

  return getVoiceSession(projectId);
}

/**
 * Helper to update mute status of a participant
 */
export function setVoiceParticipantMute(projectId, socketId, muted) {
  const room = voiceRooms.get(projectId);
  if (room && room.has(socketId)) {
    const participant = room.get(socketId);
    participant.muted = Boolean(muted);
  }

  return getVoiceSession(projectId);
}
