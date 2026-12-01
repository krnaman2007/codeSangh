import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getAccessToken } from '../api/client';
import {
  SOCKET_EVENTS,
  createWorkspaceSocket,
  isSocketAuthError,
  refreshSocketAuth,
  type AccessChangedPayload,
  type ProjectDeletedPayload,
  type ProjectRenamedPayload,
} from '../realtime/socketClient';
import { useAuth } from '../state/authStore';
import { useUiStore } from '../state/uiStore';

/**
 * Listens for user-scoped dashboard notifications (`access:changed`, `project:created`,
 * `project:renamed`, `project:deleted`, `collab:changed`) so shared projects and role updates
 * reflect automatically without manual refresh.
 */
export function useDashboardRealtime(enabled = true) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const { pushToast } = useUiStore();
  const pushToastRef = useRef(pushToast);
  pushToastRef.current = pushToast;

  useEffect(() => {
    if (!enabled || !user?.id || !getAccessToken()) return;
    if (typeof window === 'undefined' || !window.navigator?.onLine) return;

    let authRetries = 0;
    let hasConnectedOnce = false;
    const socket = createWorkspaceSocket();

    socket.on('connect', () => {
      authRetries = 0;
      if (hasConnectedOnce) {
        void qc.invalidateQueries({ queryKey: ['projects'] });
      }
      hasConnectedOnce = true;
    });

    socket.on('connect_error', async (err) => {
      if (isSocketAuthError(err)) {
        if (authRetries < 2) {
          authRetries += 1;
          const refreshed = await refreshSocketAuth(socket);
          if (refreshed) {
            socket.connect();
            return;
          }
        }
        socket.disconnect();
      }
      // For transient network / Wi-Fi / hotspot interruptions, let Socket.IO keep retrying
    });

    socket.on(SOCKET_EVENTS.ACCESS_CHANGED, (payload: AccessChangedPayload) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      const label = payload.projectName ? `"${payload.projectName}"` : 'a shared project';
      if (payload.role === null) {
        pushToastRef.current(`Access removed from ${label}`, 'info');
      } else {
        pushToastRef.current(`Access updated on ${label}`, 'info', `Role: ${payload.role}`);
      }
    });

    socket.on(SOCKET_EVENTS.PROJECT_CREATED, () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
    });

    socket.on(SOCKET_EVENTS.PROJECT_RENAMED, (payload: ProjectRenamedPayload) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      if (payload?.projectId) {
        void qc.invalidateQueries({ queryKey: ['project', payload.projectId] });
      }
    });

    socket.on(SOCKET_EVENTS.PROJECT_DELETED, (payload: ProjectDeletedPayload) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      if (payload?.name) {
        pushToastRef.current(`Project "${payload.name}" was deleted`, 'info');
      }
    });

    socket.on(SOCKET_EVENTS.COLLAB_CHANGED, () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
    });

    socket.connect();

    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [enabled, user?.id, qc]);
}
