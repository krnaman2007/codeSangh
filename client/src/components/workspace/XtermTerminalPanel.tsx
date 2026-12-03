import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { AlertCircle, Lock, RefreshCw, Terminal as TerminalIcon, Trash2 } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import { featureFlags } from '../../config/features';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { useUiStore } from '../../state/uiStore';
import { GlassButton, StatusChip } from '../ui';

interface XtermTerminalPanelProps {
  projectId: string;
  projectName: string;
  permissions: WorkspaceCapabilities;
  socket: Socket | null;
  socketConnected: boolean;
  isVisible?: boolean;
  featureEnabled?: boolean;
}

export function XtermTerminalPanel({
  projectId,
  projectName,
  permissions,
  socket,
  socketConnected,
  isVisible = true,
  featureEnabled = featureFlags.terminalSocket,
}: XtermTerminalPanelProps) {
  const { pushToast } = useUiStore();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lineBufferRef = useRef('');
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1);
  const initializedBannerRef = useRef<string | null>(null);

  const [mode, setMode] = useState<'container' | 'virtual'>('virtual');
  const [cwd, setCwd] = useState<string>('/');
  const modeRef = useRef<'container' | 'virtual'>('virtual');
  modeRef.current = mode;

  const slug =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  const promptRef = useRef<string>(`codesangh:${slug}:~ $ `);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const socketRef = useRef<Socket | null>(socket);
  socketRef.current = socket;
  const socketConnectedRef = useRef(socketConnected);
  socketConnectedRef.current = socketConnected;
  const canUseRef = useRef(permissions.canUseTerminal);
  canUseRef.current = permissions.canUseTerminal;
  const featureEnabledRef = useRef(featureEnabled);
  featureEnabledRef.current = featureEnabled;

  const replaceCurrentInputLine = (term: Terminal, nextVal: string) => {
    const prevLen = lineBufferRef.current.length;
    if (prevLen > 0) {
      term.write('\b \b'.repeat(prevLen));
    }
    lineBufferRef.current = nextVal;
    if (nextVal) {
      term.write(nextVal);
    }
  };

  useEffect(() => {
    if (!featureEnabled || !hostRef.current) return;

    const term = new Terminal({
      cursorBlink: permissions.canUseTerminal,
      disableStdin: !permissions.canUseTerminal,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 12,
      lineHeight: 1.45,
      theme: {
        background: '#050507',
        foreground: '#E4E4E7',
        cursor: '#5E5CE6',
        selectionBackground: 'rgba(94, 92, 230, 0.35)',
        red: '#EF4444',
        green: '#22C55E',
        yellow: '#EAB308',
        blue: '#60A5FA',
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(hostRef.current);
    try {
      fitAddon.fit();
    } catch {
      // Ignore fit errors when hidden
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    if (initializedBannerRef.current !== projectId) {
      initializedBannerRef.current = projectId;
      term.writeln(`\x1b[1mCodeSangh Integrated Terminal\x1b[0m — ${projectName}`);
      if (!permissions.canUseTerminal) {
        term.writeln('\x1b[33mViewer Mode: terminal input is disabled.\x1b[0m');
      } else {
        term.writeln('Type "help" for virtual shell commands (ls, cd, pwd, cat, tree, run <file>, clear).');
      }
    }

    const dataDisposable = term.onData((data) => {
      if (!featureEnabledRef.current || !canUseRef.current) return;

      const activeSocket = socketRef.current;
      const connected = socketConnectedRef.current && Boolean(activeSocket?.connected);

      if (!connected || !activeSocket) {
        if (data === '\r') {
          term.write('\r\n\x1b[33m[Offline] Terminal socket disconnected. Reconnecting…\x1b[0m\r\n');
        }
        return;
      }

      if (modeRef.current === 'container') {
        activeSocket.emit('terminal:input', { projectId: projectIdRef.current, data });
        return;
      }

      // Virtual shell client-side line editor (submits full command on Enter over terminal:input)
      if (data === '\r') {
        const cmd = lineBufferRef.current.trim();
        lineBufferRef.current = '';
        historyIdxRef.current = -1;
        term.write('\r\n');

        if (cmd) {
          historyRef.current.push(cmd);
          if (historyRef.current.length > 100) historyRef.current.shift();
        }

        activeSocket.emit(
          'terminal:input',
          { projectId: projectIdRef.current, data: `${cmd}\n` },
          (ack?: { ok: boolean; code?: string; message?: string; prompt?: string }) => {
            if (ack && !ack.ok) {
              term.writeln(`\x1b[31m[${ack.code || 'ERROR'}] ${ack.message || 'Command rejected'}\x1b[0m`);
              term.write(promptRef.current);
            }
          }
        );
      } else if (data === '\u007F') {
        if (lineBufferRef.current.length > 0) {
          lineBufferRef.current = lineBufferRef.current.slice(0, -1);
          term.write('\b \b');
        }
      } else if (data === '\u0003') {
        lineBufferRef.current = '';
        historyIdxRef.current = -1;
        activeSocket.emit('terminal:input', { projectId: projectIdRef.current, data: '\u0003' });
      } else if (data === '\x1b[A') {
        // Arrow Up: older history item
        if (historyRef.current.length === 0) return;
        const nextIdx =
          historyIdxRef.current < 0
            ? historyRef.current.length - 1
            : Math.max(0, historyIdxRef.current - 1);
        historyIdxRef.current = nextIdx;
        replaceCurrentInputLine(term, historyRef.current[nextIdx] || '');
      } else if (data === '\x1b[B') {
        // Arrow Down: newer history item
        if (historyIdxRef.current < 0) return;
        const nextIdx = historyIdxRef.current + 1;
        if (nextIdx >= historyRef.current.length) {
          historyIdxRef.current = -1;
          replaceCurrentInputLine(term, '');
        } else {
          historyIdxRef.current = nextIdx;
          replaceCurrentInputLine(term, historyRef.current[nextIdx] || '');
        }
      } else if (data >= ' ') {
        lineBufferRef.current += data;
        term.write(data);
      }
    });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            try {
              fitAddon.fit();
            } catch {
              return;
            }
            const activeSocket = socketRef.current;
            if (activeSocket && socketConnectedRef.current && activeSocket.connected && canUseRef.current) {
              activeSocket.emit('terminal:resize', {
                projectId: projectIdRef.current,
                cols: term.cols,
                rows: term.rows,
              });
            }
          })
        : null;
    resizeObserver?.observe(hostRef.current);

    return () => {
      resizeObserver?.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [projectId, projectName, permissions.canUseTerminal, featureEnabled]);

  // Re-fit xterm when hidden panel / tab becomes visible again
  useEffect(() => {
    if (!isVisible || !fitRef.current || !termRef.current) return;
    try {
      fitRef.current.fit();
      if (socket && socketConnected && permissions.canUseTerminal) {
        socket.emit('terminal:resize', {
          projectId,
          cols: termRef.current.cols,
          rows: termRef.current.rows,
        });
      }
    } catch {
      // Ignore layout fit timing errors
    }
  }, [isVisible, projectId, socket, socketConnected, permissions.canUseTerminal]);

  // Bind socket listeners and open/re-open terminal session upon connect/reconnect
  useEffect(() => {
    if (!featureEnabled || !socket || !socketConnected || !permissions.canUseTerminal) {
      setMode('virtual');
      return;
    }

    const handleReady = (payload: {
      projectId?: string;
      mode?: 'virtual' | 'container' | 'pty';
      cwd?: string;
      prompt?: string;
    }) => {
      if (payload?.projectId && payload.projectId !== projectId) return;
      const normalizedMode =
        payload?.mode === 'container' || payload?.mode === 'pty' ? 'container' : 'virtual';
      setMode(normalizedMode);
      if (payload?.cwd) setCwd(payload.cwd);
      if (payload?.prompt) promptRef.current = payload.prompt;
      if (normalizedMode === 'virtual' && termRef.current) {
        termRef.current.write(payload?.prompt || promptRef.current);
      }
    };

    const handleOutput = (payload: {
      projectId?: string;
      data?: string;
      clear?: boolean;
      cwd?: string;
      prompt?: string;
    }) => {
      if (payload?.projectId && payload.projectId !== projectId) return;
      if (payload?.cwd) setCwd(payload.cwd);
      if (payload?.prompt) promptRef.current = payload.prompt;
      if (!termRef.current) return;
      if (payload?.clear) {
        termRef.current.clear();
      }
      if (payload?.data) {
        termRef.current.write(payload.data);
      }
    };

    const handleClosed = (payload: { projectId?: string; reason?: string }) => {
      if (payload?.projectId && payload.projectId !== projectId) return;
      const wasContainer = modeRef.current === 'container';
      setMode('virtual');
      if (wasContainer && termRef.current) {
        termRef.current.writeln(
          `\r\n\x1b[33m[Container shell closed${payload?.reason ? `: ${payload.reason}` : ''}]\x1b[0m`
        );
        socket.emit('terminal:open', {
          projectId,
          cols: termRef.current.cols,
          rows: termRef.current.rows,
          mode: 'virtual',
        });
      }
    };

    socket.on('terminal:ready', handleReady);
    socket.on('terminal:output', handleOutput);
    socket.on('terminal:closed', handleClosed);

    // Automatically open virtual/container terminal session when connected
    const cols = termRef.current?.cols || 80;
    const rows = termRef.current?.rows || 24;
    socket.emit(
      'terminal:open',
      { projectId, cols, rows, mode: 'auto' },
      (ack?: {
        ok: boolean;
        mode?: 'virtual' | 'container' | 'pty';
        cwd?: string;
        prompt?: string;
        code?: string;
        message?: string;
      }) => {
        if (!ack?.ok && ack?.message && termRef.current) {
          termRef.current.writeln(`\r\n\x1b[33m[${ack.code || 'UNAVAILABLE'}] ${ack.message}\x1b[0m`);
        }
      }
    );

    return () => {
      socket.off('terminal:ready', handleReady);
      socket.off('terminal:output', handleOutput);
      socket.off('terminal:closed', handleClosed);
    };
  }, [featureEnabled, projectId, socket, socketConnected, permissions.canUseTerminal]);

  const handleRequestContainer = () => {
    if (!featureEnabled || !socket || !socketConnected || !permissions.canUseTerminal || !termRef.current) {
      return;
    }
    socket.emit(
      'terminal:open',
      {
        projectId,
        cols: termRef.current.cols,
        rows: termRef.current.rows,
        mode: 'container',
      },
      (ack?: { ok: boolean; code?: string; message?: string }) => {
        if (!ack?.ok) {
          const msg = ack?.message || 'Container terminal unavailable.';
          termRef.current?.writeln(`\r\n\x1b[33m[${ack?.code || 'UNAVAILABLE'}] ${msg}\x1b[0m`);
          termRef.current?.write(promptRef.current);
          pushToast('Container shell unavailable', 'error', msg);
        }
      }
    );
    termRef.current.focus();
  };

  if (!featureEnabled) {
    return (
      <div
        className="flex-1 min-h-0 flex flex-col items-center justify-center p-6 text-center bg-[#050507]"
        role="region"
        aria-label="Integrated workspace terminal unavailable"
      >
        <div className="inline-flex items-center gap-2 text-[12px] font-medium text-[var(--text-secondary)]">
          <AlertCircle className="w-4 h-4 text-[var(--text-muted)]" />
          <span>Integrated Terminal is disabled (`VITE_FEATURE_TERMINAL_SOCKET=false`).</span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#050507]">
      <div className="px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[#08080C] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2">
          <TerminalIcon className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
          <StatusChip tone={mode === 'container' ? 'success' : 'neutral'}>
            {mode === 'container' ? 'Container Shell' : 'Virtual Shell'}
          </StatusChip>
          <span className="text-[11px] font-mono text-[var(--text-muted)]">{cwd}</span>
          {!permissions.canUseTerminal && (
            <span className="inline-flex items-center gap-1 text-[11px] text-[#fde047]">
              <Lock className="w-3 h-3" />
              <span>{permissions.denialReason('useTerminal')}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {socketConnected && mode === 'virtual' && permissions.canUseTerminal && (
            <GlassButton size="sm" variant="ghost" onClick={handleRequestContainer}>
              <RefreshCw className="w-3 h-3" />
              <span>Attach Container</span>
            </GlassButton>
          )}
          <button
            type="button"
            onClick={() => {
              termRef.current?.clear();
              if (permissions.canUseTerminal && termRef.current && modeRef.current === 'virtual') {
                termRef.current.write(promptRef.current);
              }
            }}
            aria-label="Clear terminal"
            title="Clear terminal"
            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div
        ref={hostRef}
        tabIndex={0}
        aria-label="Integrated workspace terminal"
        onClick={() => termRef.current?.focus()}
        className="flex-1 min-h-0 p-2 overflow-hidden focus:outline-none"
      />
    </div>
  );
}
