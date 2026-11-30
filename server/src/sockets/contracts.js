import { z } from 'zod';

/**
 * Shared Socket.IO Event Names & Validation Contracts (Blueprint Section 8)
 */
export const SOCKET_EVENTS = {
  // Client -> Server
  PROJECT_JOIN: 'project:join',
  PROJECT_LEAVE: 'project:leave',
  FILE_JOIN: 'file:join',
  FILE_LEAVE: 'file:leave',
  YJS_SYNC_STEP1: 'yjs:sync-step1',
  YJS_SYNC_STEP2: 'yjs:sync-step2',
  YJS_SYNC: 'yjs:sync',
  YJS_UPDATE: 'yjs:update',
  AWARENESS_UPDATE: 'awareness:update',
  YJS_AWARENESS: 'yjs:awareness', // legacy alias accepted on server
  TERMINAL_OPEN: 'terminal:open',
  TERMINAL_INPUT: 'terminal:input',
  TERMINAL_RESIZE: 'terminal:resize',
  TERMINAL_CLOSE: 'terminal:close',
  DEBUG_JOIN: 'debug:join',
  DEBUG_LEAVE: 'debug:leave',
  DEBUG_REQUEST: 'debug:request',
  VOICE_JOIN: 'voice:join',
  VOICE_LEAVE: 'voice:leave',
  VOICE_OFFER: 'voice:offer',
  VOICE_ANSWER: 'voice:answer',
  VOICE_ICE_CANDIDATE: 'voice:ice-candidate',
  VOICE_MUTE: 'voice:mute',
  VOICE_SPEAKING: 'voice:speaking',

  // Server -> Client
  PRESENCE_UPDATE: 'presence:update',
  TREE_EVENT: 'tree:event',
  TREE_CREATED: 'tree:created',
  TREE_RENAMED: 'tree:renamed',
  TREE_MOVED: 'tree:moved',
  TREE_DELETED: 'tree:deleted',
  FILE_LANGUAGE: 'file:language',
  FILE_DELETED: 'file:deleted',
  FILE_SAVED: 'file:saved',
  FILE_AWARENESS_REQUEST: 'file:awareness-request',
  PROJECT_CREATED: 'project:created',
  PROJECT_RENAMED: 'project:renamed',
  PROJECT_DELETED: 'project:deleted',
  COLLAB_CHANGED: 'collab:changed',
  ACCESS_CHANGED: 'access:changed',
  PROJECT_ROLE_CHANGED: 'project:role-changed',
  PROJECT_ACCESS_REVOKED: 'project:access-revoked',
  EXECUTION_STARTED: 'execution:started',
  EXECUTION_FINISHED: 'execution:finished',
  TERMINAL_READY: 'terminal:ready',
  TERMINAL_OUTPUT: 'terminal:output',
  TERMINAL_CLOSED: 'terminal:closed',
  SETTINGS_CHANGED: 'settings:changed',
  ENVIRONMENT_STATUS: 'environment:status',
  GIT_CHANGED: 'git:changed',
  DEBUG_STARTED: 'debug:started',
  DEBUG_EVENT: 'debug:event',
  DEBUG_PARTICIPANTS: 'debug:participants',
  DEBUG_BREAKPOINTS_CHANGED: 'debug:breakpoints-changed',
  DEBUG_ENDED: 'debug:ended',
  VOICE_PARTICIPANTS: 'voice:participants',
  VOICE_USER_JOINED: 'voice:user-joined',
  VOICE_USER_LEFT: 'voice:user-left',
  VOICE_MUTED: 'voice:muted',
};

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

const idString = z.string().trim().min(1).max(128);
const byteArraySchema = z.union([
  z.instanceof(Uint8Array),
  z.instanceof(Buffer),
  z.instanceof(ArrayBuffer),
  z.array(z.number().int().min(0).max(255)).max(2 * 1024 * 1024),
]);

export const SOCKET_SCHEMAS = {
  [SOCKET_EVENTS.PROJECT_JOIN]: z.object({
    projectId: idString,
  }),
  [SOCKET_EVENTS.PROJECT_LEAVE]: z
    .object({
      projectId: idString.optional(),
    })
    .default({}),
  [SOCKET_EVENTS.FILE_JOIN]: z.object({
    projectId: idString.optional(),
    fileId: idString,
  }),
  [SOCKET_EVENTS.FILE_LEAVE]: z.object({
    projectId: idString.optional(),
    fileId: idString,
  }),
  [SOCKET_EVENTS.YJS_SYNC_STEP1]: z.object({
    projectId: idString.optional(),
    fileId: idString,
    stateVector: byteArraySchema.optional(),
  }),
  [SOCKET_EVENTS.YJS_SYNC_STEP2]: z.object({
    projectId: idString.optional(),
    fileId: idString,
    update: byteArraySchema,
  }),
  [SOCKET_EVENTS.YJS_UPDATE]: z.object({
    projectId: idString.optional(),
    fileId: idString,
    update: byteArraySchema,
  }),
  [SOCKET_EVENTS.AWARENESS_UPDATE]: z.object({
    projectId: idString.optional(),
    fileId: idString,
    update: byteArraySchema,
  }),
  [SOCKET_EVENTS.TERMINAL_OPEN]: z.object({
    projectId: idString,
    cols: z.number().int().min(10).max(500).optional().default(80),
    rows: z.number().int().min(5).max(200).optional().default(24),
    mode: z.enum(['auto', 'virtual', 'container', 'pty']).optional().default('auto'),
  }),
  [SOCKET_EVENTS.TERMINAL_INPUT]: z.object({
    projectId: idString.optional(),
    data: z.string().max(32 * 1024),
  }),
  [SOCKET_EVENTS.TERMINAL_RESIZE]: z.object({
    projectId: idString.optional(),
    cols: z.number().int().min(10).max(500).default(80),
    rows: z.number().int().min(5).max(200).default(24),
  }),
  [SOCKET_EVENTS.TERMINAL_CLOSE]: z
    .object({
      projectId: idString.optional(),
    })
    .default({}),
  [SOCKET_EVENTS.DEBUG_JOIN]: z.object({
    sessionId: idString,
  }),
  [SOCKET_EVENTS.DEBUG_LEAVE]: z
    .object({
      sessionId: idString.optional(),
    })
    .default({}),
  [SOCKET_EVENTS.DEBUG_REQUEST]: z.object({
    sessionId: idString,
    command: z.string().trim().min(1).max(64),
    arguments: z.record(z.unknown()).optional(),
  }),
  [SOCKET_EVENTS.VOICE_JOIN]: z.object({
    projectId: idString,
    muted: z.boolean().optional().default(false),
    listenOnly: z.boolean().optional().default(false),
  }),
  [SOCKET_EVENTS.VOICE_LEAVE]: z
    .object({
      projectId: idString.optional(),
    })
    .default({}),
  [SOCKET_EVENTS.VOICE_MUTE]: z.object({
    projectId: idString,
    muted: z.boolean(),
  }),
  [SOCKET_EVENTS.VOICE_SPEAKING]: z.object({
    projectId: idString,
    speaking: z.boolean(),
  }),
  [SOCKET_EVENTS.VOICE_OFFER]: z.object({
    projectId: idString,
    to: idString,
    sdp: z.unknown().refine((val) => val !== undefined && val !== null, {
      message: 'sdp is required',
    }),
  }),
  [SOCKET_EVENTS.VOICE_ANSWER]: z.object({
    projectId: idString,
    to: idString,
    sdp: z.unknown().refine((val) => val !== undefined && val !== null, {
      message: 'sdp is required',
    }),
  }),
  [SOCKET_EVENTS.VOICE_ICE_CANDIDATE]: z.object({
    projectId: idString,
    to: idString,
    candidate: z.unknown().refine((val) => val !== undefined && val !== null, {
      message: 'candidate is required',
    }),
  }),
};

export function validateSocketPayload(schema, payload) {
  const parsed = schema.safeParse(payload === undefined ? {} : payload);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: firstIssue?.message || 'Invalid socket payload',
    };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Per-socket fixed/sliding window rate limiter for bursty events (yjs:update, terminal:input, debug:request, voice:speaking)
 */
export function createSocketThrottle(maxRequests, windowMs = 1000) {
  const hits = new Map();

  return {
    allow(socketId) {
      const now = Date.now();
      const timestamps = (hits.get(socketId) || []).filter((ts) => now - ts < windowMs);
      if (timestamps.length >= maxRequests) {
        hits.set(socketId, timestamps);
        return false;
      }
      timestamps.push(now);
      hits.set(socketId, timestamps);
      return true;
    },
    clear(socketId) {
      hits.delete(socketId);
    },
  };
}
