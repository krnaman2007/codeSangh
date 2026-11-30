import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  Bug,
  Eye,
  Loader2,
  Lock,
  Pause,
  Play,
  Square,
  Trash2,
  WifiOff,
} from 'lucide-react';
import type { DebugConsoleEntry, DebugConsolePhase, UseDebugSessionResult } from '../../hooks/useDebugSession';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { GlassButton, StatusChip, type StatusTone } from '../ui';

interface DebugConsolePanelProps {
  debugSession: UseDebugSessionResult;
  permissions: WorkspaceCapabilities;
  activeFileName?: string | null;
  onOpenDebugPanel?: () => void;
  featureEnabled?: boolean;
}

function getPhaseChip(
  phase: DebugConsolePhase,
  displayedLine: number | null
): { tone: StatusTone; label: string } {
  switch (phase) {
    case 'connecting':
      return { tone: 'info', label: 'Connecting…' };
    case 'disconnected':
      return { tone: 'danger', label: 'Disconnected' };
    case 'paused':
      return {
        tone: 'warning',
        label: displayedLine ? `Paused · Line ${displayedLine}` : 'Paused',
      };
    case 'running':
      return { tone: 'success', label: 'Running' };
    case 'ended':
      return { tone: 'neutral', label: 'Ended' };
    case 'error':
      return { tone: 'danger', label: 'Error' };
    case 'no-session':
    default:
      return { tone: 'neutral', label: 'No Session' };
  }
}

function getEntryStyle(kind: DebugConsoleEntry['kind']): string {
  switch (kind) {
    case 'input':
      return 'text-[#93c5fd]';
    case 'result':
      return 'text-[#86efac]';
    case 'stderr':
    case 'error':
      return 'text-[#fca5a5] bg-[#ef4444]/10 rounded px-1.5 py-0.5';
    case 'warning':
      return 'text-[#fde047]';
    case 'event':
      return 'text-[#c7d2fe]';
    case 'output':
      return 'text-[var(--text-primary)]';
    case 'info':
    default:
      return 'text-[var(--text-muted)]';
  }
}

export function DebugConsolePanel({
  debugSession,
  permissions,
  activeFileName = null,
  onOpenDebugPanel,
  featureEnabled = true,
}: DebugConsolePanelProps) {
  const [input, setInput] = useState('');
  const [historyCursor, setHistoryCursor] = useState(-1);
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  const {
    session,
    needsJoin,
    participants,
    displayedLine,
    staleCode,
    lastEndedSummary,
    effectiveError,
    consolePhase,
    consoleEntries,
    evalHistory,
    canEvaluate,
    joinDebugSession,
    handleDapCommand,
    evaluateExpression,
    clearConsole,
    dismissError,
  } = debugSession;

  useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [consoleEntries.length]);

  if (!featureEnabled) {
    return (
      <div
        role="region"
        aria-label="Debug console unavailable"
        className="flex-1 min-h-0 flex items-center justify-center p-6 text-center bg-[#050507]"
      >
        <p className="text-[12px] text-[var(--text-muted)]">
          Collaborative Debugging is disabled (`VITE_FEATURE_DEBUG=false`).
        </p>
      </div>
    );
  }

  const chip = getPhaseChip(consolePhase, displayedLine);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (evaluateExpression(input)) {
      setInput('');
      setHistoryCursor(-1);
    }
  };

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      if (evalHistory.length === 0) return;
      e.preventDefault();
      const next = Math.min(evalHistory.length - 1, historyCursor + 1);
      setHistoryCursor(next);
      setInput(evalHistory[next] ?? '');
    } else if (e.key === 'ArrowDown') {
      if (historyCursor < 0) return;
      e.preventDefault();
      if (historyCursor === 0) {
        setHistoryCursor(-1);
        setInput('');
      } else {
        const next = historyCursor - 1;
        setHistoryCursor(next);
        setInput(evalHistory[next] ?? '');
      }
    }
  };

  const inputPlaceholder = !permissions.canDebug
    ? 'Read-only: viewers cannot evaluate expressions'
    : !session || consolePhase === 'ended'
      ? 'Start an active debug session to evaluate expressions…'
      : !canEvaluate
        ? 'Waiting for debug connection to evaluate expressions…'
        : 'Evaluate expression in frame… (Enter to run, ↑/↓ history)';

  const emptyLogMessage =
    consolePhase === 'ended'
      ? `Debug session ended${lastEndedSummary?.reason ? ` (${lastEndedSummary.reason})` : ''}. Console cleared.`
      : session
        ? 'Console cleared. Active debug session continues running.'
        : 'No active debug session. Start debugging from the Debug panel or press F5.';

  return (
    <div
      role="region"
      aria-label="Debug console"
      className="flex-1 min-h-0 flex flex-col bg-[#050507] overflow-hidden"
    >
      {/* Console Toolbar */}
      <div className="px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[#08080C] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Bug className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" strokeWidth={1.5} />
          <span className="text-[12px] font-medium text-[var(--text-primary)] whitespace-nowrap">
            Debug Console
          </span>

          <StatusChip tone={chip.tone}>
            {consolePhase === 'connecting' && <Loader2 className="w-3 h-3 animate-spin" />}
            {consolePhase === 'disconnected' && <WifiOff className="w-3 h-3" />}
            {consolePhase === 'paused' && <Pause className="w-3 h-3" />}
            {consolePhase === 'running' && <Play className="w-3 h-3" />}
            {consolePhase === 'ended' && <Square className="w-3 h-3" />}
            {consolePhase === 'error' && <AlertTriangle className="w-3 h-3" />}
            <span>{chip.label}</span>
          </StatusChip>

          {session && (
            <span className="text-[11px] font-mono text-[var(--text-muted)] truncate max-w-[240px]">
              {session.file?.name || activeFileName || 'session'} · {session.debugAdapter}
            </span>
          )}

          {participants.length > 0 && (
            <span className="hidden sm:inline text-[11px] font-mono text-[var(--text-muted)]">
              {participants.length} watching
            </span>
          )}

          {!permissions.canDebug && (
            <StatusChip tone="warning">
              <Eye className="w-3 h-3" />
              <span>Read-only</span>
            </StatusChip>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {session && needsJoin && (
            <GlassButton
              size="sm"
              variant="glass"
              onClick={() => joinDebugSession(session.id)}
            >
              <span>{permissions.canDebug ? 'Join Session' : 'Watch Session'}</span>
            </GlassButton>
          )}

          {!session && onOpenDebugPanel && (
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={onOpenDebugPanel}
            >
              <span>Open Debug Panel</span>
            </GlassButton>
          )}

          <GlassButton
            size="sm"
            variant="ghost"
            disabled={consoleEntries.length === 0}
            onClick={clearConsole}
            aria-label="Clear debug console"
            title="Clear console log (does not terminate the debug session)"
          >
            <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>Clear</span>
          </GlassButton>
        </div>
      </div>

      {/* State & Permission Banners */}
      {effectiveError && (
        <div
          role="alert"
          className="mx-3 mt-2 rounded-md bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] px-3 py-1.5 text-[11px] text-[#fca5a5] flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{effectiveError}</span>
          </div>
          <button
            type="button"
            onClick={dismissError}
            aria-label="Dismiss debug error"
            className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {consolePhase === 'disconnected' && (
        <div
          role="status"
          className="mx-3 mt-2 rounded-md bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] px-3 py-1.5 text-[11px] text-[#fde047] flex items-center gap-2 shrink-0"
        >
          <WifiOff className="w-3.5 h-3.5 shrink-0" />
          <span>Debug socket disconnected. Live session events and expression evaluation are unavailable.</span>
        </div>
      )}

      {consolePhase === 'connecting' && (
        <div
          role="status"
          className="mx-3 mt-2 rounded-md bg-[var(--state-info-bg)] border border-[var(--state-info-border)] px-3 py-1.5 text-[11px] text-[#93c5fd] flex items-center gap-2 shrink-0"
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          <span>Connecting to debug session…</span>
        </div>
      )}

      {staleCode && session && (
        <div
          role="status"
          className="mx-3 mt-2 rounded-md bg-[#422006]/60 border border-[#eab308]/40 px-3 py-1.5 text-[11px] text-[#fde047] flex items-center justify-between gap-2 shrink-0"
        >
          <span>Code changed since the session started — Restart to debug updated code.</span>
          {permissions.canDebug && (
            <GlassButton
              size="sm"
              variant="glass"
              onClick={() => handleDapCommand('Restart', 'restart')}
            >
              Restart
            </GlassButton>
          )}
        </div>
      )}

      {!permissions.canDebug && (
        <div
          role="status"
          className="mx-3 mt-2 rounded-md bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] px-3 py-1.5 text-[11px] text-[#fde047] flex items-center gap-2 shrink-0"
        >
          <Lock className="w-3.5 h-3.5 shrink-0" />
          <span>Read-only: {permissions.denialReason('debug')}</span>
        </div>
      )}

      {/* Scrollable Debug Log */}
      <div
        ref={logContainerRef}
        role="log"
        aria-label="Debug console output"
        aria-live="polite"
        tabIndex={0}
        className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5 font-mono text-[12px] space-y-1 focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-primary)]"
      >
        {consoleEntries.length === 0 ? (
          <p className="text-[var(--text-muted)] text-[11px]">{emptyLogMessage}</p>
        ) : (
          consoleEntries.map((entry) => (
            <div
              key={entry.id}
              className={`whitespace-pre-wrap break-words leading-5 flex items-baseline gap-2 ${getEntryStyle(entry.kind)}`}
            >
              <span className="flex-1 min-w-0">{entry.text}</span>
              {entry.meta && (
                <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                  ({entry.meta})
                </span>
              )}
            </div>
          ))
        )}
      </div>

      {/* Expression Evaluation Input */}
      <form
        onSubmit={handleSubmit}
        className="px-3 py-2 border-t border-[var(--border-hairline)] bg-[#08080C] flex items-center gap-2 shrink-0"
      >
        <span aria-hidden="true" className="font-mono text-[12px] text-[var(--accent-primary)] shrink-0">
          &gt;
        </span>
        <input
          type="text"
          value={input}
          disabled={!canEvaluate}
          readOnly={!permissions.canDebug}
          onChange={(e) => {
            setInput(e.target.value);
            setHistoryCursor(-1);
          }}
          onKeyDown={handleInputKeyDown}
          placeholder={inputPlaceholder}
          aria-label="Evaluate debug expression"
          className="flex-1 min-w-0 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] px-2.5 py-1 text-[12px] font-mono text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-55 disabled:cursor-not-allowed"
        />
        <GlassButton
          type="submit"
          size="sm"
          variant="primary"
          disabled={!canEvaluate || !input.trim()}
        >
          Evaluate
        </GlassButton>
      </form>
    </div>
  );
}
