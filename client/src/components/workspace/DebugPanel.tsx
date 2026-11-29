import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpFromLine,
  Bug,
  Eye,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Square,
  Trash2,
  Users,
} from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type {
  DebugBreakpoint,
  DebugParticipant,
  DebugScopeInfo,
  DebugStackFrame,
} from '../../api/debug.api';
import { ApiClientError } from '../../api/errors';
import { useActiveDebugSessionQuery, useDebugMutations } from '../../hooks/useDebugAndGit';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { useUiStore } from '../../state/uiStore';
import { EmptyState, GlassButton, StatusChip, Tooltip } from '../ui';

interface DebugPanelProps {
  projectId: string;
  activeFile: { id: string; name: string; language: string } | null;
  breakpoints: Array<number | DebugBreakpoint>;
  onToggleBreakpoint: (line: number) => void;
  onUpdateBreakpoints?: (next: DebugBreakpoint[]) => Promise<void> | void;
  onFocusLine?: (fileName: string, line: number) => void;
  permissions: WorkspaceCapabilities;
  socket: Socket | null;
  socketConnected: boolean;
}

export function DebugPanel({
  projectId,
  activeFile,
  breakpoints,
  onToggleBreakpoint,
  onUpdateBreakpoints,
  onFocusLine,
  permissions,
  socket,
  socketConnected,
}: DebugPanelProps) {
  const { pushToast } = useUiStore();
  const activeQuery = useActiveDebugSessionQuery(projectId);
  const { startSession, stopSession } = useDebugMutations(projectId);

  const [newWatch, setNewWatch] = useState('');
  const [consoleInput, setConsoleInput] = useState('');
  const [unavailableError, setUnavailableError] = useState<string | null>(null);
  const [joinedSessionId, setJoinedSessionId] = useState<string | null>(null);
  const [participants, setParticipants] = useState<DebugParticipant[]>([]);
  const [liveVariables, setLiveVariables] = useState<Record<string, unknown>>({});
  const [liveScopes, setLiveScopes] = useState<DebugScopeInfo[]>([]);
  const [liveStack, setLiveStack] = useState<DebugStackFrame[]>([]);
  const [liveLine, setLiveLine] = useState<number | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [watchExprs, setWatchExprs] = useState<string[]>([]);
  const [watchResults, setWatchResults] = useState<Record<string, string>>({});
  const [staleCode, setStaleCode] = useState(false);
  const [editingBpLine, setEditingBpLine] = useState<number | null>(null);
  const [bpConditionDraft, setBpConditionDraft] = useState('');
  const [bpLogDraft, setBpLogDraft] = useState('');
  const [consoleLog, setConsoleLog] = useState<string[]>([
    'Debug console ready. Click a line gutter in the editor to manage persisted breakpoints.',
  ]);

  const normalizedBreakpoints = useMemo<DebugBreakpoint[]>(
    () =>
      breakpoints.map((b) =>
        typeof b === 'number'
          ? { line: b, condition: null, logMessage: null, enabled: true, verified: true }
          : {
              line: b.line,
              condition: b.condition ?? null,
              logMessage: b.logMessage ?? null,
              enabled: b.enabled !== false,
              verified: b.verified ?? true,
            }
      ),
    [breakpoints]
  );

  const session = activeQuery.data?.session ?? null;

  // Hydrate state from fetched active session snapshot
  useEffect(() => {
    if (!session) {
      setJoinedSessionId(null);
      setParticipants([]);
      setLiveVariables({});
      setLiveScopes([]);
      setLiveStack([]);
      setLiveLine(null);
      setLiveStatus(null);
      setStaleCode(false);
      return;
    }
    setLiveVariables(session.variables ?? {});
    setLiveScopes(session.scopes ?? []);
    setLiveStack(session.callStack ?? []);
    setLiveLine(session.currentLine ?? null);
    setLiveStatus(session.status);
    setStaleCode(Boolean(session.staleCode));
    if (session.watchExpressions) setWatchExprs(session.watchExpressions);
    if (session.watchResults) setWatchResults(session.watchResults);
  }, [session?.id]);

  // Real-time DAP socket event subscriptions
  useEffect(() => {
    if (!socket || !socketConnected) return;

    const handleParticipants = (payload: { sessionId?: string; users?: DebugParticipant[] }) => {
      if (payload?.sessionId && session?.id && payload.sessionId !== session.id) return;
      if (Array.isArray(payload?.users)) {
        setParticipants(payload.users);
      }
    };

    const handleDebugEvent = (payload: {
      sessionId?: string;
      event?: string;
      body?: Record<string, unknown>;
      by?: string | null;
    }) => {
      if (!payload?.event) return;
      const body = payload.body || {};

      if (payload.event === 'stopped') {
        setLiveStatus('paused');
        if (typeof body.line === 'number') setLiveLine(body.line);
        if (Array.isArray(body.callStack)) setLiveStack(body.callStack as DebugStackFrame[]);
        if (Array.isArray(body.scopes)) setLiveScopes(body.scopes as DebugScopeInfo[]);
        if (body.variables && typeof body.variables === 'object') {
          setLiveVariables(body.variables as Record<string, unknown>);
        }
        if (body.watchResults && typeof body.watchResults === 'object') {
          setWatchResults(body.watchResults as Record<string, string>);
        }
        const actor = payload.by ? ` — stepped by ${payload.by}` : '';
        setConsoleLog((prev) => [
          ...prev,
          `[Paused] ${String(body.reason || 'breakpoint')} at line ${String(body.line ?? '?')}${actor}`,
        ]);
      } else if (payload.event === 'continued') {
        setLiveStatus('running');
        const actor = payload.by ? ` by ${payload.by}` : '';
        setConsoleLog((prev) => [...prev, `[Running] Continued${actor}`]);
      } else if (payload.event === 'output') {
        const text = String(body.output || '').trimEnd();
        if (text) {
          setConsoleLog((prev) => [...prev.slice(-199), text]);
        }
      } else if (payload.event === 'stale') {
        setStaleCode(true);
        setConsoleLog((prev) => [
          ...prev,
          '[Warning] Code changed since session started — Restart to debug updated code.',
        ]);
      } else if (payload.event === 'restarted') {
        setStaleCode(false);
        setLiveStatus('running');
        const actor = payload.by ? ` by ${payload.by}` : '';
        setConsoleLog((prev) => [...prev, `[Restarted] Session restarted${actor}`]);
      } else if (payload.event === 'watch-updated') {
        if (Array.isArray(body.watchExpressions)) {
          setWatchExprs(body.watchExpressions as string[]);
        }
        if (body.watchResults && typeof body.watchResults === 'object') {
          setWatchResults(body.watchResults as Record<string, string>);
        }
      }
    };

    const handleEnded = (payload: { reason?: string; exitCode?: number }) => {
      setJoinedSessionId(null);
      setLiveStatus('ended');
      setConsoleLog((prev) => [
        ...prev,
        `[Session Ended] ${payload?.reason || 'stopped'}${
          payload?.exitCode !== undefined ? ` (exit code ${payload.exitCode})` : ''
        }`,
      ]);
      void activeQuery.refetch();
    };

    socket.on('debug:participants', handleParticipants);
    socket.on('debug:event', handleDebugEvent);
    socket.on('debug:ended', handleEnded);

    return () => {
      socket.off('debug:participants', handleParticipants);
      socket.off('debug:event', handleDebugEvent);
      socket.off('debug:ended', handleEnded);
    };
  }, [socket, socketConnected, session?.id, activeQuery]);

  const joinDebugSession = (targetSessionId: string) => {
    if (!socket || !socketConnected) {
      const msg = 'Realtime debug socket is disconnected.';
      setUnavailableError(msg);
      pushToast('Debug unavailable', 'error', msg);
      return;
    }

    setUnavailableError(null);
    socket.emit(
      'debug:join',
      { sessionId: targetSessionId },
      (ack?: {
        ok: boolean;
        code?: string;
        message?: string;
        participants?: DebugParticipant[];
        state?: {
          status?: string;
          currentLine?: number | null;
          variables?: Record<string, unknown>;
          scopes?: DebugScopeInfo[];
          callStack?: DebugStackFrame[];
          watchExpressions?: string[];
          watchResults?: Record<string, string>;
          outputTail?: string;
          staleCode?: boolean;
        };
      }) => {
        if (!ack?.ok) {
          const msg = ack?.message || 'Could not join debug session.';
          setUnavailableError(msg);
          pushToast('Debug join failed', 'error', msg);
          return;
        }

        setJoinedSessionId(targetSessionId);
        if (ack.participants) setParticipants(ack.participants);
        if (ack.state) {
          if (ack.state.status) setLiveStatus(ack.state.status);
          if (ack.state.currentLine !== undefined) setLiveLine(ack.state.currentLine);
          if (ack.state.variables) setLiveVariables(ack.state.variables);
          if (ack.state.scopes) setLiveScopes(ack.state.scopes);
          if (ack.state.callStack) setLiveStack(ack.state.callStack);
          if (ack.state.watchExpressions) setWatchExprs(ack.state.watchExpressions);
          if (ack.state.watchResults) setWatchResults(ack.state.watchResults);
          if (ack.state.staleCode !== undefined) setStaleCode(Boolean(ack.state.staleCode));
          if (ack.state.outputTail) {
            setConsoleLog((prev) => [
              ...prev,
              ...ack.state!.outputTail!.split(/\r?\n/).filter(Boolean),
            ]);
          }
        }
      }
    );
  };

  const handleStart = async () => {
    if (!permissions.canDebug || !activeFile) return;
    setUnavailableError(null);
    try {
      const res = await startSession.mutateAsync({
        fileId: activeFile.id,
        breakpoints: normalizedBreakpoints,
      });
      setConsoleLog((prev) => [
        ...prev,
        `[Session Started] ${activeFile.name} (${res.session.debugAdapter})`,
      ]);
      if (socket?.connected) {
        joinDebugSession(res.session.id);
      }
      pushToast('Debug session started', 'success', `Adapter: ${res.session.debugAdapter}`);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'DEBUG_SESSION_ACTIVE') {
        const runningId = (err.details?.[0] as { activeSessionId?: string } | undefined)?.activeSessionId;
        if (runningId && socket?.connected) {
          joinDebugSession(runningId);
          return;
        }
      }
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not start debug session.';
      setUnavailableError(msg);
      pushToast('Debug unavailable', 'error', msg);
    }
  };

  const handleStop = async () => {
    if (!session || !permissions.canDebug) return;
    try {
      await stopSession.mutateAsync(session.id);
      setJoinedSessionId(null);
      setConsoleLog((prev) => [...prev, '[Session Stopped]']);
      pushToast('Debug session stopped', 'info');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not stop debug session.';
      pushToast('Stop failed', 'error', msg);
    }
  };

  const handleDapCommand = (
    label: string,
    command: 'continue' | 'next' | 'stepIn' | 'stepOut' | 'pause' | 'restart' | 'evaluate',
    commandArgs?: Record<string, unknown>,
    onResult?: (res: unknown) => void
  ) => {
    if (!session || !permissions.canDebug) return;
    if (!socket || !socketConnected) {
      const msg = 'Realtime debug socket is disconnected.';
      setUnavailableError(msg);
      pushToast('Debug unavailable', 'error', msg);
      return;
    }

    socket.emit(
      'debug:request',
      { sessionId: session.id, command, arguments: commandArgs },
      (ack?: { ok: boolean; code?: string; message?: string; result?: unknown }) => {
        if (!ack?.ok) {
          const msg = ack?.message || 'DAP runtime unavailable.';
          setUnavailableError(msg);
          setConsoleLog((prev) => [...prev, `[${label} unavailable] ${msg}`]);
          pushToast('DAP step unavailable', 'error', msg);
          return;
        }
        onResult?.(ack.result);
      }
    );
  };

  const handleAddWatch = () => {
    const expr = newWatch.trim();
    if (!expr || !permissions.canDebug) return;
    setNewWatch('');

    if (session && socketConnected) {
      handleDapCommand('Watch', 'evaluate', {
        expression: expr,
        context: 'watch',
        watchAction: 'add',
      });
    } else if (!watchExprs.includes(expr)) {
      setWatchExprs((prev) => [...prev, expr]);
    }
  };

  const handleRemoveWatch = (expr: string) => {
    if (session && socketConnected && permissions.canDebug) {
      handleDapCommand('Remove Watch', 'evaluate', {
        expression: expr,
        watchAction: 'remove',
      });
    } else {
      setWatchExprs((prev) => prev.filter((x) => x !== expr));
    }
  };

  const handleEvaluateConsole = (e: FormEvent) => {
    e.preventDefault();
    const expr = consoleInput.trim();
    if (!expr || !session || !permissions.canDebug) return;
    setConsoleInput('');
    setConsoleLog((prev) => [...prev, `> ${expr}`]);
    handleDapCommand(
      'Evaluate',
      'evaluate',
      { expression: expr, context: 'repl' },
      (res) => {
        const resultText =
          typeof res === 'object' && res !== null && 'result' in res
            ? String((res as { result: unknown }).result)
            : String(res ?? '');
        setConsoleLog((prev) => [...prev, resultText]);
      }
    );
  };

  const saveBreakpointVariant = async (line: number) => {
    if (!onUpdateBreakpoints || !permissions.canDebug) return;
    const next = normalizedBreakpoints.map((bp) =>
      bp.line === line
        ? {
            ...bp,
            condition: bpConditionDraft.trim() || null,
            logMessage: bpLogDraft.trim() || null,
          }
        : bp
    );
    await onUpdateBreakpoints(next);
    setEditingBpLine(null);
  };

  const toggleBreakpointEnabled = async (line: number) => {
    if (!onUpdateBreakpoints || !permissions.canDebug) return;
    const next = normalizedBreakpoints.map((bp) =>
      bp.line === line ? { ...bp, enabled: bp.enabled === false } : bp
    );
    await onUpdateBreakpoints(next);
  };

  const displayedStatus = liveStatus || session?.status;
  const displayedLine = liveLine ?? session?.currentLine;
  const displayedStack = liveStack.length > 0 ? liveStack : session?.callStack ?? [];
  const displayedVariables =
    Object.keys(liveVariables).length > 0 ? liveVariables : session?.variables ?? {};
  const needsJoin = Boolean(session && joinedSessionId !== session.id && socketConnected);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--surface-base)]">
      {/* Debug Header & Toolbar */}
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Bug className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
          <span className="text-[12px] font-semibold text-[var(--text-primary)] truncate">
            Collaborative Debug
          </span>
          {session ? (
            <StatusChip tone={displayedStatus === 'paused' ? 'warning' : 'success'}>
              {displayedStatus === 'paused' && displayedLine
                ? `Paused · Line ${displayedLine}`
                : displayedStatus || 'Active'}
            </StatusChip>
          ) : (
            <StatusChip tone="neutral">Idle</StatusChip>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {session && needsJoin && (
            <GlassButton
              size="sm"
              variant="glass"
              onClick={() => joinDebugSession(session.id)}
            >
              <span>{permissions.canDebug ? 'Join' : 'Watch'}</span>
            </GlassButton>
          )}

          {!permissions.canDebug ? (
            <StatusChip tone="warning">
              <Eye className="w-3 h-3" />
              <span>Observing</span>
            </StatusChip>
          ) : !session ? (
            <Tooltip label={activeFile ? 'Start Debug Session' : 'Open a debuggable file'}>
              <GlassButton
                size="sm"
                variant="primary"
                disabled={!activeFile}
                loading={startSession.isPending}
                onClick={() => void handleStart()}
              >
                <Play className="w-3 h-3" />
                <span>Start</span>
              </GlassButton>
            </Tooltip>
          ) : (
            <>
              <button
                type="button"
                title="Continue (F5)"
                aria-label="Continue"
                onClick={() => handleDapCommand('Continue', 'continue')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Pause"
                aria-label="Pause"
                onClick={() => handleDapCommand('Pause', 'pause')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Pause className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Step Over (F10)"
                aria-label="Step Over"
                onClick={() => handleDapCommand('Step Over', 'next')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Step Into (F11)"
                aria-label="Step Into"
                onClick={() => handleDapCommand('Step Into', 'stepIn')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <ArrowDownToLine className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Step Out (Shift+F11)"
                aria-label="Step Out"
                onClick={() => handleDapCommand('Step Out', 'stepOut')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <ArrowUpFromLine className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Restart Session"
                aria-label="Restart"
                onClick={() => handleDapCommand('Restart', 'restart')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <GlassButton
                size="sm"
                variant="danger"
                loading={stopSession.isPending}
                onClick={() => void handleStop()}
              >
                <Square className="w-3 h-3" />
                <span>Stop</span>
              </GlassButton>
            </>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4 text-[12px]">
        {unavailableError && (
          <div
            role="alert"
            className="rounded-lg bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] p-2.5 text-[11px] text-[#fca5a5] flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Debugger runtime unavailable</p>
              <p className="text-[var(--text-primary)] mt-0.5">{unavailableError}</p>
            </div>
          </div>
        )}

        {staleCode && session && (
          <div
            role="status"
            className="rounded-lg bg-[#422006]/60 border border-[#eab308]/40 p-2.5 text-[11px] text-[#fde047] flex items-center justify-between gap-2"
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

        {session && (
          <div className="rounded-lg bg-[var(--surface-elevated)] border border-[var(--border-hairline)] p-2.5 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-secondary)]">
                Host:{' '}
                <strong className="text-[var(--text-primary)]">
                  {session.startedBy?.name || 'Developer'}
                </strong>
              </span>
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {session.debugAdapter}
              </span>
            </div>
            {participants.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-[var(--border-hairline)]">
                <Users className="w-3 h-3 text-[var(--text-muted)]" />
                {participants.map((p) => (
                  <span
                    key={p.userId}
                    className="px-1.5 py-0.5 rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] text-[10px] font-mono text-[var(--text-secondary)]"
                  >
                    {p.name} ({p.role === 'viewer' ? 'watching' : p.role})
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Scopes & Variables */}
        <section>
          <div className="flex items-center justify-between mb-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
              Variables {liveScopes.length > 0 ? `(${liveScopes.map((s) => s.name).join(', ')})` : ''}
            </h3>
          </div>
          {session && Object.keys(displayedVariables).length > 0 ? (
            <div className="rounded-lg bg-[#08080C] border border-[var(--border-hairline)] p-2.5 font-mono space-y-1">
              {Object.entries(displayedVariables).map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-2">
                  <span className="text-[#93c5fd]">{k}</span>
                  <span className="text-[var(--text-secondary)] truncate">{String(v)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[var(--text-muted)]">
              {session ? 'Waiting for paused stack frame variables.' : 'No active session variables.'}
            </p>
          )}
        </section>

        {/* Watch Expressions */}
        <section>
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
            Watch
          </h3>
          {permissions.canDebug && (
            <div className="flex gap-1.5 mb-2">
              <input
                type="text"
                value={newWatch}
                onChange={(e) => setNewWatch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddWatch();
                  }
                }}
                placeholder="Evaluate & watch expression…"
                className="flex-1 rounded bg-[#08080C] border border-[var(--border-hairline)] px-2 py-1 text-[12px] font-mono text-[var(--text-primary)]"
              />
              <button
                type="button"
                onClick={handleAddWatch}
                aria-label="Add watch expression"
                className="px-2 rounded bg-[var(--surface-hover)] text-[var(--text-primary)] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {watchExprs.length > 0 && (
            <ul className="space-y-1 font-mono">
              {watchExprs.map((expr) => (
                <li
                  key={expr}
                  className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#08080C] border border-[var(--border-hairline)]"
                >
                  <div className="min-w-0 truncate">
                    <span className="text-[var(--text-primary)]">{expr}</span>
                    {watchResults[expr] !== undefined && (
                      <span className="text-[var(--text-muted)]"> = {watchResults[expr]}</span>
                    )}
                  </div>
                  {permissions.canDebug && (
                    <button
                      type="button"
                      onClick={() => handleRemoveWatch(expr)}
                      aria-label={`Remove watch ${expr}`}
                      className="text-[var(--text-muted)] hover:text-[#fca5a5] cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Call Stack */}
        <section>
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
            Call Stack
          </h3>
          {displayedStack.length > 0 ? (
            <ul className="space-y-1 font-mono">
              {displayedStack.map((frame) => (
                <li key={frame.id}>
                  <button
                    type="button"
                    onClick={() => onFocusLine?.(frame.file, frame.line)}
                    className="w-full px-2.5 py-1.5 rounded bg-[#08080C] border border-[var(--border-hairline)] hover:border-[var(--accent-primary)]/40 flex items-center justify-between cursor-pointer text-left"
                  >
                    <span className="text-[var(--text-primary)] truncate">{frame.name}</span>
                    <span className="text-[var(--text-muted)] shrink-0">
                      {frame.file}:{frame.line}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[var(--text-muted)]">No active call frames.</p>
          )}
        </section>

        {/* Breakpoints & Variants (condition / logMessage / enabled) */}
        <section>
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
            Breakpoints ({normalizedBreakpoints.length})
          </h3>
          {normalizedBreakpoints.length === 0 ? (
            <EmptyState
              title="No breakpoints set"
              description="Click the line gutter in the editor to add or remove breakpoints."
              className="p-4"
            />
          ) : (
            <ul className="space-y-1.5 font-mono">
              {normalizedBreakpoints.map((bp) => (
                <li
                  key={bp.line}
                  className="px-2.5 py-1.5 rounded bg-[#08080C] border border-[var(--border-hairline)] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {onUpdateBreakpoints && permissions.canDebug && (
                        <input
                          type="checkbox"
                          checked={bp.enabled !== false}
                          onChange={() => void toggleBreakpointEnabled(bp.line)}
                          aria-label={`Enable breakpoint line ${bp.line}`}
                        />
                      )}
                      <span
                        className={`truncate ${
                          bp.enabled === false
                            ? 'text-[var(--text-muted)] line-through'
                            : 'text-[var(--text-primary)]'
                        }`}
                      >
                        {activeFile?.name ?? 'File'} · Line {bp.line}
                      </span>
                    </div>

                    {permissions.canDebug && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        {onUpdateBreakpoints && (
                          <button
                            type="button"
                            onClick={() => {
                              if (editingBpLine === bp.line) {
                                setEditingBpLine(null);
                              } else {
                                setEditingBpLine(bp.line);
                                setBpConditionDraft(bp.condition || '');
                                setBpLogDraft(bp.logMessage || '');
                              }
                            }}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-hover)] text-[var(--text-secondary)] cursor-pointer"
                          >
                            Edit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onToggleBreakpoint(bp.line)}
                          aria-label={`Remove breakpoint line ${bp.line}`}
                          className="text-[var(--text-muted)] hover:text-[#fca5a5] cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  {(bp.condition || bp.logMessage) && editingBpLine !== bp.line && (
                    <div className="text-[10px] text-[#fde047] truncate">
                      {bp.condition ? `if (${bp.condition})` : ''}
                      {bp.condition && bp.logMessage ? ' · ' : ''}
                      {bp.logMessage ? `log: ${bp.logMessage}` : ''}
                    </div>
                  )}

                  {editingBpLine === bp.line && (
                    <div className="space-y-1 pt-1 border-t border-[var(--border-hairline)]">
                      <input
                        type="text"
                        value={bpConditionDraft}
                        onChange={(e) => setBpConditionDraft(e.target.value)}
                        placeholder="Condition (e.g. i > 3)"
                        className="w-full rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
                      />
                      <input
                        type="text"
                        value={bpLogDraft}
                        onChange={(e) => setBpLogDraft(e.target.value)}
                        placeholder="Log message (e.g. x={x})"
                        className="w-full rounded bg-[var(--surface-base)] border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
                      />
                      <div className="flex justify-end gap-1">
                        <GlassButton size="sm" variant="ghost" onClick={() => setEditingBpLine(null)}>
                          Cancel
                        </GlassButton>
                        <GlassButton
                          size="sm"
                          variant="primary"
                          onClick={() => void saveBreakpointVariant(bp.line)}
                        >
                          Save
                        </GlassButton>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Debug Console & REPL Evaluate */}
        <section>
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] mb-1.5">
            Debug Console
          </h3>
          <div className="rounded-lg bg-[#050507] border border-[var(--border-hairline)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)] space-y-1 max-h-32 overflow-y-auto">
            {consoleLog.map((line, i) => (
              <div key={i} className="whitespace-pre-wrap break-all">
                {line}
              </div>
            ))}
          </div>
          {session && permissions.canDebug && (
            <form onSubmit={handleEvaluateConsole} className="mt-1.5 flex gap-1.5">
              <input
                type="text"
                value={consoleInput}
                onChange={(e) => setConsoleInput(e.target.value)}
                placeholder="Evaluate expression in frame…"
                aria-label="Evaluate debug expression"
                className="flex-1 rounded bg-[#08080C] border border-[var(--border-hairline)] px-2 py-1 text-[11px] font-mono text-[var(--text-primary)]"
              />
              <GlassButton type="submit" size="sm" variant="ghost">
                Eval
              </GlassButton>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
