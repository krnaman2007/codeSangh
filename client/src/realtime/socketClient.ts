import { io, type Socket } from 'socket.io-client';
import { getAccessToken, refreshSessionToken } from '../api/client';
import { clientEnv } from '../config/env';

export {
  SOCKET_EVENTS,
  type AccessChangedPayload,
  type CollabChangedPayload,
  type ExecutionFinishedPayload,
  type ExecutionStartedPayload,
  type FileSavedPayload,
  type PresenceParticipant,
  type ProjectDeletedPayload,
  type ProjectRenamedPayload,
  type SocketAck,
  type TreeSocketEvent,
} from './contracts';

export type RealtimeConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  | 'unavailable';

export function isSocketAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const socketErr = err as { message?: string; data?: { code?: string; status?: number } };
  const code = socketErr.data?.code || '';
  if (code === 'TOKEN_EXPIRED' || code === 'AUTH_REQUIRED') return true;
  const msg = String(socketErr.message || '');
  return /token_expired|auth_required|401/i.test(msg);
}

let socketFactoryOverride: (() => Socket) | null = null;

export function setSocketFactoryForTests(factory: (() => Socket) | null): void {
  socketFactoryOverride = factory;
}

export function createWorkspaceSocket(): Socket {
  if (socketFactoryOverride) {
    return socketFactoryOverride();
  }
  const url = clientEnv.socketUrl || undefined;
  return io(url, {
    path: '/socket.io',
    withCredentials: true,
    autoConnect: false,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000,
    randomizationFactor: 0.5,
    timeout: 10000,
    transports: ['polling', 'websocket'],
    auth: (cb) => {
      cb({ token: getAccessToken() });
    },
  });
}

export async function refreshSocketAuth(socket: Socket): Promise<boolean> {
  const refreshed = await refreshSessionToken();
  if (!refreshed?.accessToken) {
    return false;
  }
  socket.auth = { token: refreshed.accessToken };
  return true;
}
