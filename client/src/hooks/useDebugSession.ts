import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import type {
  ApiDebugSession,
  DebugBreakpoint,
  DebugParticipant,
  DebugScopeInfo,
  DebugStackFrame,
} from '../api/debug.api';
import { ApiClientError } from '../api/errors';
import { useActiveDebugSessionQuery, useDebugMutations } from './useDebugAndGit';
import type { WorkspaceCapabilities } from './usePermissions';
import type { RealtimeConnectionState } from '../realtime/socketClient';
import { useUiStore } from '../state/uiStore';

export type DebugConsoleEntryKind =
  | 'info'
  | 'event'
  | 'output'
  | 'stderr'
  | 'input'
  | 'result'
  | 'warning'
  | 'error';

export interface DebugConsoleEntry {
  id: string;
  kind: DebugConsoleEntryKind;
  text: string;
  timestamp: string;
  meta?: string;
}

export type DebugConsolePhase =
  | 'no-session'
  | 'connecting'
  | 'disconnected'
  | 'paused'
  | 'running'
  | 'ended'
  | 'error';

export type DapCommandName =
  | 'continue'
  | 'next'
  | 'stepIn'
  | 'stepOut'
  | 'pause'
  | 'restart'
  | 'evaluate'
  | 'variables'
  | 'scopes'
  | 'stackTrace';

export interface DebugVariableItem {
  name: string;
  value: string;
  type?: string | null;
  variablesReference: number;
  evaluateName?: string | null;
}

export interface UseDebugSessionOptions {
  projectId: string;
  activeFile: { id: string; name: string; language: string } | null;
  breakpoints: Array<number | DebugBreakpoint>;
  permissions: WorkspaceCapabilities;
  socket: Socket | null;
  socketConnected: boolean;
  connectionState?: RealtimeConnectionState;
  enabled?: boolean;
}

export interface UseDebugSessionResult {
  session: ApiDebugSession | null;
  isLoadingSession: boolean;
  isJoining: boolean;
  isConnecting: boolean;
  isDisconnected: boolean;
  needsJoin: boolean;
  joinedSessionId: string | null;
  participants: DebugParticipant[];
  normalizedBreakpoints: DebugBreakpoint[];
  displayedStatus: string | null;
  displayedLine: number | null;
  displayedStack: DebugStackFrame[];
  displayedVariables: Record<string, unknown>;
  variableItems: DebugVariableItem[];
  liveScopes: DebugScopeInfo[];
  watchExprs: string[];
  watchResults: Record<string, string>;
  staleCode: boolean;
  lastEndedSummary: { reason?: string; exitCode?: number } | null;
  unavailableError: string | null;
  effectiveError: string | null;
  consolePhase: DebugConsolePhase;
  consoleEntries: DebugConsoleEntry[];
  evalHistory: string[];
  canEvaluate: boolean;
  startPending: boolean;
  stopPending: boolean;
  joinDebugSession: (targetSessionId: string) => void;
  handleStart: () => Promise<void>;
  handleStop: () => Promise<void>;
  handleDapCommand: (
    label: string,
    command: DapCommandName,
    commandArgs?: Record<string, unknown>,
    onResult?: (res: unknown) => void
  ) => void;
  handleAddWatch: (expression: string) => void;
  handleRemoveWatch: (expression: string) => void;
  evaluateExpression: (expression: string) => boolean;
  clearConsole: () => void;
  dismissError: () => void;
}

const MAX_CONSOLE_ENTRIES = 250;

export function useDebugSession({
  projectId,
  activeFile,
  breakpoints,
  permissions,
  socket,
  socketConnected,
  connectionState,
  enabled = true,
}: UseDebugSessionOptions): UseDebugSessionResult {
  const { pushToast } = useUiStore();
  const activeQuery = useActiveDebugSessionQuery(projectId, enabled);
  const { startSession, stopSession } = useDebugMutations(projectId);

  const entrySeqRef = useRef(0);
  const createEntry = useCallback(
    (kind: DebugConsoleEntryKind, text: string, meta?: string): DebugConsoleEntry => {
      entrySeqRef.current += 1;
      return {
        id: `dbg-log-${Date.now()}-${entrySeqRef.current}`,
        kind,
        text,
        timestamp: new Date().toISOString(),
        ...(meta ? { meta } : {}),
      };
    },
    []
  );

  const [unavailableError, setUnavailableError] = useState<string | null>(null);
  const [joinedSessionId, setJoinedSessionId] = useState<string | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [participants, setParticipants] = useState<DebugParticipant[]>([]);
  const [liveVariables, setLiveVariables] = useState<Record<string, unknown>>({});
  const [variableItems, setVariableItems] = useState<DebugVariableItem[]>([]);
  const [liveScopes, setLiveScopes] = useState<DebugScopeInfo[]>([]);
  const [liveStack, setLiveStack] = useState<DebugStackFrame[]>([]);
  const [liveLine, setLiveLine] = useState<number | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [lastEndedSummary, setLastEndedSummary] = useState<{
    reason?: string;
    exitCode?: number;
  } | null>(null);
  const [watchExprs, setWatchExprs] = useState<string[]>([]);
  const [watchResults, setWatchResults] = useState<Record<string, string>>({});
  const [staleCode, setStaleCode] = useState(false);
  const [evalHistory, setEvalHistory] = useState<string[]>([]);
  const [consoleEntries, setConsoleEntries] = useState<DebugConsoleEntry[]>(() => [
    {
      id: 'dbg-log-ready',
      kind: 'info',
      text: 'Debug console ready. Click a line gutter in the editor to manage persisted breakpoints.',
      timestamp: new Date().toISOString(),
    },
  ]);

  const appendEntries = useCallback((entries: DebugConsoleEntry[]) => {
    if (entries.length === 0) return;
    setConsoleEntries((prev) => [...prev, ...entries].slice(-MAX_CONSOLE_ENTRIES));
  }, []);

  const appendEntry = useCallback(
    (kind: DebugConsoleEntryKind, text: string, meta?: string) => {
      appendEntries([createEntry(kind, text, meta)]);
    },
    [appendEntries, createEntry]
  );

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
  const hydratedSessionIdRef = useRef<string | null>(null);
  const autoJoinAttemptedRef = useRef<string | null>(null);
  const joinTimeoutRef = useRef<number | null>(null);

  const clearJoinTimeout = useCallback(() => {
    if (joinTimeoutRef.current !== null) {
      window.clearTimeout(joinTimeoutRef.current);
      joinTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => clearJoinTimeout, [clearJoinTimeout]);

  // Reset room membership when socket disconnects
  useEffect(() => {
    if (!socketConnected) {
      clearJoinTimeout();
      setIsJoining(false);
      setJoinedSessionId(null);
      autoJoinAttemptedRef.current = null;
    }
  }, [socketConnected, clearJoinTimeout]);

  // Reset transient state if switching between projects
  const prevProjectIdRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    clearJoinTimeout();
    hydratedSessionIdRef.current = null;
    autoJoinAttemptedRef.current = null;
    setUnavailableError(null);
    setJoinedSessionId(null);
    setIsJoining(false);
    setParticipants([]);
    setLiveVariables({});
    setVariableItems([]);
    setLiveScopes([]);
    setLiveStack([]);
    setLiveLine(null);
    setLiveStatus(null);
    setLastEndedSummary(null);
    setWatchExprs([]);
    setWatchResults({});
    setStaleCode(false);
    setEvalHistory([]);
    setConsoleEntries([
      createEntry(
        'info',
        'Debug console ready. Click a line gutter in the editor to manage persisted breakpoints.'
      ),
    ]);
  }, [projectId, clearJoinTimeout, createEntry]);

  // Hydrate state from fetched active session snapshot (once per session id)
  useEffect(() => {
    if (!session) {
      setJoinedSessionId(null);
      setIsJoining(false);
      setParticipants([]);
      setLiveVariables({});
      setVariableItems([]);
      setLiveScopes([]);
      setLiveStack([]);
      setLiveLine(null);
      setStaleCode(false);
      hydratedSessionIdRef.current = null;
      autoJoinAttemptedRef.current = null;
      setLiveStatus((prev) => (prev === 'ended' ? prev : null));
      return;
    }

    if (hydratedSessionIdRef.current === session.id) return;
    hydratedSessionIdRef.current = session.id;

    setLastEndedSummary(null);
    setLiveVariables(session.variables ?? {});
    setLiveScopes(session.scopes ?? []);
    setLiveStack(session.callStack ?? []);
    setLiveLine(session.currentLine ?? null);
    setLiveStatus(session.status);
    setStaleCode(Boolean(session.staleCode));
    if (session.watchExpressions) setWatchExprs(session.watchExpressions);
    if (session.watchResults) setWatchResults(session.watchResults);

    if (session.outputTail) {
      const lines = session.outputTail.split(/\r?\n/).filter(Boolean);
      appendEntries(lines.map((line) => createEntry('output', line)));
    }
  }, [session, appendEntries, createEntry]);

  const joinDebugSession = useCallback(
    (targetSessionId: string) => {
      if (!socket || !socketConnected) {
        const msg = 'Realtime debug socket is disconnected.';
        setUnavailableError(msg);
        appendEntry('error', msg);
        pushToast('Debug unavailable', 'error', msg);
        return;
      }

      setUnavailableError(null);
      setIsJoining(true);
      clearJoinTimeout();
      joinTimeoutRef.current = window.setTimeout(() => {
        setIsJoining(false);
      }, 5000);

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
            variableItems?: DebugVariableItem[];
            scopes?: DebugScopeInfo[];
            callStack?: DebugStackFrame[];
            watchExpressions?: string[];
            watchResults?: Record<string, string>;
            outputTail?: string;
            staleCode?: boolean;
          };
        }) => {
          clearJoinTimeout();
          setIsJoining(false);
          if (!ack?.ok) {
            const msg = ack?.message || 'Could not join debug session.';
            setUnavailableError(msg);
            appendEntry('error', `[Join Failed] ${msg}`);
            pushToast('Debug join failed', 'error', msg);
            return;
          }

          setJoinedSessionId(targetSessionId);
          setLastEndedSummary(null);
          if (ack.participants) setParticipants(ack.participants);
          if (ack.state) {
            if (ack.state.status) setLiveStatus(ack.state.status);
            if (ack.state.currentLine !== undefined) setLiveLine(ack.state.currentLine);
            if (ack.state.variables) setLiveVariables(ack.state.variables);
            if (Array.isArray(ack.state.variableItems)) setVariableItems(ack.state.variableItems);
            if (ack.state.scopes) setLiveScopes(ack.state.scopes);
            if (ack.state.callStack) setLiveStack(ack.state.callStack);
            if (ack.state.watchExpressions) setWatchExprs(ack.state.watchExpressions);
            if (ack.state.watchResults) setWatchResults(ack.state.watchResults);
            if (ack.state.staleCode !== undefined) setStaleCode(Boolean(ack.state.staleCode));
            if (ack.state.outputTail) {
              const lines = ack.state.outputTail.split(/\r?\n/).filter(Boolean);
              appendEntries(lines.map((line) => createEntry('output', line)));
            }
          }
        }
      );
    },
    [socket, socketConnected, appendEntries, appendEntry, clearJoinTimeout, createEntry, pushToast]
  );

  // Auto-join active session so bottom Debug Console works even when left Debug panel is closed
  useEffect(() => {
    if (!session?.id || !socket || !socketConnected) return;
    if (!['starting', 'running', 'paused', 'active'].includes(session.status)) return;
    if (joinedSessionId === session.id || isJoining) return;
    if (autoJoinAttemptedRef.current === session.id) return;

    autoJoinAttemptedRef.current = session.id;
    joinDebugSession(session.id);
  }, [session?.id, session?.status, socket, socketConnected, joinedSessionId, isJoining, joinDebugSession]);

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
        if (Array.isArray(body.variableItems)) {
          setVariableItems(body.variableItems as DebugVariableItem[]);
        } else {
          setVariableItems([]);
        }
        if (body.watchResults && typeof body.watchResults === 'object') {
          setWatchResults(body.watchResults as Record<string, string>);
        }
        const actor = payload.by ? ` — stepped by ${payload.by}` : '';
        appendEntry(
          'event',
          `[Paused] ${String(body.reason || 'breakpoint')} at line ${String(body.line ?? '?')}${actor}`
        );
      } else if (payload.event === 'continued') {
        setLiveStatus('running');
        setLiveLine(null);
        setLiveStack([]);
        setLiveScopes([]);
        setLiveVariables({});
        setVariableItems([]);
        const actor = payload.by ? ` by ${payload.by}` : '';
        appendEntry('event', `[Running] Continued${actor}`);
      } else if (payload.event === 'output') {
        const text = String(body.output || '').trimEnd();
        const category = String(body.category || 'stdout').toLowerCase();
        if (text) {
          appendEntry(category === 'stderr' ? 'stderr' : 'output', text);
        }
      } else if (payload.event === 'stale') {
        setStaleCode(true);
        appendEntry(
          'warning',
          '[Warning] Code changed since session started — Restart to debug updated code.'
        );
      } else if (payload.event === 'restarted') {
        setStaleCode(false);
        setLiveStatus('running');
        const actor = payload.by ? ` by ${payload.by}` : '';
        appendEntry('event', `[Restarted] Session restarted${actor}`);
      } else if (payload.event === 'watch-updated') {
        if (Array.isArray(body.watchExpressions)) {
          setWatchExprs(body.watchExpressions as string[]);
        }
        if (body.watchResults && typeof body.watchResults === 'object') {
          setWatchResults(body.watchResults as Record<string, string>);
        }
      } else if (payload.event === 'error') {
        const msg = String(body.message || body.error || 'Debug runtime error.');
        setUnavailableError(msg);
        appendEntry('error', `[Error] ${msg}`);
      }
    };

    const handleEnded = (payload: { reason?: string; exitCode?: number }) => {
      clearJoinTimeout();
      setIsJoining(false);
      setJoinedSessionId(null);
      setLiveStatus('ended');
      setLiveLine(null);
      setLiveStack([]);
      setLiveScopes([]);
      setLiveVariables({});
      setVariableItems([]);
      setLastEndedSummary({
        reason: payload?.reason,
        exitCode: payload?.exitCode,
      });
      appendEntry(
        'event',
        `[Session Ended] ${payload?.reason || 'stopped'}${
          payload?.exitCode !== undefined ? ` (exit code ${payload.exitCode})` : ''
        }`
      );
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
  }, [socket, socketConnected, session?.id, activeQuery, appendEntry, clearJoinTimeout]);

  const handleStart = useCallback(async () => {
    if (!permissions.canDebug || !activeFile) return;
    setUnavailableError(null);
    setLastEndedSummary(null);
    try {
      const res = await startSession.mutateAsync({
        fileId: activeFile.id,
        breakpoints: normalizedBreakpoints,
      });
      appendEntry('event', `[Session Started] ${activeFile.name} (${res.session.debugAdapter})`);
      if (socket?.connected) {
        autoJoinAttemptedRef.current = res.session.id;
        joinDebugSession(res.session.id);
      }
      pushToast('Debug session started', 'success', `Adapter: ${res.session.debugAdapter}`);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'DEBUG_SESSION_ACTIVE') {
        const runningId = (err.details?.[0] as { activeSessionId?: string } | undefined)?.activeSessionId;
        if (runningId && socket?.connected) {
          autoJoinAttemptedRef.current = runningId;
          joinDebugSession(runningId);
          return;
        }
      }
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not start debug session.';
      setUnavailableError(msg);
      appendEntry('error', `[Start Failed] ${msg}`);
      pushToast('Debug unavailable', 'error', msg);
    }
  }, [
    permissions.canDebug,
    activeFile,
    startSession,
    normalizedBreakpoints,
    appendEntry,
    socket,
    joinDebugSession,
    pushToast,
  ]);

  const handleStop = useCallback(async () => {
    if (!session || !permissions.canDebug) return;
    try {
      await stopSession.mutateAsync(session.id);
      setJoinedSessionId(null);
      setLiveStatus('ended');
      setLastEndedSummary({ reason: 'stopped' });
      appendEntry('event', '[Session Stopped]');
      pushToast('Debug session stopped', 'info');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not stop debug session.';
      setUnavailableError(msg);
      appendEntry('error', `[Stop Failed] ${msg}`);
      pushToast('Stop failed', 'error', msg);
    }
  }, [session, permissions.canDebug, stopSession, appendEntry, pushToast]);

  const handleDapCommand = useCallback(
    (
      label: string,
      command: DapCommandName,
      commandArgs?: Record<string, unknown>,
      onResult?: (res: unknown) => void
    ) => {
      if (!session || !permissions.canDebug) return;
      if (!socket || !socketConnected) {
        const msg = 'Realtime debug socket is disconnected.';
        setUnavailableError(msg);
        appendEntry('error', `[${label} unavailable] ${msg}`);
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
            appendEntry('error', `[${label} unavailable] ${msg}`);
            pushToast('DAP step unavailable', 'error', msg);
            return;
          }
          setUnavailableError(null);
          onResult?.(ack.result);
        }
      );
    },
    [session, permissions.canDebug, socket, socketConnected, appendEntry, pushToast]
  );

  const handleAddWatch = useCallback(
    (expression: string) => {
      const expr = expression.trim();
      if (!expr || !permissions.canDebug) return;
      if (session && socketConnected) {
        handleDapCommand('Watch', 'evaluate', {
          expression: expr,
          context: 'watch',
          watchAction: 'add',
        });
      } else if (!watchExprs.includes(expr)) {
        setWatchExprs((prev) => [...prev, expr]);
      }
    },
    [permissions.canDebug, session, socketConnected, handleDapCommand, watchExprs]
  );

  const handleRemoveWatch = useCallback(
    (expression: string) => {
      if (session && socketConnected && permissions.canDebug) {
        handleDapCommand('Remove Watch', 'evaluate', {
          expression,
          watchAction: 'remove',
        });
      } else {
        setWatchExprs((prev) => prev.filter((x) => x !== expression));
      }
    },
    [session, socketConnected, permissions.canDebug, handleDapCommand]
  );

  const displayedStatus = liveStatus || session?.status || (lastEndedSummary ? 'ended' : null);
  const displayedLine = liveLine ?? session?.currentLine ?? null;
  const displayedStack = liveStack.length > 0 ? liveStack : session?.callStack ?? [];
  const displayedVariables =
    Object.keys(liveVariables).length > 0 ? liveVariables : session?.variables ?? {};
  const needsJoin = Boolean(
    session &&
      ['starting', 'running', 'paused', 'active'].includes(session.status) &&
      joinedSessionId !== session.id &&
      socketConnected
  );

  const canEvaluate = Boolean(
    permissions.canDebug &&
      session &&
      socketConnected &&
      displayedStatus !== 'ended' &&
      displayedStatus !== 'stopped' &&
      displayedStatus !== 'failed'
  );

  const evaluateExpression = useCallback(
    (expression: string): boolean => {
      const expr = expression.trim();
      if (!expr || !canEvaluate) return false;
      setEvalHistory((prev) => [expr, ...prev.filter((item) => item !== expr)].slice(0, 50));
      appendEntry('input', `> ${expr}`);
      handleDapCommand(
        'Evaluate',
        'evaluate',
        { expression: expr, context: 'repl' },
        (res) => {
          const obj = typeof res === 'object' && res !== null ? (res as Record<string, unknown>) : null;
          const resultText = obj && 'result' in obj ? String(obj.result) : String(res ?? '');
          const typeMeta = obj?.type ? String(obj.type) : undefined;
          appendEntry('result', resultText, typeMeta);
        }
      );
      return true;
    },
    [canEvaluate, appendEntry, handleDapCommand]
  );

  const clearConsole = useCallback(() => {
    setConsoleEntries([]);
  }, []);

  const dismissError = useCallback(() => {
    setUnavailableError(null);
  }, []);

  const isConnecting = Boolean(
    connectionState === 'connecting' ||
      connectionState === 'reconnecting' ||
      activeQuery.isLoading ||
      isJoining ||
      startSession.isPending
  );
  const isDisconnected = Boolean(
    !socketConnected && connectionState !== 'connecting' && connectionState !== 'reconnecting'
  );

  const sessionQueryError = activeQuery.isError
    ? activeQuery.error instanceof ApiClientError
      ? activeQuery.error.userMessage
      : 'Could not load debug session state.'
    : null;
  const effectiveError =
    unavailableError || sessionQueryError || (displayedStatus === 'failed' ? 'Debug session failed.' : null);

  let consolePhase: DebugConsolePhase = 'no-session';
  if (isConnecting && (!session || !socketConnected || isJoining)) {
    consolePhase = 'connecting';
  } else if (isDisconnected) {
    consolePhase = 'disconnected';
  } else if (displayedStatus === 'failed') {
    consolePhase = 'error';
  } else if (session && displayedStatus === 'paused') {
    consolePhase = 'paused';
  } else if (
    session &&
    (displayedStatus === 'running' || displayedStatus === 'active' || displayedStatus === 'starting')
  ) {
    consolePhase = 'running';
  } else if (displayedStatus === 'ended' || displayedStatus === 'stopped' || lastEndedSummary) {
    consolePhase = 'ended';
  } else if (effectiveError) {
    consolePhase = 'error';
  }

  return {
    session,
    isLoadingSession: activeQuery.isLoading,
    isJoining,
    isConnecting,
    isDisconnected,
    needsJoin,
    joinedSessionId,
    participants,
    normalizedBreakpoints,
    displayedStatus,
    displayedLine,
    displayedStack,
    displayedVariables,
    variableItems,
    liveScopes,
    watchExprs,
    watchResults,
    staleCode,
    lastEndedSummary,
    unavailableError,
    effectiveError,
    consolePhase,
    consoleEntries,
    evalHistory,
    canEvaluate,
    startPending: startSession.isPending,
    stopPending: stopSession.isPending,
    joinDebugSession,
    handleStart,
    handleStop,
    handleDapCommand,
    handleAddWatch,
    handleRemoveWatch,
    evaluateExpression,
    clearConsole,
    dismissError,
  };
}
