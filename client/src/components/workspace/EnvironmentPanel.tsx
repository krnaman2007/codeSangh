import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Container,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  Trash2,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  environmentApi,
  type EnvironmentDependency,
} from '../../api/environment.api';
import { ApiClientError } from '../../api/errors';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { queryKeys } from '../../lib/queryClient';
import { useUiStore } from '../../state/uiStore';
import type { FileNode, SupportedLanguage } from '../../types/devsync';
import { deriveProjectLanguages, getLanguageMeta } from '../../utils/fileTree';
import {
  Dialog,
  EmptyState,
  FormField,
  GlassButton,
  Skeleton,
  StatusChip,
  TextInput,
  Tooltip,
} from '../ui';

interface EnvironmentPanelProps {
  projectId: string;
  nodes: FileNode[];
  permissions: WorkspaceCapabilities;
}

const SECRET_KEY_PATTERN = /(TOKEN|SECRET|PASSWORD|KEY)/i;

export function EnvironmentPanel({ projectId, nodes, permissions }: EnvironmentPanelProps) {
  const { pushToast } = useUiStore();
  const qc = useQueryClient();
  const detectedLangs = useMemo(() => deriveProjectLanguages(nodes), [nodes]);

  const runtimesQuery = useQuery({
    queryKey: queryKeys.envRuntimes,
    queryFn: ({ signal }) => environmentApi.getRuntimes(signal),
  });

  const envQuery = useQuery({
    queryKey: queryKeys.environment(projectId),
    queryFn: ({ signal }) => environmentApi.getEnvironment(projectId, signal),
    enabled: Boolean(projectId),
    refetchInterval: (query) =>
      query.state.data?.environment?.status === 'building' ? 2000 : false,
  });

  const env = envQuery.data?.environment;
  const isBuilding = env?.status === 'building';

  const buildLogQuery = useQuery({
    queryKey: queryKeys.envBuildLog(projectId),
    queryFn: ({ signal }) => environmentApi.getBuildLog(projectId, signal),
    enabled: Boolean(projectId && env?.configured),
    refetchInterval: isBuilding ? 2000 : false,
  });

  const saveEnvMutation = useMutation({
    mutationFn: (payload: Parameters<typeof environmentApi.saveEnvironment>[1]) =>
      environmentApi.saveEnvironment(projectId, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.environment(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.envBuildLog(projectId) });
    },
  });

  const rebuildMutation = useMutation({
    mutationFn: () => environmentApi.rebuildEnvironment(projectId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.environment(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.envBuildLog(projectId) });
    },
  });

  const resetMutation = useMutation({
    mutationFn: () => environmentApi.resetEnvironment(projectId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.environment(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.envBuildLog(projectId) });
    },
  });

const EXTRA_RUNTIME_APT: Record<string, { label: string; packages: string[]; marker: string }> = {
  python: { label: 'Python 3', packages: ['python3', 'python3-pip'], marker: 'python3' },
  node: { label: 'Node.js', packages: ['nodejs', 'npm'], marker: 'nodejs' },
  java: { label: 'Java (OpenJDK)', packages: ['default-jdk'], marker: 'default-jdk' },
  cpp: { label: 'C++ (GCC)', packages: ['g++', 'gdb'], marker: 'g++' },
};

function parseAdditionalRuntimes(cmd: string, primaryRuntime: string): string[] {
  if (!cmd) return [];
  return Object.entries(EXTRA_RUNTIME_APT)
    .filter(([key, meta]) => key !== primaryRuntime && cmd.includes(meta.marker))
    .map(([key]) => key);
}

function buildAdditionalRuntimesSetupCommand(selected: string[], primaryRuntime: string): string {
  const pkgs = Array.from(
    new Set(
      selected
        .filter((key) => key !== primaryRuntime && EXTRA_RUNTIME_APT[key])
        .flatMap((key) => EXTRA_RUNTIME_APT[key].packages)
    )
  );
  if (pkgs.length === 0) return '';
  return `apt-get update && apt-get install -y --no-install-recommends ${pkgs.join(' ')} && rm -rf /var/lib/apt/lists/*`;
}

  const [configOpen, setConfigOpen] = useState(false);
  const [runtime, setRuntime] = useState('node');
  const [runtimeVersion, setRuntimeVersion] = useState('20');
  const [executionMode, setExecutionMode] = useState<'environment' | 'judge0'>('environment');
  const [additionalRuntimes, setAdditionalRuntimes] = useState<string[]>([]);
  const [setupCommand, setSetupCommand] = useState('');
  const [runCommand, setRunCommand] = useState('');
  const [dependencies, setDependencies] = useState<EnvironmentDependency[]>([]);
  const [envVars, setEnvVars] = useState<Array<{ key: string; value: string }>>([]);

  const [depManager, setDepManager] = useState<'npm' | 'pip' | 'apt'>('npm');
  const [depName, setDepName] = useState('');
  const [depVersion, setDepVersion] = useState('');
  const [newEnvKey, setNewEnvKey] = useState('');
  const [newEnvVal, setNewEnvVal] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const runtimes = runtimesQuery.data?.runtimes ?? [];
  const selectedRuntimeMeta = runtimes.find((r) => r.key === runtime) ?? runtimes[0];

  useEffect(() => {
    if (!configOpen) return;
    setFormError(null);
    if (env?.configured) {
      const nextRuntime = env.runtime || 'node';
      setRuntime(nextRuntime);
      setRuntimeVersion(env.runtimeVersion || '20');
      setExecutionMode(env.executionMode || 'environment');
      setSetupCommand(env.setupCommand || '');
      setAdditionalRuntimes(parseAdditionalRuntimes(env.setupCommand || '', nextRuntime));
      setRunCommand(env.runCommand || '');
      setDependencies(env.dependencies || []);
      setEnvVars(
        Object.entries(env.envVars || {}).map(([key, value]) => ({ key, value }))
      );
    } else if (runtimes.length > 0) {
      const def = runtimes[0];
      setRuntime(def.key);
      setRuntimeVersion(def.defaultVersion);
      setDepManager(def.managers[0] ?? 'apt');
      setExecutionMode('environment');
      setAdditionalRuntimes([]);
      setSetupCommand('');
      setRunCommand('');
      setDependencies([]);
      setEnvVars([]);
    }
  }, [configOpen, env, runtimes]);

  const handleRuntimeChange = (nextKey: string) => {
    setRuntime(nextKey);
    const nextExtra = additionalRuntimes.filter((k) => k !== nextKey);
    setAdditionalRuntimes(nextExtra);
    setSetupCommand(buildAdditionalRuntimesSetupCommand(nextExtra, nextKey));
    const meta = runtimes.find((r) => r.key === nextKey);
    if (meta) {
      setRuntimeVersion(meta.defaultVersion);
      if (!meta.managers.includes(depManager)) {
        setDepManager(meta.managers[0] ?? 'apt');
      }
      setDependencies((prev) => prev.filter((d) => meta.managers.includes(d.manager)));
    }
  };

  const handleToggleAdditionalRuntime = (key: string) => {
    const nextExtra = additionalRuntimes.includes(key)
      ? additionalRuntimes.filter((k) => k !== key)
      : [...additionalRuntimes, key];
    setAdditionalRuntimes(nextExtra);
    setSetupCommand(buildAdditionalRuntimesSetupCommand(nextExtra, runtime));
  };

  const handleAddDependency = () => {
    const name = depName.trim();
    const version = depVersion.trim();
    if (!name || !version) {
      setFormError('Package name and exact pinned version are required.');
      return;
    }
    setFormError(null);
    setDependencies((prev) => [
      ...prev.filter((d) => !(d.manager === depManager && d.name === name)),
      { manager: depManager, name, version },
    ]);
    setDepName('');
    setDepVersion('');
  };

  const handleSaveConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (!permissions.canEditEnvironment) return;
    setFormError(null);

    const envRecord = envVars.reduce<Record<string, string>>((acc, item) => {
      if (item.key.trim()) acc[item.key.trim()] = item.value;
      return acc;
    }, {});

    try {
      await saveEnvMutation.mutateAsync({
        runtime,
        runtimeVersion,
        dependencies,
        envVars: envRecord,
        setupCommand: setupCommand.trim() || null,
        runCommand: runCommand.trim() || null,
        executionMode,
      });
      pushToast('Environment build started', 'info');
      setConfigOpen(false);
    } catch (err) {
      setFormError(
        err instanceof ApiClientError ? err.userMessage : 'Could not save environment.'
      );
    }
  };

  const handleRebuild = async () => {
    try {
      await rebuildMutation.mutateAsync();
      pushToast('Rebuild started', 'info');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Rebuild failed.';
      pushToast('Environment unavailable', 'error', msg);
    }
  };

  const handleReset = async () => {
    try {
      await resetMutation.mutateAsync();
      pushToast('Environment reset to default Judge0 mode', 'info');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Reset failed.';
      pushToast('Reset failed', 'error', msg);
    }
  };

  const statusTone =
    !env?.configured
      ? 'neutral'
      : env.status === 'ready'
      ? 'success'
      : env.status === 'building'
      ? 'warning'
      : 'danger';

  const statusLabel =
    !env?.configured
      ? 'Not configured'
      : env.status === 'ready'
      ? 'Ready'
      : env.status === 'building'
      ? 'Building…'
      : 'Build failed';

  const hasSecretEnvKey = envVars.some((item) => SECRET_KEY_PATTERN.test(item.key));

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--surface-base)]">
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Container className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
          <span className="text-[12px] font-semibold text-[var(--text-primary)] truncate">
            Environment
          </span>
          <StatusChip tone={statusTone}>{statusLabel}</StatusChip>
        </div>

        {permissions.canEditEnvironment ? (
          <GlassButton size="sm" variant="glass" onClick={() => setConfigOpen(true)}>
            <Settings2 className="w-3.5 h-3.5" />
            <span>{env?.configured ? 'Edit' : 'Configure'}</span>
          </GlassButton>
        ) : (
          <Tooltip label={permissions.denialReason('editEnvironment') ?? 'Owner only'}>
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
              <Lock className="w-3 h-3" />
              <span>Read-only</span>
            </span>
          </Tooltip>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4 text-[12px]">
        {envQuery.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : envQuery.isError ? (
          <div className="rounded-lg bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] p-3 text-[11px] text-[#fca5a5]">
            {(envQuery.error as ApiClientError)?.userMessage ||
              'Could not load environment configuration.'}
          </div>
        ) : !env?.configured ? (
          <EmptyState
            icon={<Container className="w-5 h-5" />}
            title="No custom environment"
            description="Project currently uses default execution (Judge0 / local sandbox) and virtual terminal."
            action={
              permissions.canEditEnvironment ? (
                <GlassButton size="sm" variant="primary" onClick={() => setConfigOpen(true)}>
                  Configure Environment
                </GlassButton>
              ) : undefined
            }
          />
        ) : (
          <>
            {env.status === 'failed' && (
              <div
                role="alert"
                className="rounded-lg bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] p-2.5 text-[11px] text-[#fca5a5] flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Container environment unavailable / failed</p>
                  <p className="text-[var(--text-secondary)]">
                    Code execution falls back to Judge0 and terminal remains in virtual mode.
                  </p>
                </div>
              </div>
            )}

            <div className="rounded-lg bg-[#08080C] border border-[var(--border-hairline)] p-3 space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-[11px] font-mono text-[var(--text-muted)] uppercase">Runtime</p>
                <span className="text-[10px] font-mono text-[var(--text-muted)]">
                  Mode: {env.executionMode}
                </span>
              </div>
              <p className="font-mono text-[var(--text-primary)]">
                {env.runtime}@{env.runtimeVersion}
              </p>
              {env.imageTag && (
                <p className="font-mono text-[10px] text-[var(--text-muted)] truncate">
                  {env.imageTag}
                </p>
              )}
              {permissions.canEditEnvironment && (
                <div className="flex items-center gap-2 pt-1">
                  <GlassButton
                    size="sm"
                    variant="glass"
                    loading={rebuildMutation.isPending}
                    disabled={isBuilding}
                    onClick={() => void handleRebuild()}
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Rebuild</span>
                  </GlassButton>
                  <GlassButton
                    size="sm"
                    variant="ghost"
                    loading={resetMutation.isPending}
                    onClick={() => void handleReset()}
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Reset</span>
                  </GlassButton>
                </div>
              )}
            </div>

            <section>
              <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
                Packages ({env.dependencies?.length ?? 0})
              </h3>
              {(env.dependencies?.length ?? 0) === 0 ? (
                <p className="text-[var(--text-muted)]">No extra packages configured.</p>
              ) : (
                <ul className="space-y-1 font-mono text-[11px]">
                  {env.dependencies?.map((dep) => (
                    <li
                      key={`${dep.manager}:${dep.name}`}
                      className="px-2.5 py-1 rounded bg-[#08080C] border border-[var(--border-hairline)] text-[var(--text-secondary)]"
                    >
                      [{dep.manager}] {dep.name}@{dep.version}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
                Environment Variables ({Object.keys(env.envVars ?? {}).length})
              </h3>
              <ul className="space-y-1 font-mono text-[11px]">
                {Object.entries(env.envVars ?? {}).map(([key]) => (
                  <li
                    key={key}
                    className="flex items-center justify-between px-2.5 py-1 rounded bg-[#08080C] border border-[var(--border-hairline)]"
                  >
                    <span className="text-[#93c5fd]">{key}</span>
                    <span className="text-[var(--text-muted)]">••••••••</span>
                  </li>
                ))}
              </ul>
            </section>

            <section>
              <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
                Build Log
              </h3>
              <pre className="rounded-lg bg-[#050507] border border-[var(--border-hairline)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)] whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                {buildLogQuery.data?.log || 'No build log recorded yet.'}
              </pre>
            </section>
          </>
        )}

        <section>
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
            Detected File Runtimes
          </h3>
          {detectedLangs.length === 0 ? (
            <p className="text-[var(--text-muted)]">Add files to detect language runtimes.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {detectedLangs.map((lang) => {
                const meta = getLanguageMeta(lang as SupportedLanguage);
                return (
                  <span
                    key={lang}
                    className="px-2 py-0.5 rounded bg-[#08080C] border border-[var(--border-hairline)] font-mono text-[11px]"
                    style={{ color: meta.color }}
                  >
                    {meta.label} · {meta.runtime}
                  </span>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Owner Environment Configuration Dialog */}
      <Dialog
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        title="Configure Shared Environment"
        description="Define project runtime, pinned dependencies, and non-secret environment variables."
        maxWidthClass="max-w-[520px]"
      >
        <form onSubmit={handleSaveConfig} className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <FormField id="env-runtime-select" label="Runtime">
              <select
                id="env-runtime-select"
                value={runtime}
                onChange={(e) => handleRuntimeChange(e.target.value)}
                className="w-full rounded-lg bg-[var(--surface-base)] border border-white/[0.09] px-3 py-2 text-[13px] font-mono text-[var(--text-primary)]"
              >
                {runtimes.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                  </option>
                ))}
              </select>
            </FormField>

            <FormField id="env-version-select" label="Version">
              <select
                id="env-version-select"
                value={runtimeVersion}
                onChange={(e) => setRuntimeVersion(e.target.value)}
                className="w-full rounded-lg bg-[var(--surface-base)] border border-white/[0.09] px-3 py-2 text-[13px] font-mono text-[var(--text-primary)]"
              >
                {(selectedRuntimeMeta?.versions ?? ['20']).map((ver) => (
                  <option key={ver} value={ver}>
                    {ver}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[12px] font-medium text-[var(--text-secondary)]">
              Additional Runtimes (optional)
            </label>
            <div className="flex flex-wrap gap-2">
              {Object.entries(EXTRA_RUNTIME_APT)
                .filter(([key]) => key !== runtime)
                .map(([key, meta]) => {
                  const active = additionalRuntimes.includes(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => handleToggleAdditionalRuntime(key)}
                      className={`px-2.5 py-1.5 rounded-lg border text-[12px] font-mono transition cursor-pointer ${
                        active
                          ? 'bg-[var(--accent-primary)]/20 border-[var(--accent-primary)] text-[var(--text-primary)]'
                          : 'bg-[var(--surface-base)] border-white/[0.09] text-[var(--text-secondary)] hover:border-white/25'
                      }`}
                    >
                      {active ? '✓ ' : '+ '}
                      {meta.label}
                    </button>
                  );
                })}
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              Select extra languages to install inside the same project container.
            </p>
          </div>

          <FormField id="env-exec-mode" label="Execution Mode">
            <select
              id="env-exec-mode"
              value={executionMode}
              onChange={(e) => setExecutionMode(e.target.value as 'environment' | 'judge0')}
              className="w-full rounded-lg bg-[var(--surface-base)] border border-white/[0.09] px-3 py-2 text-[13px] font-mono text-[var(--text-primary)]"
            >
              <option value="environment">Run inside project container (multi-file)</option>
              <option value="judge0">Keep Judge0 execution (container for terminal/debug)</option>
            </select>
          </FormField>

          <div className="space-y-2">
            <label className="block text-[12px] font-medium text-[var(--text-secondary)]">
              Pinned Dependencies (max 50)
            </label>
            <div className="grid grid-cols-12 gap-2">
              <select
                value={depManager}
                onChange={(e) => setDepManager(e.target.value as 'npm' | 'pip' | 'apt')}
                aria-label="Package manager"
                className="col-span-3 rounded-lg bg-[var(--surface-base)] border border-white/[0.09] px-2 py-2 text-[12px] font-mono text-[var(--text-primary)]"
              >
                {(selectedRuntimeMeta?.managers ?? ['npm', 'apt']).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <TextInput
                value={depName}
                onChange={(e) => setDepName(e.target.value)}
                placeholder="package"
                className="font-mono col-span-4"
              />
              <TextInput
                value={depVersion}
                onChange={(e) => setDepVersion(e.target.value)}
                placeholder="1.0.0"
                className="font-mono col-span-3"
              />
              <GlassButton
                type="button"
                variant="glass"
                className="col-span-2"
                onClick={handleAddDependency}
              >
                <Plus className="w-3.5 h-3.5" />
              </GlassButton>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {dependencies.map((dep) => (
                <span
                  key={`${dep.manager}:${dep.name}`}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] font-mono text-[11px]"
                >
                  <span>
                    {dep.manager}:{dep.name}@{dep.version}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setDependencies((prev) =>
                        prev.filter((d) => !(d.manager === dep.manager && d.name === dep.name))
                      )
                    }
                    aria-label={`Remove ${dep.name}`}
                    className="text-[var(--text-muted)] hover:text-[#fca5a5] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="block text-[12px] font-medium text-[var(--text-secondary)]">
              Environment Variables (non-secret values only)
            </label>
            <div className="grid grid-cols-5 gap-2">
              <TextInput
                value={newEnvKey}
                onChange={(e) => setNewEnvKey(e.target.value.toUpperCase())}
                placeholder="NODE_ENV"
                className="font-mono col-span-2"
              />
              <TextInput
                value={newEnvVal}
                onChange={(e) => setNewEnvVal(e.target.value)}
                placeholder="development"
                className="font-mono col-span-2"
              />
              <GlassButton
                type="button"
                variant="glass"
                onClick={() => {
                  if (!newEnvKey.trim()) return;
                  setEnvVars((prev) => [
                    ...prev.filter((v) => v.key !== newEnvKey.trim()),
                    { key: newEnvKey.trim(), value: newEnvVal },
                  ]);
                  setNewEnvKey('');
                  setNewEnvVal('');
                }}
              >
                Add
              </GlassButton>
            </div>
            {hasSecretEnvKey && (
              <p className="text-[11px] text-[#fde047]">
                Warning: Keys matching TOKEN / SECRET / PASSWORD / KEY should not be stored here.
              </p>
            )}
          </div>

          {formError && <p className="text-[12px] text-[#fca5a5]">{formError}</p>}

          <div className="flex justify-end gap-2 pt-2">
            <GlassButton variant="ghost" onClick={() => setConfigOpen(false)}>
              Cancel
            </GlassButton>
            <GlassButton type="submit" variant="primary" loading={saveEnvMutation.isPending}>
              Save &amp; Build
            </GlassButton>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
