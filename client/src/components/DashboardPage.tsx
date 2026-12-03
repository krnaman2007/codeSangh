import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiClientError } from '../api/errors';
import type { DashboardProjectsResponse } from '../api/types';
import { useDashboardRealtime } from '../hooks/useDashboardRealtime';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import {
  useCreateProjectMutation,
  useDeleteProjectMutation,
  useLeaveProjectMutation,
  useProjectsQuery,
  useRenameProjectMutation,
} from '../hooks/useProjects';
import { getInitials, useAuth } from '../state/authStore';
import { useUiStore } from '../state/uiStore';
import { buildWorkspaceModuleUrl } from '../utils/workspaceModules';
import { AccountSettingsDialog } from './AccountSettingsDialog';
import { Dashboard, type DashboardProjectItem } from './Dashboard';

function normalizeProjectsResponse(
  data: DashboardProjectsResponse | undefined,
  currentUserName: string
): DashboardProjectItem[] {
  if (!data) return [];

  const owned: DashboardProjectItem[] = data.owned.map((p) => ({
    id: p.id,
    name: p.name,
    role: 'owner',
    ownerName: currentUserName,
    updatedAt: p.updatedAt,
    fileCount: p.fileCount,
    folderCount: p.folderCount,
    collaboratorCount: p.collaboratorCount,
  }));

  const shared: DashboardProjectItem[] = data.shared.map((p) => ({
    id: p.id,
    name: p.name,
    role: p.role,
    ownerName: p.owner.name,
    updatedAt: p.updatedAt,
  }));

  return [...owned, ...shared];
}

export function DashboardPage() {
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const { pushToast } = useUiStore();
  const [searchQuery, setSearchQuery] = useState('');
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false);
  const debouncedSearch = useDebouncedValue(searchQuery, 250);

  useDashboardRealtime(Boolean(user?.id));

  const projectsQuery = useProjectsQuery(debouncedSearch);
  const allProjectsQuery = useProjectsQuery('');
  const createMutation = useCreateProjectMutation();
  const renameMutation = useRenameProjectMutation();
  const deleteMutation = useDeleteProjectMutation();
  const leaveMutation = useLeaveProjectMutation();

  const normalizedProjects = useMemo<DashboardProjectItem[]>(
    () => normalizeProjectsResponse(projectsQuery.data, user?.name ?? 'You'),
    [projectsQuery.data, user?.name]
  );

  const allNormalizedProjects = useMemo<DashboardProjectItem[]>(
    () => normalizeProjectsResponse(allProjectsQuery.data, user?.name ?? 'You'),
    [allProjectsQuery.data, user?.name]
  );

  const errorMessage =
    projectsQuery.error instanceof ApiClientError
      ? projectsQuery.error.userMessage
      : projectsQuery.error
      ? 'Unable to load your projects.'
      : null;

  const account = {
    id: user?.id ?? '',
    name: user?.name ?? 'Developer',
    email: user?.email ?? '',
    initials: getInitials(user?.name ?? 'CodeSangh'),
    avatarColor: user?.avatarColor,
  };

  const handleSignOut = () => {
    void logout().then((res) => {
      if (res.serverRevoked) {
        pushToast('Signed out', 'info');
      } else {
        pushToast(
          'Signed out locally',
          'error',
          res.error || 'Server session revocation failed; retry when online.'
        );
      }
      navigate('/', { replace: true });
    });
  };

  return (
    <>
      <Dashboard
        user={account}
        projects={normalizedProjects}
        allProjects={allNormalizedProjects}
        isLoadingAllProjects={allProjectsQuery.isLoading}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        isLoading={projectsQuery.isLoading}
        isFetching={projectsQuery.isFetching}
        errorMessage={errorMessage}
        onRetry={() => void projectsQuery.refetch()}
        onOpenProject={(projectId) => navigate(`/project/${projectId}`)}
        onOpenProjectModule={(projectId, moduleId) =>
          navigate(buildWorkspaceModuleUrl(projectId, moduleId))
        }
        onCreateProject={async (name) => {
          try {
            const res = await createMutation.mutateAsync(name);
            pushToast(`Created project "${res.project.name}"`, 'success');
            return {};
          } catch (err) {
            const msg =
              err instanceof ApiClientError ? err.userMessage : 'Could not create project.';
            return { error: msg };
          }
        }}
        onRenameProject={async (projectId, name) => {
          try {
            await renameMutation.mutateAsync({ projectId, name });
            pushToast(`Renamed project to "${name}"`, 'success');
            return {};
          } catch (err) {
            const msg =
              err instanceof ApiClientError ? err.userMessage : 'Could not rename project.';
            return { error: msg };
          }
        }}
        onDeleteProject={async (projectId) => {
          try {
            await deleteMutation.mutateAsync(projectId);
            pushToast('Project deleted', 'info');
            return {};
          } catch (err) {
            const msg =
              err instanceof ApiClientError ? err.userMessage : 'Could not delete project.';
            pushToast('Delete failed', 'error', msg);
            return { error: msg };
          }
        }}
        onLeaveProject={async (projectId) => {
          try {
            await leaveMutation.mutateAsync(projectId);
            pushToast('Left shared project', 'info');
            return {};
          } catch (err) {
            const msg =
              err instanceof ApiClientError ? err.userMessage : 'Could not leave project.';
            pushToast('Leave failed', 'error', msg);
            return { error: msg };
          }
        }}
        onOpenAccountSettings={() => setAccountSettingsOpen(true)}
        onSignOut={handleSignOut}
      />

      <AccountSettingsDialog
        open={accountSettingsOpen}
        onClose={() => setAccountSettingsOpen(false)}
        onSignOut={handleSignOut}
      />
    </>
  );
}
