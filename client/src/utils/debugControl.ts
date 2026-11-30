import type { FileSaveState } from '../components/MonacoCodeEditor';
import type { StatusTone } from '../components/ui';
import type { UseDebugSessionResult } from '../hooks/useDebugSession';

export type TopBarDebugKind =
  | 'starting'
  | 'paused'
  | 'running'
  | 'observing'
  | 'disconnected'
  | 'permission-denied'
  | 'no-file'
  | 'unavailable-file'
  | 'ready';

export type DebugUnsafeChoiceReason = 'unsaved-changes' | 'save-error' | 'disconnected' | null;

export interface TopBarDebugState {
  visible: boolean;
  kind: TopBarDebugKind;
  label: string;
  compactLabel: string;
  ariaLabel: string;
  tooltip: string;
  tone: StatusTone;
  disabled: boolean;
  hasActiveSession: boolean;
  unsafeChoiceReason: DebugUnsafeChoiceReason;
}

export interface ResolveTopBarDebugInput {
  featureEnabled: boolean;
  canDebug: boolean;
  permissionDenialReason?: string;
  activeFile: { id: string; name: string; language: string } | null;
  activeLanguageDebuggable: boolean;
  activeFileSaveState?: FileSaveState;
  debugSession: Pick<
    UseDebugSessionResult,
    'session' | 'displayedStatus' | 'displayedLine' | 'isDisconnected' | 'startPending' | 'isLoadingSession'
  >;
}

export function isDebugSessionActive(
  session: ResolveTopBarDebugInput['debugSession']['session'],
  displayedStatus: string | null
): boolean {
  if (!session) return false;
  return (
    displayedStatus !== 'ended' &&
    displayedStatus !== 'stopped' &&
    displayedStatus !== 'failed'
  );
}

/**
 * Computes the top-bar Debug control's display state, tooltip, permissions,
 * and whether starting immediately requires user confirmation.
 */
export function resolveTopBarDebugState({
  featureEnabled,
  canDebug,
  permissionDenialReason,
  activeFile,
  activeLanguageDebuggable,
  activeFileSaveState,
  debugSession,
}: ResolveTopBarDebugInput): TopBarDebugState {
  if (!featureEnabled) {
    return {
      visible: false,
      kind: 'permission-denied',
      label: 'Debug',
      compactLabel: 'Debug',
      ariaLabel: 'Debug disabled',
      tooltip: 'Collaborative Debugging is disabled',
      tone: 'neutral',
      disabled: true,
      hasActiveSession: false,
      unsafeChoiceReason: null,
    };
  }

  const hasActiveSession = isDebugSessionActive(
    debugSession.session,
    debugSession.displayedStatus
  );

  if (debugSession.startPending) {
    return {
      visible: true,
      kind: 'starting',
      label: 'Starting…',
      compactLabel: 'Starting…',
      ariaLabel: 'Starting debug session',
      tooltip: activeFile
        ? `Starting debug session for ${activeFile.name}…`
        : 'Starting debug session…',
      tone: 'info',
      disabled: true,
      hasActiveSession,
      unsafeChoiceReason: null,
    };
  }

  if (hasActiveSession) {
    const lineSuffix = debugSession.displayedLine ? ` · L${debugSession.displayedLine}` : '';
    const lineText = debugSession.displayedLine ? ` at line ${debugSession.displayedLine}` : '';

    if (debugSession.isDisconnected) {
      return {
        visible: true,
        kind: 'disconnected',
        label: 'Disconnected',
        compactLabel: 'Offline',
        ariaLabel: 'Debug session disconnected — Open Debug panel',
        tooltip: !canDebug
          ? 'Debug session active (observation mode), but realtime socket is disconnected — Click to open Debug panel'
          : 'Debug session active, but realtime socket is disconnected — Click to open Debug panel',
        tone: 'danger',
        disabled: false,
        hasActiveSession: true,
        unsafeChoiceReason: null,
      };
    }

    if (debugSession.displayedStatus === 'paused') {
      return {
        visible: true,
        kind: 'paused',
        label: !canDebug ? `Observing${lineSuffix}` : `Paused${lineSuffix}`,
        compactLabel: !canDebug ? 'Observing' : 'Paused',
        ariaLabel: !canDebug
          ? `Debug session paused${lineText} (Observing) — Open Debug panel`
          : `Debug session paused${lineText} — Open Debug panel`,
        tooltip: !canDebug
          ? `Debug session paused${lineText} (read-only observation) — Click to open Debug panel`
          : `Debug session paused${lineText} — Click to open Debug panel (⌘⇧D / Ctrl+Shift+D)`,
        tone: 'warning',
        disabled: false,
        hasActiveSession: true,
        unsafeChoiceReason: null,
      };
    }

    if (!canDebug) {
      return {
        visible: true,
        kind: 'observing',
        label: 'Observing',
        compactLabel: 'Observing',
        ariaLabel: 'Active debug session (Observing) — Open Debug panel',
        tooltip: 'Active debug session (read-only observation) — Click to open Debug panel',
        tone: 'warning',
        disabled: false,
        hasActiveSession: true,
        unsafeChoiceReason: null,
      };
    }

    return {
      visible: true,
      kind: 'running',
      label: 'Debugging',
      compactLabel: 'Running',
      ariaLabel: 'Debug session running — Open Debug panel',
      tooltip: 'Debug session running — Click to open Debug panel (⌘⇧D / Ctrl+Shift+D)',
      tone: 'success',
      disabled: false,
      hasActiveSession: true,
      unsafeChoiceReason: null,
    };
  }

  // No active session
  if (!canDebug) {
    return {
      visible: true,
      kind: 'permission-denied',
      label: 'Debug',
      compactLabel: 'Debug',
      ariaLabel: 'Debug unavailable — permission denied',
      tooltip:
        permissionDenialReason ??
        'Viewers can observe active debug sessions but cannot start debugging.',
      tone: 'neutral',
      disabled: true,
      hasActiveSession: false,
      unsafeChoiceReason: null,
    };
  }

  if (!activeFile) {
    return {
      visible: true,
      kind: 'no-file',
      label: 'Debug',
      compactLabel: 'Debug',
      ariaLabel: 'Debug unavailable — no open file',
      tooltip: 'Open a debuggable file to start debugging',
      tone: 'neutral',
      disabled: true,
      hasActiveSession: false,
      unsafeChoiceReason: null,
    };
  }

  if (!activeLanguageDebuggable) {
    return {
      visible: true,
      kind: 'unavailable-file',
      label: 'Debug',
      compactLabel: 'Debug',
      ariaLabel: `Debug unavailable for ${activeFile.language} files`,
      tooltip: `${activeFile.name} (${activeFile.language}) cannot be debugged directly`,
      tone: 'neutral',
      disabled: true,
      hasActiveSession: false,
      unsafeChoiceReason: null,
    };
  }

  if (debugSession.isDisconnected) {
    return {
      visible: true,
      kind: 'disconnected',
      label: 'Disconnected',
      compactLabel: 'Offline',
      ariaLabel: 'Debug socket disconnected — click for debug options',
      tooltip:
        'Realtime debug socket is disconnected — click to open Debug panel or start anyway',
      tone: 'danger',
      disabled: false,
      hasActiveSession: false,
      unsafeChoiceReason: 'disconnected',
    };
  }

  const unsafeChoiceReason: DebugUnsafeChoiceReason =
    activeFileSaveState === 'error'
      ? 'save-error'
      : activeFileSaveState === 'dirty' || activeFileSaveState === 'saving'
        ? 'unsaved-changes'
        : null;

  return {
    visible: true,
    kind: 'ready',
    label: 'Debug',
    compactLabel: 'Debug',
    ariaLabel: `Debug ${activeFile.name}`,
    tooltip: unsafeChoiceReason
      ? `Debug ${activeFile.name} (unsaved changes — click to choose)`
      : `Start debugging ${activeFile.name} (F5)`,
    tone: 'accent',
    disabled: false,
    hasActiveSession: false,
    unsafeChoiceReason,
  };
}
