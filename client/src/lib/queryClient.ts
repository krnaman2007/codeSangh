import { QueryClient } from '@tanstack/react-query';
import { ApiClientError } from '../api/errors';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: (failureCount, error) => {
        if (error instanceof ApiClientError) {
          if (error.status === 401 || error.status === 403 || error.status === 404 || error.status === 422) {
            return false;
          }
        }
        return failureCount < 1;
      },
    },
    mutations: {
      retry: false,
    },
  },
});

export const queryKeys = {
  me: ['auth', 'me'] as const,
  languages: ['languages'] as const,
  projects: (search?: string) => ['projects', search ?? ''] as const,
  project: (projectId: string) => ['project', projectId] as const,
  tree: (projectId: string) => ['project', projectId, 'tree'] as const,
  file: (projectId: string, fileId: string) => ['project', projectId, 'file', fileId] as const,
  collaborators: (projectId: string) => ['project', projectId, 'collaborators'] as const,
  executions: (
    projectId: string,
    offset = 0,
    limit = 50,
    filters?: { fileId?: string; status?: string; range?: string }
  ) =>
    [
      'project',
      projectId,
      'executions',
      offset,
      limit,
      filters?.fileId ?? '',
      filters?.status ?? '',
      filters?.range ?? '',
    ] as const,
  execution: (projectId: string, executionId: string) =>
    ['project', projectId, 'execution', executionId] as const,
  debugActive: (projectId: string) => ['project', projectId, 'debug', 'active'] as const,
  breakpoints: (projectId: string, fileId: string) =>
    ['project', projectId, 'file', fileId, 'breakpoints'] as const,
  gitInfo: (projectId: string) => ['project', projectId, 'git'] as const,
  gitStatus: (projectId: string) => ['project', projectId, 'git', 'status'] as const,
  gitLog: (projectId: string, branch?: string) =>
    ['project', projectId, 'git', 'log', branch ?? ''] as const,
  gitBranches: (projectId: string) => ['project', projectId, 'git', 'branches'] as const,
  envRuntimes: ['environments', 'runtimes'] as const,
  environment: (projectId: string) => ['project', projectId, 'environment'] as const,
  envBuildLog: (projectId: string) => ['project', projectId, 'environment', 'build-log'] as const,
  aiConversations: (projectId: string) => ['project', projectId, 'ai', 'conversations'] as const,
};
