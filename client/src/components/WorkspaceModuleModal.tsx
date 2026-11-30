import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowUpRight, FolderPlus, Search } from 'lucide-react';
import type { DashboardProjectItem } from './Dashboard';
import { Dialog, EmptyState, GlassButton, RoleChip, StatusChip, TextInput } from './ui';
import {
  WORKSPACE_MODULES,
  getWorkspaceModuleRoleAccess,
  type WorkspaceModuleId,
} from '../utils/workspaceModules';

export type WorkspaceModuleModalState =
  | { kind: 'unavailable'; moduleId: WorkspaceModuleId }
  | { kind: 'empty'; moduleId: WorkspaceModuleId }
  | { kind: 'picker'; moduleId: WorkspaceModuleId }
  | null;

interface WorkspaceModuleModalProps {
  state: WorkspaceModuleModalState;
  projects: DashboardProjectItem[];
  onClose: () => void;
  onSelectProject: (projectId: string, moduleId: WorkspaceModuleId) => void;
  onCreateProject: () => void;
}

export function WorkspaceModuleModal({
  state,
  projects,
  onClose,
  onSelectProject,
  onCreateProject,
}: WorkspaceModuleModalProps) {
  const [pickerQuery, setPickerQuery] = useState('');

  useEffect(() => {
    if (state) {
      setPickerQuery('');
    }
  }, [state?.kind, state?.moduleId]);

  const moduleMeta = useMemo(
    () => (state ? WORKSPACE_MODULES.find((m) => m.id === state.moduleId) ?? null : null),
    [state]
  );

  const filteredProjects = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    const sorted = [...projects].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
    if (!q) return sorted;
    return sorted.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.role.toLowerCase().includes(q) ||
        p.ownerName.toLowerCase().includes(q)
    );
  }, [pickerQuery, projects]);

  if (!state || !moduleMeta) return null;

  if (state.kind === 'unavailable') {
    return (
      <Dialog
        open
        onClose={onClose}
        title={`${moduleMeta.label} unavailable`}
        description="This workspace module is currently disabled."
        maxWidthClass="max-w-[420px]"
      >
        <div className="space-y-4">
          <div
            role="status"
            className="rounded-lg bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] p-3 text-[12px] text-[#fde047] flex items-start gap-2.5"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.75} />
            <p className="leading-relaxed">{moduleMeta.unavailableReason}</p>
          </div>
          <div className="flex justify-end">
            <GlassButton variant="primary" autoFocus onClick={onClose}>
              Close
            </GlassButton>
          </div>
        </div>
      </Dialog>
    );
  }

  if (state.kind === 'empty') {
    return (
      <Dialog
        open
        onClose={onClose}
        title={`Open ${moduleMeta.label}`}
        maxWidthClass="max-w-[440px]"
      >
        <EmptyState
          className="border-0 bg-transparent p-2"
          icon={<FolderPlus className="w-5 h-5" strokeWidth={1.5} />}
          title="No projects available yet"
          description={`${moduleMeta.label} runs inside a project workspace. Create your first project to open ${moduleMeta.shortLabel}.`}
          action={
            <div className="flex items-center justify-center gap-2 pt-1">
              <GlassButton variant="ghost" onClick={onClose}>
                Cancel
              </GlassButton>
              <GlassButton
                variant="primary"
                autoFocus
                onClick={() => {
                  onClose();
                  onCreateProject();
                }}
              >
                Create Project
              </GlassButton>
            </div>
          }
        />
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Open ${moduleMeta.label}`}
      description={moduleMeta.description}
      maxWidthClass="max-w-[500px]"
    >
      <div className="space-y-3">
        <div role="search" className="relative">
          <Search
            className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            strokeWidth={1.5}
          />
          <TextInput
            type="search"
            autoFocus
            value={pickerQuery}
            onChange={(e) => setPickerQuery(e.target.value)}
            placeholder="Search projects by name, role, or owner…"
            aria-label="Search projects for module"
            className="pl-8"
          />
        </div>

        <div className="max-h-72 overflow-y-auto space-y-1.5 pr-0.5">
          {filteredProjects.length === 0 ? (
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-6 text-center space-y-2">
              <p className="text-[12px] text-[var(--text-muted)]">
                No accessible projects matched &ldquo;{pickerQuery}&rdquo;.
              </p>
              <GlassButton size="sm" variant="ghost" onClick={() => setPickerQuery('')}>
                Clear search
              </GlassButton>
            </div>
          ) : (
            filteredProjects.map((project) => {
              const access = getWorkspaceModuleRoleAccess(moduleMeta.id, project.role);
              return (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => {
                    onClose();
                    onSelectProject(project.id, moduleMeta.id);
                  }}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] hover:bg-[var(--surface-hover)] hover:border-[var(--border-glass-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] px-3 py-2.5 text-left transition-mechanical cursor-pointer flex items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                        {project.name}
                      </span>
                      <RoleChip role={project.role} />
                      {access.badgeText && (
                        <StatusChip tone="warning">{access.badgeText}</StatusChip>
                      )}
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] truncate">
                      {project.role === 'owner' ? 'Owned by you' : `Owner: ${project.ownerName}`}
                      {access.note ? ` · ${access.note}` : ''}
                    </p>
                  </div>

                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-secondary)] shrink-0">
                    <span>Open {moduleMeta.shortLabel}</span>
                    <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.5} />
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </Dialog>
  );
}
