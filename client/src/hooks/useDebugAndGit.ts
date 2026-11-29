import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { debugApi, type DebugBreakpoint } from '../api/debug.api';
import { gitApi } from '../api/git.api';
import { queryKeys } from '../lib/queryClient';

export function useActiveDebugSessionQuery(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.debugActive(projectId ?? ''),
    queryFn: ({ signal }) => debugApi.getActiveSession(projectId!, signal),
    enabled: Boolean(projectId) && enabled,
  });
}

export function useBreakpointsQuery(
  projectId: string | undefined,
  fileId: string | null,
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.breakpoints(projectId ?? '', fileId ?? ''),
    queryFn: ({ signal }) => debugApi.getBreakpoints(projectId!, fileId!, signal),
    enabled: Boolean(projectId && fileId) && enabled,
  });
}

export function useDebugMutations(projectId: string) {
  const qc = useQueryClient();

  const startSession = useMutation({
    mutationFn: ({
      fileId,
      breakpoints,
    }: {
      fileId: string;
      breakpoints?: Array<number | DebugBreakpoint>;
    }) => debugApi.startSession(projectId, fileId, breakpoints),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.debugActive(projectId) });
    },
  });

  const stopSession = useMutation({
    mutationFn: (sessionId: string) => debugApi.stopSession(projectId, sessionId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.debugActive(projectId) });
    },
  });

  const replaceBreakpoints = useMutation({
    mutationFn: ({
      fileId,
      breakpoints,
    }: {
      fileId: string;
      breakpoints: Array<number | DebugBreakpoint>;
    }) => debugApi.replaceBreakpoints(projectId, fileId, breakpoints),
    onSuccess: (_data, { fileId }) => {
      void qc.invalidateQueries({ queryKey: queryKeys.breakpoints(projectId, fileId) });
      void qc.invalidateQueries({ queryKey: queryKeys.debugActive(projectId) });
    },
  });

  return { startSession, stopSession, replaceBreakpoints };
}

export function useGitRepoQuery(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.gitInfo(projectId ?? ''),
    queryFn: ({ signal }) => gitApi.getRepoInfo(projectId!, signal),
    enabled: Boolean(projectId) && enabled,
  });
}

export function useGitStatusQuery(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.gitStatus(projectId ?? ''),
    queryFn: ({ signal }) => gitApi.getStatus(projectId!, signal),
    enabled: Boolean(projectId) && enabled,
  });
}

export function useGitLogQuery(
  projectId: string | undefined,
  branch?: string,
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.gitLog(projectId ?? '', branch),
    queryFn: ({ signal }) => gitApi.getLog(projectId!, branch, 1, 20, signal),
    enabled: Boolean(projectId) && enabled,
  });
}

export function useGitBranchesQuery(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.gitBranches(projectId ?? ''),
    queryFn: ({ signal }) => gitApi.getBranches(projectId!, signal),
    enabled: Boolean(projectId) && enabled,
  });
}

export function useGitMutations(projectId: string) {
  const qc = useQueryClient();

  const invalidateGit = () => {
    void qc.invalidateQueries({ queryKey: queryKeys.gitInfo(projectId) });
    void qc.invalidateQueries({ queryKey: queryKeys.gitStatus(projectId) });
    void qc.invalidateQueries({ queryKey: ['project', projectId, 'git', 'log'] });
    void qc.invalidateQueries({ queryKey: queryKeys.gitBranches(projectId) });
    void qc.invalidateQueries({ queryKey: queryKeys.tree(projectId) });
  };

  const initRepo = useMutation({
    mutationFn: (defaultBranch?: string) => gitApi.initRepo(projectId, defaultBranch),
    onSuccess: invalidateGit,
  });

  const setRemote = useMutation({
    mutationFn: (input: {
      url: string;
      token?: string | null;
      removeToken?: boolean;
      name?: string;
    }) => gitApi.setRemote(projectId, input),
    onSuccess: invalidateGit,
  });

  const cloneRepo = useMutation({
    mutationFn: (input: { url: string; token?: string; branch?: string }) =>
      gitApi.cloneRepo(projectId, input),
    onSuccess: invalidateGit,
  });

  const stagePaths = useMutation({
    mutationFn: (paths: string[]) => gitApi.stage(projectId, paths),
    onSuccess: invalidateGit,
  });

  const unstagePaths = useMutation({
    mutationFn: (paths: string[]) => gitApi.unstage(projectId, paths),
    onSuccess: invalidateGit,
  });

  const discardPaths = useMutation({
    mutationFn: (paths: string[]) => gitApi.discard(projectId, paths),
    onSuccess: invalidateGit,
  });

  const commit = useMutation({
    mutationFn: (message: string) => gitApi.commit(projectId, message),
    onSuccess: invalidateGit,
  });

  const createBranch = useMutation({
    mutationFn: (input: { name: string; from?: string; checkout?: boolean }) =>
      gitApi.createBranch(projectId, input),
    onSuccess: invalidateGit,
  });

  const checkoutBranch = useMutation({
    mutationFn: (input: { branch: string; force?: boolean }) =>
      gitApi.checkoutBranch(projectId, input),
    onSuccess: invalidateGit,
  });

  const deleteBranch = useMutation({
    mutationFn: (name: string) => gitApi.deleteBranch(projectId, name),
    onSuccess: invalidateGit,
  });

  const pull = useMutation({
    mutationFn: (branch?: string) => gitApi.pull(projectId, branch),
    onSuccess: invalidateGit,
  });

  const push = useMutation({
    mutationFn: (branch?: string) => gitApi.push(projectId, branch),
    onSuccess: invalidateGit,
  });

  return {
    initRepo,
    setRemote,
    cloneRepo,
    stagePaths,
    unstagePaths,
    discardPaths,
    commit,
    createBranch,
    checkoutBranch,
    deleteBranch,
    pull,
    push,
  };
}
