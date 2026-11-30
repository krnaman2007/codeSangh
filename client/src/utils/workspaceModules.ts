import { featureFlags } from '../config/features';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import type { Role } from '../types/devsync';

export type WorkspaceModuleId = 'git' | 'debug' | 'voice' | 'ai';

export interface WorkspaceModuleMeta {
  id: WorkspaceModuleId;
  label: string;
  shortLabel: string;
  description: string;
  unavailableReason: string;
}

export const WORKSPACE_MODULES: WorkspaceModuleMeta[] = [
  {
    id: 'git',
    label: 'Git Version Control',
    shortLabel: 'Git',
    description: 'Inspect status, stage changes, commit, switch branches, and review diffs.',
    unavailableReason:
      'Git Version Control is disabled by workspace feature configuration (`VITE_FEATURE_GIT=false`).',
  },
  {
    id: 'debug',
    label: 'Collaborative Debug',
    shortLabel: 'Debug',
    description: 'Manage breakpoints, inspect call stacks and variables, and step through code.',
    unavailableReason:
      'Collaborative Debugging is disabled by workspace feature configuration (`VITE_FEATURE_DEBUG=false`).',
  },
  {
    id: 'voice',
    label: 'Voice Channels',
    shortLabel: 'Voice',
    description: 'Open a workspace and focus its top-bar Voice channel control to join when ready.',
    unavailableReason:
      'Voice Channels are disabled by workspace feature configuration (`VITE_FEATURE_VOICE=false`).',
  },
  {
    id: 'ai',
    label: 'AI Code Assistant',
    shortLabel: 'AI',
    description: 'Ask questions, explain code, and generate or apply suggestions inside a project.',
    unavailableReason:
      'AI Code Assistant is disabled by workspace feature configuration (`VITE_FEATURE_AI=false`).',
  },
];

export function isWorkspaceModuleEnabled(
  moduleId: WorkspaceModuleId,
  flags: {
    git: boolean;
    debug: boolean;
    voice: boolean;
    aiAssistant: boolean;
  } = featureFlags
): boolean {
  switch (moduleId) {
    case 'git':
      return flags.git;
    case 'debug':
      return flags.debug;
    case 'voice':
      return flags.voice;
    case 'ai':
      return flags.aiAssistant;
  }
}

export function buildWorkspaceModuleUrl(projectId: string, moduleId: WorkspaceModuleId): string {
  return `/project/${encodeURIComponent(projectId)}?panel=${moduleId}`;
}

export interface ModuleRoleAccess {
  allowed: boolean;
  readOnly: boolean;
  badgeText?: string;
  note?: string;
}

export function getWorkspaceModuleRoleAccess(
  moduleId: WorkspaceModuleId,
  role: Role
): ModuleRoleAccess {
  const caps = getCapabilitiesForRole(role);
  switch (moduleId) {
    case 'git':
      return caps.canUseSourceControl
        ? { allowed: true, readOnly: false }
        : {
            allowed: true,
            readOnly: true,
            badgeText: 'Read-only',
            note: caps.denialReason('useSourceControl'),
          };
    case 'debug':
      return caps.canDebug
        ? { allowed: true, readOnly: false }
        : {
            allowed: true,
            readOnly: true,
            badgeText: 'Observing',
            note: caps.denialReason('debug'),
          };
    case 'ai':
      return caps.canApplyAiChanges
        ? { allowed: true, readOnly: false }
        : {
            allowed: true,
            readOnly: true,
            badgeText: 'Ask-only',
            note: caps.denialReason('applyAiChanges'),
          };
    case 'voice':
      return {
        allowed: caps.canJoinVoice,
        readOnly: false,
        note: 'Manual join only — click Voice in the top bar to connect.',
      };
  }
}
