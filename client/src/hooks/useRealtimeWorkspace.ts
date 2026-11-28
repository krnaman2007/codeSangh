import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import * as Y from 'yjs';
import { queryKeys } from '../lib/queryClient';
import { useAuth } from '../state/authStore';
import type { Role } from '../types/devsync';
import { MutationEventDeduplicator } from '../realtime/eventDedup';
import {
  SOCKET_EVENTS,
  createWorkspaceSocket,
  isSocketAuthError,
  refreshSocketAuth,
  type AccessChangedPayload,
  type CollabChangedPayload,
  type ExecutionFinishedPayload,
  type ExecutionStartedPayload,
  type PresenceParticipant,
  type ProjectDeletedPayload,
  type ProjectRenamedPayload,
  type RealtimeConnectionState,
  type SocketAck,
  type TreeSocketEvent,
} from '../realtime/socketClient';
import { YjsWorkspaceManager } from '../realtime/yjsManager';

interface UseRealtimeWorkspaceOptions {
  projectId: string;
  activeFileId: string | null;
  enabled: boolean;
  onRoleChanged?: (nextRole: Role) => void;
  onAccessRevoked?: () => void;
  onFileDeleted?: (fileId: string) => void;
  onProjectRenamed?: (name: string) => void;
  onProjectDeleted?: () => void;
  onExecutionStarted?: (payload: ExecutionStartedPayload) => void;
  onExecutionFinished?: (payload: ExecutionFinishedPayload) => void;
}

export function useRealtimeWorkspace({
  projectId,
  activeFileId,
  enabled,
  onRoleChanged,
  onAccessRevoked,
  onFileDeleted,
  onProjectRenamed,
  onProjectDeleted,
  onExecutionStarted,
  onExecutionFinished,
}: UseRealtimeWorkspaceOptions) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const [connectionState, setConnectionState] = useState<RealtimeConnectionState>('connecting');
  const [participants, setParticipants] = useState<PresenceParticipant[]>([]);
  const [offlineQueuedEdits, setOfflineQueuedEdits] = useState(0);

  const socketRef = useRef<Socket | null>(null);
  const yjsManagerRef = useRef<YjsWorkspaceManager | null>(null);
  const dedupRef = useRef<MutationEventDeduplicator>(new MutationEventDeduplicator());
  const activeFileRef = useRef<string | null>(activeFileId);
  activeFileRef.current = activeFileId;

  const callbacksRef = useRef({
    onRoleChanged,
    onAccessRevoked,
    onFileDeleted,
    onProjectRenamed,
    onProjectDeleted,
    onExecutionStarted,
    onExecutionFinished,
  });
  callbacksRef.current = {
    onRoleChanged,
    onAccessRevoked,
    onFileDeleted,
    onProjectRenamed,
    onProjectDeleted,
    onExecutionStarted,
    onExecutionFinished,
  };

  if (!yjsManagerRef.current) {
    yjsManagerRef.current = new YjsWorkspaceManager();
  }

  useEffect(() => {
    if (!enabled || !projectId || !user) return;

    let authRetries = 0;

    const handleOffline = () => {
      setConnectionState('offline');
    };
    const handleOnline = () => {
      if (socketRef.current && !socketRef.current.connected) {
        setConnectionState('reconnecting');
        socketRef.current.connect();
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    const socket = createWorkspaceSocket();
    socketRef.current = socket;

    const joinActiveFile = (fid: string) => {
      socket.emit(
        SOCKET_EVENTS.FILE_JOIN,
        { projectId, fileId: fid },
        (ack?: SocketAck) => {
          if (!ack?.ok) return;
          const existingEntry = yjsManagerRef.current?.getDocIfLoaded?.(fid);
          if (existingEntry) {
            const sv = Y.encodeStateVector(existingEntry.doc);
            socket.emit(SOCKET_EVENTS.YJS_SYNC_STEP1, {
              projectId,
              fileId: fid,
              stateVector: Array.from(sv),
            });
          }
        }
      );
    };

    socket.on('connect', () => {
      authRetries = 0;
      setConnectionState('connected');
      setOfflineQueuedEdits(0);
      socket.emit(
        SOCKET_EVENTS.PROJECT_JOIN,
        { projectId },
        (ack?: SocketAck<{ participants?: PresenceParticipant[]; role?: Role }>) => {
          if (!ack?.ok) {
            if (ack?.code === 'NOT_FOUND') {
              callbacksRef.current.onAccessRevoked?.();
              socket.disconnect();
            }
            return;
          }
          if (Array.isArray(ack.participants)) {
            setParticipants(ack.participants as PresenceParticipant[]);
          }
          if (activeFileRef.current) {
            joinActiveFile(activeFileRef.current);
          }
        }
      );
    });

    socket.on('disconnect', () => {
      setConnectionState(navigator.onLine ? 'reconnecting' : 'offline');
    });

    socket.on('connect_error', async (err) => {
      if (isSocketAuthError(err) && authRetries < 2) {
        authRetries += 1;
        setConnectionState('reconnecting');
        const refreshed = await refreshSocketAuth(socket);
        if (refreshed) {
          socket.connect();
          return;
        }
      }
      setConnectionState(navigator.onLine ? 'unavailable' : 'offline');
    });

    socket.io.on('reconnect_attempt', () => {
      setConnectionState('reconnecting');
    });

    socket.io.on('reconnect_failed', () => {
      setConnectionState(navigator.onLine ? 'unavailable' : 'offline');
    });

    socket.on(
      SOCKET_EVENTS.PRESENCE_UPDATE,
      (payload: { participants?: PresenceParticipant[]; users?: PresenceParticipant[] }) => {
        const list = payload?.participants ?? payload?.users;
        if (Array.isArray(list)) {
          setParticipants(list);
        }
      }
    );

    socket.on(SOCKET_EVENTS.ACCESS_CHANGED, (payload: AccessChangedPayload) => {
      if (payload?.projectId !== projectId) return;
      if (payload.role === null) {
        callbacksRef.current.onAccessRevoked?.();
        socket.disconnect();
        return;
      }
      callbacksRef.current.onRoleChanged?.(payload.role);
      void qc.invalidateQueries({ queryKey: queryKeys.project(projectId) });
    });

    const handleTreeChange = (ev: TreeSocketEvent) => {
      const dedupKey = ev.eventId || `${ev.type}:${ev.nodeId}`;
      if (dedupRef.current.shouldDeduplicate(dedupKey)) {
        return;
      }
      void qc.invalidateQueries({ queryKey: queryKeys.tree(projectId) });
    };

    socket.on(SOCKET_EVENTS.TREE_EVENT, handleTreeChange);
    socket.on(SOCKET_EVENTS.TREE_CREATED, handleTreeChange);
    socket.on(SOCKET_EVENTS.TREE_RENAMED, handleTreeChange);
    socket.on(SOCKET_EVENTS.TREE_MOVED, handleTreeChange);
    socket.on(SOCKET_EVENTS.TREE_DELETED, handleTreeChange);
    socket.on(SOCKET_EVENTS.FILE_LANGUAGE, handleTreeChange);

    socket.on(SOCKET_EVENTS.FILE_DELETED, (payload: { fileId?: string }) => {
      if (!payload?.fileId) return;
      yjsManagerRef.current?.destroyFile(payload.fileId);
      callbacksRef.current.onFileDeleted?.(payload.fileId);
      void qc.invalidateQueries({ queryKey: queryKeys.tree(projectId) });
    });

    socket.on(SOCKET_EVENTS.PROJECT_RENAMED, (payload: ProjectRenamedPayload) => {
      if (payload?.projectId !== projectId) return;
      if (payload.name) {
        callbacksRef.current.onProjectRenamed?.(payload.name);
      }
      void qc.invalidateQueries({ queryKey: queryKeys.project(projectId) });
      void qc.invalidateQueries({ queryKey: ['projects'] });
    });

    socket.on(SOCKET_EVENTS.PROJECT_DELETED, (payload: ProjectDeletedPayload) => {
      if (payload?.projectId !== projectId) return;
      void qc.invalidateQueries({ queryKey: ['projects'] });
      callbacksRef.current.onProjectDeleted?.();
      socket.disconnect();
    });

    socket.on(SOCKET_EVENTS.COLLAB_CHANGED, (payload: CollabChangedPayload) => {
      if (payload?.projectId !== projectId) return;
      void qc.invalidateQueries({ queryKey: queryKeys.collaborators(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.project(projectId) });
    });

    socket.on(SOCKET_EVENTS.GIT_CHANGED, () => {
      void qc.invalidateQueries({ queryKey: queryKeys.gitInfo(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.gitStatus(projectId) });
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'git', 'log'] });
      void qc.invalidateQueries({ queryKey: queryKeys.gitBranches(projectId) });
    });

    socket.on(SOCKET_EVENTS.ENVIRONMENT_STATUS, () => {
      void qc.invalidateQueries({ queryKey: queryKeys.environment(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.envBuildLog(projectId) });
    });

    socket.on(SOCKET_EVENTS.SETTINGS_CHANGED, () => {
      void qc.invalidateQueries({ queryKey: queryKeys.project(projectId) });
    });

    socket.on(SOCKET_EVENTS.DEBUG_STARTED, () => {
      void qc.invalidateQueries({ queryKey: queryKeys.debugActive(projectId) });
    });

    socket.on(SOCKET_EVENTS.DEBUG_ENDED, () => {
      void qc.invalidateQueries({ queryKey: queryKeys.debugActive(projectId) });
    });

    socket.on(SOCKET_EVENTS.DEBUG_BREAKPOINTS_CHANGED, (payload: { fileId?: string }) => {
      if (payload?.fileId) {
        void qc.invalidateQueries({
          queryKey: queryKeys.breakpoints(projectId, payload.fileId),
        });
      }
    });

    socket.on(SOCKET_EVENTS.EXECUTION_STARTED, (payload: ExecutionStartedPayload) => {
      callbacksRef.current.onExecutionStarted?.(payload);
    });

    socket.on(SOCKET_EVENTS.EXECUTION_FINISHED, (payload: ExecutionFinishedPayload) => {
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'executions'] });
      callbacksRef.current.onExecutionFinished?.(payload);
    });

    const applyYjsBytes = (payload: { fileId: string; update: ArrayBuffer | number[] }) => {
      if (!payload?.fileId || !payload?.update) return;
      const bytes =
        payload.update instanceof ArrayBuffer
          ? new Uint8Array(payload.update)
          : new Uint8Array(payload.update);
      yjsManagerRef.current?.applyRemoteUpdate(payload.fileId, bytes);
    };

    socket.on(SOCKET_EVENTS.YJS_SYNC, applyYjsBytes);
    socket.on(SOCKET_EVENTS.YJS_SYNC_STEP2, applyYjsBytes);
    socket.on(SOCKET_EVENTS.YJS_UPDATE, applyYjsBytes);

    socket.on(
      SOCKET_EVENTS.AWARENESS_UPDATE,
      (payload: { fileId: string; update: ArrayBuffer | number[] }) => {
        if (!payload?.fileId || !payload?.update) return;
        const bytes =
          payload.update instanceof ArrayBuffer
            ? new Uint8Array(payload.update)
            : new Uint8Array(payload.update);
        yjsManagerRef.current?.applyRemoteAwareness(payload.fileId, bytes);
      }
    );

    setConnectionState(navigator.onLine ? 'connecting' : 'offline');
    if (navigator.onLine) {
      socket.connect();
    }

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      if (socket.connected) {
        socket.emit(SOCKET_EVENTS.PROJECT_LEAVE, { projectId });
      }
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
      yjsManagerRef.current?.destroyAll();
      dedupRef.current.clear();
    };
  }, [enabled, projectId, user?.id, qc]);

  // Join / leave file rooms when activeFileId changes
  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || !socket.connected || !activeFileId) return;

    socket.emit(SOCKET_EVENTS.FILE_JOIN, { projectId, fileId: activeFileId });
    return () => {
      if (socket.connected) {
        socket.emit(SOCKET_EVENTS.FILE_LEAVE, { projectId, fileId: activeFileId });
      }
    };
  }, [projectId, activeFileId]);

  const markLocalTreeMutation = useCallback((type: TreeSocketEvent['type'], nodeId: string) => {
    dedupRef.current.markLocal(`${type}:${nodeId}`);
  }, []);

  const recordOfflineEdit = useCallback(() => {
    setOfflineQueuedEdits((n) => n + 1);
  }, []);

  const clearOfflineEdits = useCallback(() => {
    setOfflineQueuedEdits(0);
  }, []);

  const reconnectNow = useCallback(() => {
    const socket = socketRef.current;
    if (!socket) return;
    setConnectionState('reconnecting');
    socket.connect();
  }, []);

  return {
    socketRef,
    yjsManager: yjsManagerRef.current,
    connectionState,
    participants,
    offlineQueuedEdits,
    markLocalTreeMutation,
    recordOfflineEdit,
    clearOfflineEdits,
    reconnectNow,
  };
}
