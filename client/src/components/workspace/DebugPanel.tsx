import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpFromLine,
  Bug,
  ChevronDown,
  ChevronRight,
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
import type { DebugBreakpoint } from '../../api/debug.api';
import {
  useDebugSession,
  type DebugVariableItem,
  type UseDebugSessionResult,
} from '../../hooks/useDebugSession';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import type { RealtimeConnectionState } from '../../realtime/socketClient';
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
  connectionState?: RealtimeConnectionState;
  debugSession?: UseDebugSessionResult;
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
  connectionState,
  debugSession: externalDebugSession,
}: DebugPanelProps) {
  const internalDebugSession = useDebugSession({
    projectId,
    activeFile,
    breakpoints,
    permissions,
    socket: externalDebugSession ? null : socket,
    socketConnected: externalDebugSession ? false : socketConnected,
    connectionState,
    enabled: !externalDebugSession,
  });
  const dbg = externalDebugSession ?? internalDebugSession;

  const [newWatch, setNewWatch] = useState('');
  const [consoleInput, setConsoleInput] = useState('');
  const [editingBpLine, setEditingBpLine] = useState<number | null>(null);
  const [bpConditionDraft, setBpConditionDraft] = useState('');
  const [bpLogDraft, setBpLogDraft] = useState('');
  const [expandedRefs, setExpandedRefs] = useState<Record<number, boolean>>({});
  const [childVars, setChildVars] = useState<Record<number, DebugVariableItem[]>>({});
  const [loadingRefs, setLoadingRefs] = useState<Record<number, boolean>>({});
  const consoleBoxRef = useRef<HTMLDivElement | null>(null);

  const {
    session,
    isDisconnected,
    needsJoin,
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
    effectiveError,
    consoleEntries,
    canEvaluate,
    startPending,
    stopPending,
    joinDebugSession,
    handleStart,
    handleStop,
    handleDapCommand,
    handleAddWatch,
    handleRemoveWatch,
    evaluateExpression,
    clearConsole,
  } = dbg;

  useEffect(() => {
    setExpandedRefs({});
    setChildVars({});
    setLoadingRefs({});
  }, [displayedLine, displayedStatus, session?.id]);

  const toggleVariableExpand = (variablesReference: number) => {
    if (!variablesReference || variablesReference <= 0) return;
    const isExpanded = Boolean(expandedRefs[variablesReference]);
    setExpandedRefs((prev) => ({ ...prev, [variablesReference]: !isExpanded }));
    if (!isExpanded && !childVars[variablesReference] && !loadingRefs[variablesReference]) {
      setLoadingRefs((prev) => ({ ...prev, [variablesReference]: true }));
      handleDapCommand(
        'Variables',
        'variables',
        { variablesReference },
        (res) => {
          const obj = typeof res === 'object' && res !== null ? (res as { variables?: DebugVariableItem[] }) : null;
          const items = Array.isArray(obj?.variables) ? obj.variables : [];
          setChildVars((prev) => ({ ...prev, [variablesReference]: items }));
          setLoadingRefs((prev) => ({ ...prev, [variablesReference]: false }));
        }
      );
    }
  };

  const renderVariableNode = (item: DebugVariableItem, depth = 0) => {
    const canExpand = item.variablesReference > 0;
    const isExpanded = Boolean(expandedRefs[item.variablesReference]);
    const children = childVars[item.variablesReference] || [];
    const isLoading = Boolean(loadingRefs[item.variablesReference]);

    return (
      <div key={`${depth}-${item.name}-${item.variablesReference}`} style={{ paddingLeft: `${depth * 12}px` }}>
        <div className="flex items-center justify-between gap-2 py-0.5">
          <div className="flex items-center gap-1 min-w-0">
            {canExpand ? (
              <button
                type="button"
                onClick={() => toggleVariableExpand(item.variablesReference)}
                aria-label={`Toggle ${item.name}`}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              >
                {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              </button>
            ) : (
              <span className="w-3 shrink-0" />
            )}
            <span className="text-[#93c5fd] truncate">{item.name}</span>
            {item.type && (
              <span className="text-[10px] text-[var(--text-muted)] shrink-0">:{item.type}</span>
            )}
          </div>
          <span className="text-[var(--text-secondary)] truncate">{String(item.value)}</span>
        </div>
        {canExpand && isExpanded && (
          <div className="space-y-0.5">
            {isLoading ? (
              <p className="text-[10px] text-[var(--text-muted)] pl-4">Loading…</p>
            ) : children.length === 0 ? (
              <p className="text-[10px] text-[var(--text-muted)] pl-4">(empty)</p>
            ) : (
              children.map((child) => renderVariableNode(child, depth + 1))
            )}
          </div>
        )}
      </div>
    );
  };

  const controlsUnavailable =
    isDisconnected ||
    displayedStatus === 'starting' ||
    displayedStatus === 'ended' ||
    displayedStatus === 'failed';
  const stepDisabled = controlsUnavailable || (displayedStatus !== 'paused' && displayedStatus !== null);
  const pauseDisabled = controlsUnavailable || displayedStatus === 'paused';

  useEffect(() => {
    if (consoleBoxRef.current) {
      consoleBoxRef.current.scrollTop = consoleBoxRef.current.scrollHeight;
    }
  }, [consoleEntries.length]);

  const onSubmitWatch = () => {
    const expr = newWatch.trim();
    if (!expr || !permissions.canDebug) return;
    setNewWatch('');
    handleAddWatch(expr);
  };

  const handleEvaluateConsole = (e: FormEvent) => {
    e.preventDefault();
    if (evaluateExpression(consoleInput)) {
      setConsoleInput('');
    }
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

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--surface-base)]">
      {/* Debug Header & Toolbar */}
      <div className="border-b border-[var(--border-hairline)] shrink-0">
        <div className="px-3 py-2 flex items-center justify-between gap-2">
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

          <div className="flex items-center gap-1.5 shrink-0">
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
                  loading={startPending}
                  onClick={() => void handleStart()}
                >
                  <Play className="w-3 h-3" />
                  <span>Start</span>
                </GlassButton>
              </Tooltip>
            ) : (
              <GlassButton
                size="sm"
                variant="danger"
                loading={stopPending}
                onClick={() => void handleStop()}
              >
                <Square className="w-3 h-3" />
                <span>Stop</span>
              </GlassButton>
            )}
          </div>
        </div>

        {session && permissions.canDebug && (
          <div className="px-3 py-1.5 border-t border-[var(--border-hairline)] flex items-center gap-1 flex-wrap bg-[var(--surface-canvas)]/40">
            <button
              type="button"
              title="Continue (F5)"
              aria-label="Continue"
              disabled={stepDisabled}
              onClick={() => handleDapCommand('Continue', 'continue')}
              className="p-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Play className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="Pause"
              aria-label="Pause"
              disabled={pauseDisabled}
              onClick={() => handleDapCommand('Pause', 'pause')}
              className="p-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Pause className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="Step Over (F10)"
              aria-label="Step Over"
              disabled={stepDisabled}
              onClick={() => handleDapCommand('Step Over', 'next')}
              className="p-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="Step Into (F11)"
              aria-label="Step Into"
              disabled={stepDisabled}
              onClick={() => handleDapCommand('Step Into', 'stepIn')}
              className="p-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="Step Out (Shift+F11)"
              aria-label="Step Out"
              disabled={stepDisabled}
              onClick={() => handleDapCommand('Step Out', 'stepOut')}
              className="p-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ArrowUpFromLine className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="Restart Session"
              aria-label="Restart"
              disabled={controlsUnavailable}
              onClick={() => handleDapCommand('Restart', 'restart')}
              className="p-1.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4 text-[12px]">
        {effectiveError && (
          <div
            role="alert"
            className="rounded-lg bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] p-2.5 text-[11px] text-[#fca5a5] flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Debugger runtime unavailable</p>
              <p className="text-[var(--text-primary)] mt-0.5">{effectiveError}</p>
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
          {session && (variableItems.length > 0 || Object.keys(displayedVariables).length > 0) ? (
            <div className="rounded-lg bg-[#08080C] border border-[var(--border-hairline)] p-2.5 font-mono space-y-1">
              {variableItems.length > 0
                ? variableItems.map((item) => renderVariableNode(item, 0))
                : Object.entries(displayedVariables).map(([k, v]) => (
                    <div key={k} className="flex items-center justify-between gap-2">
                      <span className="text-[#93c5fd]">{k}</span>
                      <span className="text-[var(--text-secondary)] truncate">{String(v)}</span>
                    </div>
                  ))}
            </div>
          ) : (
            <p className="text-[var(--text-muted)]">
              {session
                ? displayedStatus === 'paused'
                  ? 'No local variables defined in this frame yet.'
                  : 'Waiting for paused stack frame variables.'
                : 'No active session variables.'}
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
                    onSubmitWatch();
                  }
                }}
                placeholder="Evaluate & watch expression…"
                className="flex-1 rounded bg-[#08080C] border border-[var(--border-hairline)] px-2 py-1 text-[12px] font-mono text-[var(--text-primary)]"
              />
              <button
                type="button"
                onClick={onSubmitWatch}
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

        {/* Debug Console & REPL Evaluate (shared with bottom Debug Console tab) */}
        <section>
          <div className="flex items-center justify-between mb-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
              Debug Console
            </h3>
            {consoleEntries.length > 0 && (
              <button
                type="button"
                onClick={clearConsole}
                aria-label="Clear debug panel console"
                className="text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
          <div
            ref={consoleBoxRef}
            className="rounded-lg bg-[#050507] border border-[var(--border-hairline)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)] space-y-1 max-h-36 overflow-y-auto"
          >
            {consoleEntries.length === 0 ? (
              <p className="text-[var(--text-muted)]">Console cleared.</p>
            ) : (
              consoleEntries.map((entry) => (
                <div
                  key={entry.id}
                  className={`whitespace-pre-wrap break-all ${
                    entry.kind === 'error' || entry.kind === 'stderr'
                      ? 'text-[#fca5a5]'
                      : entry.kind === 'warning'
                        ? 'text-[#fde047]'
                        : entry.kind === 'input'
                          ? 'text-[#93c5fd]'
                          : entry.kind === 'result'
                            ? 'text-[#86efac]'
                            : ''
                  }`}
                >
                  {entry.text}
                </div>
              ))
            )}
          </div>
          {canEvaluate && (
            <form onSubmit={handleEvaluateConsole} className="mt-1.5 flex gap-1.5">
              <input
                type="text"
                value={consoleInput}
                onChange={(e) => setConsoleInput(e.target.value)}
                placeholder="Evaluate expression in frame…"
                aria-label="Evaluate debug expression in sidebar"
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
