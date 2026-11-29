import { apiClient } from './client';

export interface GitHeadCommit {
  hash: string;
  message: string;
  author: string;
  timestamp: string;
}

export interface ApiGitRepoInfo {
  initialized: boolean;
  branch: string | null;
  remote: string | null;
  hasToken?: boolean;
  skippedPaths?: string[];
  lastFetchAt?: string | null;
  headCommit: GitHeadCommit | null;
}

export type GitFileBadgeCode = 'M' | 'A' | 'D' | 'U';

export interface ApiGitStatus {
  clean: boolean;
  branch: string;
  staged: string[];
  modified: string[];
  untracked: string[];
  deleted: string[];
}

export interface ApiGitLogEntry {
  sha: string;
  message: string;
  author: {
    name: string;
    email: string;
  };
  committedAt: string;
  parents: string[];
  files?: string[];
}

export interface ApiGitBranchEntry {
  name: string;
  sha: string | null;
  current: boolean;
}

export interface ApiGitDiffResult {
  path: string;
  language: string;
  original: string;
  modified: string;
}

export const gitApi = {
  getRepoInfo: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<ApiGitRepoInfo>(`/projects/${projectId}/git`, { signal }),

  initRepo: (projectId: string, defaultBranch = 'main') =>
    apiClient.post<{ repository: ApiGitRepoInfo }>(`/projects/${projectId}/git/init`, {
      defaultBranch,
    }),

  setRemote: (
    projectId: string,
    input: { url: string; token?: string | null; removeToken?: boolean; name?: string }
  ) =>
    apiClient.put<{ remote: { name: string; url: string; hasToken: boolean } }>(
      `/projects/${projectId}/git/remote`,
      input
    ),

  cloneRepo: (projectId: string, input: { url: string; token?: string; branch?: string }) =>
    apiClient.post<{
      repository: {
        initialized: boolean;
        branch: string;
        remote: string;
        filesCloned: number;
        skippedPaths?: string[];
      };
    }>(`/projects/${projectId}/git/clone`, input),

  getStatus: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<{ status: ApiGitStatus; fileStatuses?: Record<string, GitFileBadgeCode> }>(
      `/projects/${projectId}/git/status`,
      { signal }
    ),

  stage: (projectId: string, paths: string[]) =>
    apiClient.post<{ staged: number }>(`/projects/${projectId}/git/stage`, { paths }),

  unstage: (projectId: string, paths: string[]) =>
    apiClient.post<{ unstaged: number }>(`/projects/${projectId}/git/unstage`, { paths }),

  discard: (projectId: string, paths: string[]) =>
    apiClient.post<{ discarded: number }>(`/projects/${projectId}/git/discard`, { paths }),

  commit: (projectId: string, message: string) =>
    apiClient.post<{
      commit: {
        sha: string;
        message: string;
        author: { userId?: string; name: string; email: string };
        committedAt: string;
      };
    }>(`/projects/${projectId}/git/commit`, { message }),

  getLog: (projectId: string, branch?: string, page = 1, limit = 20, signal?: AbortSignal) =>
    apiClient.get<{ items: ApiGitLogEntry[]; page: number; limit: number; total: number }>(
      `/projects/${projectId}/git/log`,
      { query: { branch, page, limit }, signal }
    ),

  getDiff: (
    projectId: string,
    params: { path: string; staged?: boolean; commit?: string },
    signal?: AbortSignal
  ) =>
    apiClient.get<ApiGitDiffResult>(`/projects/${projectId}/git/diff`, {
      query: { path: params.path, staged: params.staged, commit: params.commit },
      signal,
    }),

  getBranches: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<{ current: string; branches: ApiGitBranchEntry[] }>(
      `/projects/${projectId}/git/branches`,
      { signal }
    ),

  createBranch: (
    projectId: string,
    input: { name: string; from?: string; checkout?: boolean }
  ) =>
    apiClient.post<{ branch: { name: string; sha: string | null } }>(
      `/projects/${projectId}/git/branches`,
      input
    ),

  checkoutBranch: (projectId: string, input: { branch: string; force?: boolean }) =>
    apiClient.post<{ branch: string; changedFiles: number }>(
      `/projects/${projectId}/git/checkout`,
      input
    ),

  deleteBranch: (projectId: string, name: string) =>
    apiClient.delete<void>(`/projects/${projectId}/git/branches/${encodeURIComponent(name)}`),

  pull: (projectId: string, branch?: string) =>
    apiClient.post<{ result: unknown }>(`/projects/${projectId}/git/pull`, branch ? { branch } : {}),

  push: (projectId: string, branch?: string) =>
    apiClient.post<{ pushed: boolean; ref: string }>(
      `/projects/${projectId}/git/push`,
      branch ? { branch } : {}
    ),
};
