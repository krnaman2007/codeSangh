import { useState, type FormEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Download,
  GitBranch,
  GitCommitHorizontal,
  Link2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { gitApi, type ApiGitDiffResult } from '../../api/git.api';
import { ApiClientError } from '../../api/errors';
import {
  useGitBranchesQuery,
  useGitLogQuery,
  useGitMutations,
  useGitRepoQuery,
  useGitStatusQuery,
} from '../../hooks/useDebugAndGit';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { useUiStore } from '../../state/uiStore';
import { Dialog, EmptyState, FormField, GlassButton, Skeleton, StatusChip, TextInput } from '../ui';
import { DiffViewerDialog } from './DiffViewerDialog';

interface GitPanelProps {
  projectId: string;
  permissions: WorkspaceCapabilities;
}

export function GitPanel({ projectId, permissions }: GitPanelProps) {
  const { pushToast } = useUiStore();
  const repoQuery = useGitRepoQuery(projectId);
  const initialized = Boolean(repoQuery.data?.initialized);
  const statusQuery = useGitStatusQuery(projectId, initialized);
  const branchesQuery = useGitBranchesQuery(projectId, initialized);
  const logQuery = useGitLogQuery(projectId, repoQuery.data?.branch ?? undefined, initialized);
  const {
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
  } = useGitMutations(projectId);

  const [commitMessage, setCommitMessage] = useState('');
  const [remoteDialogOpen, setRemoteDialogOpen] = useState(false);
  const [cloneDialogOpen, setCloneDialogOpen] = useState(false);
  const [branchDialogOpen, setBranchDialogOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [remoteToken, setRemoteToken] = useState('');
  const [removeStoredToken, setRemoveStoredToken] = useState(false);
  const [cloneBranch, setCloneBranch] = useState('main');
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [diffResult, setDiffResult] = useState<ApiGitDiffResult | null>(null);
  const [diffContextLabel, setDiffContextLabel] = useState<string | undefined>(undefined);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [confirmDeleteBranch, setConfirmDeleteBranch] = useState<string | null>(null);
  const [expandedCommitSha, setExpandedCommitSha] = useState<string | null>(null);

  const handleInit = async () => {
    if (!permissions.canUseSourceControl) return;
    try {
      await initRepo.mutateAsync('main');
      pushToast('Initialized Git repository', 'success');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Git init failed.';
      pushToast('Git init failed', 'error', msg);
    }
  };

  const handleSaveRemote = async (e: FormEvent) => {
    e.preventDefault();
    setDialogError(null);
    try {
      await setRemote.mutateAsync({
        url: remoteUrl.trim(),
        ...(removeStoredToken
          ? { token: null, removeToken: true }
          : remoteToken.trim()
          ? { token: remoteToken.trim() }
          : {}),
      });
      pushToast('Remote origin configured', 'success');
      setRemoveStoredToken(false);
      setRemoteToken('');
      setRemoteDialogOpen(false);
    } catch (err) {
      setDialogError(err instanceof ApiClientError ? err.userMessage : 'Could not set remote.');
    }
  };

  const handleClone = async (e: FormEvent) => {
    e.preventDefault();
    setDialogError(null);
    try {
      const res = await cloneRepo.mutateAsync({
        url: remoteUrl.trim(),
        token: remoteToken.trim() || undefined,
        branch: cloneBranch.trim() || 'main',
      });
      pushToast(
        'Repository cloned',
        'success',
        `Imported ${res.repository.filesCloned} files on ${res.repository.branch}`
      );
      setCloneDialogOpen(false);
    } catch (err) {
      setDialogError(err instanceof ApiClientError ? err.userMessage : 'Could not clone repository.');
    }
  };

  const handleCommit = async () => {
    const trimmed = commitMessage.trim();
    if (!trimmed || !permissions.canUseSourceControl) return;
    try {
      const res = await commit.mutateAsync(trimmed);
      setCommitMessage('');
      pushToast(`Committed ${res.commit.sha.slice(0, 7)}`, 'success', trimmed);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Commit failed.';
      pushToast('Commit failed', 'error', msg);
    }
  };

  const handleOpenDiff = async (filePath: string, staged?: boolean, commitSha?: string) => {
    try {
      const res = await gitApi.getDiff(projectId, { path: filePath, staged, commit: commitSha });
      setDiffContextLabel(
        commitSha
          ? `Commit ${commitSha.slice(0, 7)} vs parent (${res.language})`
          : staged
          ? `HEAD vs Staged (${res.language})`
          : `HEAD vs Working Tree (${res.language})`
      );
      setDiffResult(res);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not load diff.';
      pushToast('Diff unavailable', 'error', msg);
    }
  };

  const handleConfirmDiscard = async () => {
    if (!confirmDiscardPath || !permissions.canUseSourceControl) return;
    try {
      await discardPaths.mutateAsync([confirmDiscardPath]);
      pushToast(`Discarded changes in ${confirmDiscardPath}`, 'info');
      setConfirmDiscardPath(null);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not discard changes.';
      pushToast('Discard failed', 'error', msg);
    }
  };

  const handleConfirmDeleteBranch = async () => {
    if (!confirmDeleteBranch || !permissions.canUseSourceControl) return;
    try {
      await deleteBranch.mutateAsync(confirmDeleteBranch);
      pushToast(`Deleted branch "${confirmDeleteBranch}"`, 'info');
      setConfirmDeleteBranch(null);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not delete branch.';
      pushToast('Delete branch failed', 'error', msg);
    }
  };

  const handleCreateBranch = async (e: FormEvent) => {
    e.preventDefault();
    setDialogError(null);
    const trimmed = newBranchName.trim();
    if (!trimmed) return;
    try {
      await createBranch.mutateAsync({ name: trimmed, checkout: true });
      pushToast(`Switched to new branch "${trimmed}"`, 'success');
      setNewBranchName('');
      setBranchDialogOpen(false);
    } catch (err) {
      setDialogError(err instanceof ApiClientError ? err.userMessage : 'Could not create branch.');
    }
  };

  const handleCheckout = async (branch: string) => {
    if (!permissions.canUseSourceControl || branch === repoQuery.data?.branch) return;
    try {
      await checkoutBranch.mutateAsync({ branch, force: false });
      pushToast(`Switched to branch "${branch}"`, 'success');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Checkout failed.';
      pushToast('Checkout blocked', 'error', msg);
    }
  };

  const handlePull = async () => {
    if (!permissions.canManageGitRemote) return;
    try {
      const res = await pull.mutateAsync(undefined);
      pushToast('Pull completed', 'success', String(res.result ?? 'Repository updated'));
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Pull failed.';
      pushToast('Pull failed', 'error', msg);
    }
  };

  const handlePush = async () => {
    if (!permissions.canManageGitRemote) return;
    try {
      const res = await push.mutateAsync(undefined);
      pushToast('Pushed to remote', 'success', res.ref);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Push failed.';
      pushToast('Push failed', 'error', msg);
    }
  };

  const status = statusQuery.data?.status;
  const repo = repoQuery.data;
  const branches = branchesQuery.data?.branches ?? [];
  const commits = logQuery.data?.items ?? [];

  const unstagedFiles: Array<{ path: string; code: 'M' | 'U' | 'D' }> = [
    ...(status?.modified ?? []).map((p) => ({ path: p, code: 'M' as const })),
    ...(status?.untracked ?? []).map((p) => ({ path: p, code: 'U' as const })),
    ...(status?.deleted ?? []).map((p) => ({ path: p, code: 'D' as const })),
  ];

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--surface-base)]">
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <GitBranch className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
          <span className="text-[12px] font-semibold text-[var(--text-primary)] truncate">
            Source Control
          </span>
          {repo?.branch && <StatusChip tone="accent">{repo.branch}</StatusChip>}
        </div>

        <button
          type="button"
          onClick={() => {
            void repoQuery.refetch();
            if (initialized) {
              void statusQuery.refetch();
              void branchesQuery.refetch();
              void logQuery.refetch();
            }
          }}
          aria-label="Refresh Git status"
          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4 text-[12px]">
        {repoQuery.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : !initialized ? (
          <EmptyState
            icon={<GitBranch className="w-5 h-5" />}
            title="Repository not initialized"
            description="Initialize a Git repository for this project or clone an existing remote."
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <GlassButton
                  size="sm"
                  variant="primary"
                  disabled={!permissions.canUseSourceControl}
                  loading={initRepo.isPending}
                  title={permissions.denialReason('useSourceControl')}
                  onClick={() => void handleInit()}
                >
                  Initialize Git
                </GlassButton>
                {permissions.canManageGitRemote && (
                  <GlassButton
                    size="sm"
                    variant="glass"
                    onClick={() => {
                      setRemoteUrl('');
                      setRemoteToken('');
                      setDialogError(null);
                      setCloneDialogOpen(true);
                    }}
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Clone Repo</span>
                  </GlassButton>
                )}
              </div>
            }
          />
        ) : (
          <>
            {/* Branch + Remote Controls */}
            <div className="rounded-lg bg-[#08080C] border border-[var(--border-hairline)] p-2.5 space-y-2">
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="Active branch"
                  disabled={!permissions.canUseSourceControl || checkoutBranch.isPending}
                  value={repo?.branch || 'main'}
                  onChange={(e) => void handleCheckout(e.target.value)}
                  className="flex-1 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] px-2 py-1 text-[11px] font-mono text-[var(--text-primary)]"
                >
                  {branches.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                    </option>
                  ))}
                </select>
                {permissions.canUseSourceControl && (
                  <button
                    type="button"
                    onClick={() => {
                      setDialogError(null);
                      setBranchDialogOpen(true);
                    }}
                    title="Create branch"
                    aria-label="Create branch"
                    className="p-1.5 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                )}
                {permissions.canManageGitRemote && repo?.remote && (
                  <>
                    <button
                      type="button"
                      disabled={pull.isPending}
                      onClick={() => void handlePull()}
                      title="Pull from remote"
                      aria-label="Pull from remote"
                      className="p-1.5 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
                    >
                      <ArrowDown className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      disabled={push.isPending}
                      onClick={() => void handlePush()}
                      title="Push to remote"
                      aria-label="Push to remote"
                      className="p-1.5 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                  </>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-hairline)]">
                <p className="font-mono text-[10px] text-[var(--text-muted)] truncate">
                  {repo?.remote || 'No remote configured'}
                  {repo?.hasToken ? ' · token saved' : ''}
                </p>
                {permissions.canManageGitRemote && (
                  <button
                    type="button"
                    onClick={() => {
                      setRemoteUrl(repo?.remote ?? '');
                      setRemoteToken('');
                      setRemoveStoredToken(false);
                      setDialogError(null);
                      setRemoteDialogOpen(true);
                    }}
                    className="inline-flex items-center gap-1 text-[10px] text-[#a5b4fc] hover:underline cursor-pointer shrink-0"
                  >
                    <Link2 className="w-3 h-3" />
                    <span>{repo?.remote ? 'Edit' : 'Remote'}</span>
                  </button>
                )}
              </div>

              {permissions.canUseSourceControl &&
                branches.some((b) => !b.current && !b.name.startsWith('origin/')) && (
                  <div className="flex flex-wrap gap-1 pt-1 border-t border-[var(--border-hairline)]">
                    {branches
                      .filter((b) => !b.current && !b.name.startsWith('origin/'))
                      .map((b) => (
                        <span
                          key={b.name}
                          className="inline-flex items-center gap-1 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                        >
                          <button
                            type="button"
                            onClick={() => void handleCheckout(b.name)}
                            className="hover:text-[var(--text-primary)] cursor-pointer"
                            title={`Switch to ${b.name}`}
                          >
                            {b.name}
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete branch ${b.name}`}
                            title={`Delete branch ${b.name}`}
                            onClick={() => setConfirmDeleteBranch(b.name)}
                            className="text-[var(--text-muted)] hover:text-[#fca5a5] cursor-pointer"
                          >
                            <Trash2 className="w-2.5 h-2.5" />
                          </button>
                        </span>
                      ))}
                  </div>
                )}

              {(repo?.skippedPaths?.length ?? 0) > 0 && (
                <p className="text-[10px] text-[var(--text-muted)] pt-1 border-t border-[var(--border-hairline)]">
                  {repo?.skippedPaths?.length} binary/large file(s) preserved outside DB
                </p>
              )}
            </div>

            {/* Commit Box */}
            <div className="space-y-2">
              <textarea
                rows={2}
                disabled={!permissions.canUseSourceControl}
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder={
                  permissions.canUseSourceControl
                    ? 'Commit message…'
                    : permissions.denialReason('useSourceControl')
                }
                className="w-full rounded-lg bg-[#08080C] border border-[var(--border-hairline)] p-2 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)] resize-none disabled:opacity-50"
              />
              <GlassButton
                size="sm"
                variant="primary"
                className="w-full"
                loading={commit.isPending}
                disabled={
                  !permissions.canUseSourceControl ||
                  !commitMessage.trim() ||
                  (status?.staged.length ?? 0) === 0
                }
                onClick={() => void handleCommit()}
              >
                Commit Staged ({status?.staged.length ?? 0})
              </GlassButton>
            </div>

            {/* Staged Changes */}
            {(status?.staged.length ?? 0) > 0 && (
              <section className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                    Staged ({status?.staged.length})
                  </h3>
                  {permissions.canUseSourceControl && (
                    <button
                      type="button"
                      onClick={() => void unstagePaths.mutateAsync(['.'])}
                      className="text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      Unstage all
                    </button>
                  )}
                </div>
                <ul className="space-y-1 font-mono text-[11px]">
                  {status?.staged.map((f) => (
                    <li
                      key={`s-${f}`}
                      className="flex items-center justify-between gap-1 px-2 py-1 rounded bg-[#08080C] border border-[var(--border-hairline)]"
                    >
                      <button
                        type="button"
                        onClick={() => void handleOpenDiff(f, true)}
                        className="truncate text-left text-[#86efac] hover:underline flex-1 cursor-pointer"
                      >
                        {f}
                      </button>
                      {permissions.canUseSourceControl && (
                        <button
                          type="button"
                          aria-label={`Unstage ${f}`}
                          title="Unstage"
                          onClick={() => void unstagePaths.mutateAsync([f])}
                          className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Working Tree Changes */}
            <section className="space-y-1.5">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                  Changes ({unstagedFiles.length})
                </h3>
                {status?.clean ? (
                  <StatusChip tone="success">Clean</StatusChip>
                ) : (
                  permissions.canUseSourceControl &&
                  unstagedFiles.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void stagePaths.mutateAsync(['.'])}
                      className="text-[10px] text-[#a5b4fc] hover:underline cursor-pointer"
                    >
                      Stage all
                    </button>
                  )
                )}
              </div>

              {unstagedFiles.length > 0 && (
                <ul className="space-y-1 font-mono text-[11px]">
                  {unstagedFiles.map((item) => (
                    <li
                      key={`${item.code}-${item.path}`}
                      className="flex items-center justify-between gap-1 px-2 py-1 rounded bg-[#08080C] border border-[var(--border-hairline)]"
                    >
                      <button
                        type="button"
                        onClick={() => void handleOpenDiff(item.path, false)}
                        className="truncate text-left text-[var(--text-primary)] hover:underline flex-1 cursor-pointer"
                      >
                        {item.path}
                      </button>
                      <span
                        className={`text-[10px] px-1 ${
                          item.code === 'M'
                            ? 'text-[#fde047]'
                            : item.code === 'D'
                            ? 'text-[#fca5a5]'
                            : 'text-[#93c5fd]'
                        }`}
                      >
                        {item.code}
                      </span>
                      {permissions.canUseSourceControl && (
                        <>
                          <button
                            type="button"
                            aria-label={`Stage ${item.path}`}
                            title="Stage"
                            onClick={() => void stagePaths.mutateAsync([item.path])}
                            className="text-[var(--text-muted)] hover:text-[#86efac] cursor-pointer"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Discard ${item.path}`}
                            title="Discard changes"
                            onClick={() => setConfirmDiscardPath(item.path)}
                            className="text-[var(--text-muted)] hover:text-[#fca5a5] cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* Commit History */}
            <section className="space-y-1.5">
              <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                History ({commits.length})
              </h3>
              {commits.length === 0 ? (
                <p className="text-[var(--text-muted)]">No commits yet.</p>
              ) : (
                <ul className="space-y-1.5">
                  {commits.slice(0, 15).map((c) => {
                    const isExpanded = expandedCommitSha === c.sha;
                    const changedFiles = c.files ?? [];
                    return (
                      <li
                        key={c.sha}
                        className="rounded bg-[#08080C] border border-[var(--border-hairline)] px-2.5 py-1.5"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedCommitSha((prev) => (prev === c.sha ? null : c.sha))
                          }
                          aria-expanded={isExpanded}
                          className="w-full text-left flex items-start gap-1.5 cursor-pointer"
                        >
                          {changedFiles.length > 0 ? (
                            isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5" />
                            )
                          ) : (
                            <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5" />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="text-[11px] text-[var(--text-primary)] truncate">
                              {c.message}
                            </p>
                            <p className="text-[10px] font-mono text-[var(--text-muted)]">
                              {c.sha.slice(0, 7)} · {c.author.name}
                            </p>
                          </div>
                        </button>
                        {isExpanded && changedFiles.length > 0 && (
                          <ul className="mt-1.5 pl-4 space-y-1 border-t border-[var(--border-hairline)] pt-1.5">
                            {changedFiles.map((filePath) => (
                              <li key={`${c.sha}-${filePath}`}>
                                <button
                                  type="button"
                                  onClick={() => void handleOpenDiff(filePath, undefined, c.sha)}
                                  className="text-[10px] font-mono text-[#a5b4fc] hover:underline truncate block w-full text-left cursor-pointer"
                                >
                                  {filePath}
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </>
        )}
      </div>

      {/* Monaco Diff Viewer Dialog */}
      <DiffViewerDialog
        diff={diffResult}
        contextLabel={diffContextLabel}
        onClose={() => {
          setDiffResult(null);
          setDiffContextLabel(undefined);
        }}
      />

      {/* Discard Changes Confirmation Dialog */}
      <Dialog
        open={Boolean(confirmDiscardPath)}
        onClose={() => setConfirmDiscardPath(null)}
        title="Discard Uncommitted Changes"
        description={`Restore "${confirmDiscardPath ?? ''}" back to HEAD? Unsaved working-tree edits will be lost.`}
        maxWidthClass="max-w-[400px]"
      >
        <div className="flex justify-end gap-2">
          <GlassButton variant="ghost" onClick={() => setConfirmDiscardPath(null)}>
            Cancel
          </GlassButton>
          <GlassButton
            variant="danger"
            loading={discardPaths.isPending}
            onClick={() => void handleConfirmDiscard()}
          >
            Discard Changes
          </GlassButton>
        </div>
      </Dialog>

      {/* Delete Branch Confirmation Dialog */}
      <Dialog
        open={Boolean(confirmDeleteBranch)}
        onClose={() => setConfirmDeleteBranch(null)}
        title="Delete Local Branch"
        description={`Delete branch "${confirmDeleteBranch ?? ''}"? Unmerged commits on that branch will no longer have a branch ref.`}
        maxWidthClass="max-w-[400px]"
      >
        <div className="flex justify-end gap-2">
          <GlassButton variant="ghost" onClick={() => setConfirmDeleteBranch(null)}>
            Cancel
          </GlassButton>
          <GlassButton
            variant="danger"
            loading={deleteBranch.isPending}
            onClick={() => void handleConfirmDeleteBranch()}
          >
            Delete Branch
          </GlassButton>
        </div>
      </Dialog>

      {/* Create Branch Dialog */}
      <Dialog
        open={branchDialogOpen}
        onClose={() => setBranchDialogOpen(false)}
        title="Create Branch"
        description="Branch names may use letters, numbers, dots, underscores, and slashes."
        maxWidthClass="max-w-[400px]"
      >
        <form onSubmit={handleCreateBranch} className="space-y-4">
          <FormField id="git-new-branch" label="Branch Name" required error={dialogError}>
            <TextInput
              id="git-new-branch"
              type="text"
              autoFocus
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              placeholder="feature/auth"
              className="font-mono"
            />
          </FormField>
          <div className="flex justify-end gap-2">
            <GlassButton variant="ghost" onClick={() => setBranchDialogOpen(false)}>
              Cancel
            </GlassButton>
            <GlassButton type="submit" variant="primary" loading={createBranch.isPending}>
              Create &amp; Checkout
            </GlassButton>
          </div>
        </form>
      </Dialog>

      {/* Owner-only Set Remote Dialog */}
      <Dialog
        open={remoteDialogOpen}
        onClose={() => setRemoteDialogOpen(false)}
        title="Configure Git Remote"
        description="Owner-only setting. HTTPS remote URL and optional personal access token."
        maxWidthClass="max-w-[420px]"
      >
        <form onSubmit={handleSaveRemote} className="space-y-4">
          <FormField id="git-remote-url" label="Remote URL" required error={dialogError}>
            <TextInput
              id="git-remote-url"
              type="url"
              autoFocus
              value={remoteUrl}
              onChange={(e) => setRemoteUrl(e.target.value)}
              placeholder="https://github.com/org/repo.git"
              className="font-mono"
            />
          </FormField>
          <FormField
            id="git-remote-token"
            label={
              repo?.hasToken
                ? 'Replace Access Token (encrypted token saved)'
                : 'Access Token (optional)'
            }
          >
            <TextInput
              id="git-remote-token"
              type="password"
              disabled={removeStoredToken}
              value={remoteToken}
              onChange={(e) => setRemoteToken(e.target.value)}
              placeholder={repo?.hasToken ? 'Enter new token to replace…' : 'ghp_...'}
              className="font-mono"
            />
          </FormField>
          {repo?.hasToken && (
            <label className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={removeStoredToken}
                onChange={(e) => setRemoveStoredToken(e.target.checked)}
              />
              <span>Remove saved access token</span>
            </label>
          )}
          <div className="flex justify-end gap-2">
            <GlassButton variant="ghost" onClick={() => setRemoteDialogOpen(false)}>
              Cancel
            </GlassButton>
            <GlassButton type="submit" variant="primary" loading={setRemote.isPending}>
              Save Remote
            </GlassButton>
          </div>
        </form>
      </Dialog>

      {/* Owner-only Clone Repo Dialog */}
      <Dialog
        open={cloneDialogOpen}
        onClose={() => setCloneDialogOpen(false)}
        title="Clone Git Repository"
        description="Import an existing repository into this CodeSangh workspace."
        maxWidthClass="max-w-[420px]"
      >
        <form onSubmit={handleClone} className="space-y-4">
          <FormField id="git-clone-url" label="Repository URL" required error={dialogError}>
            <TextInput
              id="git-clone-url"
              type="url"
              autoFocus
              value={remoteUrl}
              onChange={(e) => setRemoteUrl(e.target.value)}
              placeholder="https://github.com/org/repo.git"
              className="font-mono"
            />
          </FormField>
          <FormField id="git-clone-branch" label="Branch">
            <TextInput
              id="git-clone-branch"
              type="text"
              value={cloneBranch}
              onChange={(e) => setCloneBranch(e.target.value)}
              className="font-mono"
            />
          </FormField>
          <FormField id="git-clone-token" label="Access Token (optional)">
            <TextInput
              id="git-clone-token"
              type="password"
              value={remoteToken}
              onChange={(e) => setRemoteToken(e.target.value)}
              placeholder="ghp_..."
              className="font-mono"
            />
          </FormField>
          <div className="flex justify-end gap-2">
            <GlassButton variant="ghost" onClick={() => setCloneDialogOpen(false)}>
              Cancel
            </GlassButton>
            <GlassButton type="submit" variant="primary" loading={cloneRepo.isPending}>
              Clone Repository
            </GlassButton>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
