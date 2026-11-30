import type { Role } from '../types/devsync';
import type { ApiExecutionFallback, ApiExecutionRecord } from '../api/types';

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
} as const;

export interface SocketAckSuccess<T = Record<string, unknown>> {
  ok: true;
  [key: string]: unknown;
  data?: T;
}

export interface SocketAckError {
  ok: false;
  code: string;
  message?: string;
}

export type SocketAck<T = Record<string, unknown>> =
  | (SocketAckSuccess<T> & T)
  | SocketAckError;

export interface PresenceParticipant {
  userId: string;
  name: string;
  email?: string;
  avatarColor?: string;
  role: Role;
  activeFileId?: string | null;
}

export interface TreeSocketEvent {
  eventId?: string;
  type: 'node:created' | 'node:renamed' | 'node:moved' | 'node:deleted' | 'file:language';
  projectId: string;
  nodeId: string;
  node?: {
    id: string;
    name?: string;
    parentId?: string | null;
    type?: 'file' | 'folder';
    language?: string | null;
  } | null;
  deletedIds?: string[];
  actorId?: string;
}

export interface AccessChangedPayload {
  projectId: string;
  role: Role | null;
  projectName?: string;
}

export interface ProjectRenamedPayload {
  projectId: string;
  name: string;
}

export interface ProjectDeletedPayload {
  projectId: string;
  name?: string;
}

export interface CollabChangedPayload {
  projectId: string;
  action: 'added' | 'updated' | 'removed';
  userId?: string;
}

export interface ExecutionStartedPayload {
  projectId: string;
  executionId?: string;
  fileId: string;
  fileName?: string;
  userId: string;
  userName?: string;
}

export interface ExecutionFinishedPayload {
  projectId: string;
  execution: ApiExecutionRecord;
  fallback?: ApiExecutionFallback;
}

export interface FileSavedPayload {
  fileId: string;
  size: number;
  updatedAt: string;
}
