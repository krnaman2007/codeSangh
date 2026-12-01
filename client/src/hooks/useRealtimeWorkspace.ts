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
  type FileSavedPayload,
  type PresenceParticipant,
  type ProjectDeletedPayload,
  type ProjectRenamedPayload,
  type RealtimeConnectionState,
  type SocketAck,
  type TreeSocketEvent,
} from '../realtime/socketClient';
import { YjsWorkspaceManager, type YjsChangeOrigin } from '../realtime/yjsManager';

interface UseRealtimeWorkspaceOptions {
  projectId: string;
  activeFileId: string | null;
  enabled: boolean;
  canEditCode?: boolean;
  onRoleChanged?: (nextRole: Role) => void;
  onAccessRevoked?: () => void;
  onFileDeleted?: (fileId: string) => void;
  onFileSaved?: (payload: FileSavedPayload) => void;
  onYjsContentChange?: (fileId: string, content: string, origin: YjsChangeOrigin) => void;
  onProjectRenamed?: (name: string) => void;
  onProjectDeleted?: () => void;
  onExecutionStarted?: (payload: ExecutionStartedPayload) => void;
  onExecutionFinished?: (payload: ExecutionFinishedPayload) => void;
}

export function useRealtimeWorkspace({
  projectId,
  activeFileId,
  enabled,
  canEditCode = true,
  onRoleChanged,
  onAccessRevoked,
  onFileDeleted,
  onFileSaved,
  onYjsContentChange,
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
  const [syncedFileIds, setSyncedFileIds] = useState<Set<string>>(() => new Set());
  const [lastRemoteEdit, setLastRemoteEdit] = useState<{
    fileId: string;
    userId: string;
    userName: string;
  } | null>(null);

  useEffect(() => {
    setSyncedFileIds(new Set());
    setLastRemoteEdit(null);
  }, [projectId]);

  useEffect(() => {
    if (!lastRemoteEdit) return;
    const timer = window.setTimeout(() => setLastRemoteEdit(null), 6000);
    return () => window.clearTimeout(timer);
  }, [lastRemoteEdit]);

  const socketRef = useRef<Socket | null>(null);
  const yjsManagerRef = useRef<YjsWorkspaceManager | null>(null);
  const dedupRef = useRef<MutationEventDeduplicator>(new MutationEventDeduplicator());
  const projectJoinedRef = useRef(false);
  const joinedFileOnSocketRef = useRef<string | null>(null);
  const fileJoinAttemptSeqRef = useRef(0);
  const activeFileRef = useRef<string | null>(activeFileId);
  activeFileRef.current = activeFileId;
  const canEditRef = useRef<boolean>(canEditCode);
  canEditRef.current = canEditCode;

  const callbacksRef = useRef({
    onRoleChanged,
    onAccessRevoked,
    onFileDeleted,
    onFileSaved,
    onYjsContentChange,
    onProjectRenamed,
    onProjectDeleted,
    onExecutionStarted,
    onExecutionFinished,
  });
  callbacksRef.current = {
    onRoleChanged,
    onAccessRevoked,
    onFileDeleted,
    onFileSaved,
    onYjsContentChange,
    onProjectRenamed,
    onProjectDeleted,
    onExecutionStarted,
    onExecutionFinished,
  };

  if (!yjsManagerRef.current) {
    yjsManagerRef.current = new YjsWorkspaceManager();
  }
  yjsManagerRef.current.setContentListener((fileId, content, origin) => {
    callbacksRef.current.onYjsContentChange?.(fileId, content, origin);
  });

  const joinFileOnSocket = useCallback(
    (socket: Socket, fid: string) => {
      if (!socket.connected || !projectJoinedRef.current) return;
      if (joinedFileOnSocketRef.current === fid) return;
      const attemptSeq = ++fileJoinAttemptSeqRef.current;
      joinedFileOnSocketRef.current = fid;
      socket.emit(SOCKET_EVENTS.FILE_JOIN, { projectId, fileId: fid }, (ack?: SocketAck) => {
        const isStaleAttempt =
          socket !== socketRef.current ||
          !socket.connected ||
          !projectJoinedRef.current ||
          fileJoinAttemptSeqRef.current !== attemptSeq ||
          activeFileRef.current !== fid;

        if (isStaleAttempt) {
          if (
            ack?.ok &&
            socket === socketRef.current &&
            socket.connected &&
            activeFileRef.current !== fid
          ) {
            socket.emit(SOCKET_EVENTS.FILE_LEAVE, { projectId, fileId: fid });
          }
          return;
        }

        if (!ack?.ok) {
          if (joinedFileOnSocketRef.current === fid) {
            joinedFileOnSocketRef.current = null;
          }
          return;
        }

        const existingEntry = yjsManagerRef.current?.getDocIfLoaded(fid);
        if (existingEntry) {
          const sv = Y.encodeStateVector(existingEntry.doc);
          socket.emit(SOCKET_EVENTS.YJS_SYNC_STEP1, {
            projectId,
            fileId: fid,
            stateVector: Array.from(sv),
          });
          yjsManagerRef.current?.broadcastLocalAwareness(fid);
        }
      });
    },
    [projectId]
  );

  const leaveFileOnSocket = useCallback(
    (socket: Socket, fid: string) => {
      fileJoinAttemptSeqRef.current += 1;
      if (joinedFileOnSocketRef.current === fid) {
        joinedFileOnSocketRef.current = null;
      }
      setSyncedFileIds((prev) => {
        if (!prev.has(fid)) return prev;
        const next = new Set(prev);
        next.delete(fid);
        return next;
      });
      yjsManagerRef.current?.clearRemoteAwareness(fid);
      yjsManagerRef.current?.clearPendingForFile(fid);
      if (socket.connected) {
        socket.emit(SOCKET_EVENTS.FILE_LEAVE, { projectId, fileId: fid });
      }
    },
    [projectId]
  );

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
    const handlePageHide = () => {
      if (socket.connected) {
        const currentFileId = joinedFileOnSocketRef.current || activeFileRef.current;
        if (currentFileId) {
          socket.emit(SOCKET_EVENTS.FILE_LEAVE, { projectId, fileId: currentFileId });
        }
        socket.emit(SOCKET_EVENTS.PROJECT_LEAVE, { projectId });
        socket.disconnect();
      }
    };
    const handlePageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted && !socket.connected && navigator.onLine !== false) {
        setConnectionState('reconnecting');
        socket.connect();
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    const socket = createWorkspaceSocket();
    socketRef.current = socket;

    const joinActiveFile = (fid: string) => joinFileOnSocket(socket, fid);

    socket.on('connect', () => {
      authRetries = 0;
      fileJoinAttemptSeqRef.current += 1;
      projectJoinedRef.current = false;
      joinedFileOnSocketRef.current = null;
      setConnectionState('connected');
      setOfflineQueuedEdits(0);
      socket.emit(
        SOCKET_EVENTS.PROJECT_JOIN,
        { projectId },
        (ack?: SocketAck<{ participants?: PresenceParticipant[]; role?: Role }>) => {
          if (socket !== socketRef.current || !socket.connected) return;
          if (!ack?.ok) {
            if (ack?.code === 'NOT_FOUND') {
              callbacksRef.current.onAccessRevoked?.();
              socket.disconnect();
            }
            return;
          }
          projectJoinedRef.current = true;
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
      fileJoinAttemptSeqRef.current += 1;
      projectJoinedRef.current = false;
      joinedFileOnSocketRef.current = null;
      setSyncedFileIds(new Set());
      yjsManagerRef.current?.clearAllRemoteAwareness();
      yjsManagerRef.current?.clearAllPending();
      setConnectionState(navigator.onLine !== false ? 'reconnecting' : 'offline');
      setParticipants([]);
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
      setConnectionState(navigator.onLine !== false ? 'unavailable' : 'offline');
    });

    socket.io.on('reconnect_attempt', () => {
      setConnectionState('reconnecting');
    });

    socket.io.on('reconnect_failed', () => {
      setConnectionState(navigator.onLine !== false ? 'unavailable' : 'offline');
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
        fileJoinAttemptSeqRef.current += 1;
        projectJoinedRef.current = false;
        joinedFileOnSocketRef.current = null;
        setSyncedFileIds(new Set());
        setParticipants([]);
        yjsManagerRef.current?.destroyAll();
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

    socket.on(SOCKET_EVENTS.GIT_CHANGED, (payload?: { reason?: string }) => {
      void qc.invalidateQueries({ queryKey: queryKeys.gitInfo(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.gitStatus(projectId) });
      void qc.invalidateQueries({ queryKey: ['project', projectId, 'git', 'log'] });
      void qc.invalidateQueries({ queryKey: queryKeys.gitBranches(projectId) });
      if (
        payload?.reason === 'checkout' ||
        payload?.reason === 'pull' ||
        payload?.reason === 'discard' ||
        payload?.reason === 'clone'
      ) {
        void qc.invalidateQueries({ queryKey: queryKeys.tree(projectId) });
      }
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

    const applyYjsBytes = (
      payload: { fileId: string; update: ArrayBuffer | number[] },
      origin: 'sync' | 'remote' = 'remote'
    ) => {
      if (!payload?.fileId || !payload?.update) return;
      const bytes =
        payload.update instanceof ArrayBuffer
          ? new Uint8Array(payload.update)
          : new Uint8Array(payload.update);
      yjsManagerRef.current?.applyRemoteUpdate(payload.fileId, bytes, origin);
    };

    socket.on(SOCKET_EVENTS.YJS_SYNC, (payload) => {
      if (!payload?.fileId || payload.fileId !== activeFileRef.current) return;
      applyYjsBytes(payload, 'sync');
      setSyncedFileIds((prev) => new Set(prev).add(payload.fileId));
    });
    socket.on(SOCKET_EVENTS.YJS_SYNC_STEP2, (payload) => {
      if (!payload?.fileId || payload.fileId !== activeFileRef.current) return;
      applyYjsBytes(payload, 'remote');
    });
    socket.on(SOCKET_EVENTS.YJS_UPDATE, (payload: {
      fileId: string;
      update: ArrayBuffer | number[];
      userId?: string;
      userName?: string;
    }) => {
      if (!payload?.fileId) return;
      const isCurrentOrLoaded =
        payload.fileId === activeFileRef.current ||
        Boolean(yjsManagerRef.current?.getDocIfLoaded(payload.fileId));
      if (!isCurrentOrLoaded) return;
      applyYjsBytes(payload, 'remote');
      if (payload?.userId && payload.userId !== user.id && payload.fileId === activeFileRef.current) {
        setLastRemoteEdit({
          fileId: payload.fileId,
          userId: payload.userId,
          userName: payload.userName || 'Collaborator',
        });
      }
    });

    socket.on(
      SOCKET_EVENTS.YJS_SYNC_STEP1,
      (payload: { fileId: string; stateVector?: ArrayBuffer | number[] }) => {
        if (!payload?.fileId || payload.fileId !== activeFileRef.current || !canEditRef.current) {
          return;
        }
        const entry = yjsManagerRef.current?.getDocIfLoaded(payload.fileId);
        if (!entry) return;
        const sv = payload.stateVector
          ? payload.stateVector instanceof ArrayBuffer
            ? new Uint8Array(payload.stateVector)
            : new Uint8Array(payload.stateVector)
          : undefined;
        const diff = Y.encodeStateAsUpdate(entry.doc, sv);
        if (diff.length > 2) {
          socket.emit(SOCKET_EVENTS.YJS_SYNC_STEP2, {
            projectId,
            fileId: payload.fileId,
            update: Array.from(diff),
          });
        }
      }
    );

    socket.on(SOCKET_EVENTS.FILE_SAVED, (payload: FileSavedPayload) => {
      if (!payload?.fileId) return;
      callbacksRef.current.onFileSaved?.(payload);
    });

    socket.on(
      SOCKET_EVENTS.AWARENESS_UPDATE,
      (payload: { fileId: string; update: ArrayBuffer | number[] }) => {
        if (!payload?.fileId || !payload?.update || payload.fileId !== activeFileRef.current) return;
        const bytes =
          payload.update instanceof ArrayBuffer
            ? new Uint8Array(payload.update)
            : new Uint8Array(payload.update);
        yjsManagerRef.current?.applyRemoteAwareness(payload.fileId, bytes);
      }
    );

    socket.on(SOCKET_EVENTS.FILE_AWARENESS_REQUEST, (payload: { fileId?: string }) => {
      if (
        payload?.fileId &&
        payload.fileId === activeFileRef.current &&
        joinedFileOnSocketRef.current === payload.fileId
      ) {
        yjsManagerRef.current?.broadcastLocalAwareness(payload.fileId);
      }
    });

    setConnectionState(navigator.onLine !== false ? 'connecting' : 'offline');
    if (navigator.onLine !== false) {
      socket.connect();
    }

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      fileJoinAttemptSeqRef.current += 1;
      projectJoinedRef.current = false;
      joinedFileOnSocketRef.current = null;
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

  // Join / leave file rooms when activeFileId or connectionState changes
  useEffect(() => {
    const socket = socketRef.current;
    if (
      !socket ||
      !socket.connected ||
      !projectJoinedRef.current ||
      connectionState !== 'connected' ||
      !activeFileId
    ) {
      return;
    }

    joinFileOnSocket(socket, activeFileId);
    return () => {
      leaveFileOnSocket(socket, activeFileId);
    };
  }, [projectId, activeFileId, connectionState, joinFileOnSocket, leaveFileOnSocket]);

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
    syncedFileIds,
    lastRemoteEdit,
    offlineQueuedEdits,
    markLocalTreeMutation,
    recordOfflineEdit,
    clearOfflineEdits,
    reconnectNow,
  };
}
