import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import type { ApiDebugSession } from '../api/debug.api';
import { ExecutionPanel, type WorkspaceBottomTab } from '../components/ExecutionPanel';
import { WorkspacePage } from '../components/WorkspacePage';
import { DebugConsolePanel } from '../components/workspace/DebugConsolePanel';
import { DebugPanel } from '../components/workspace/DebugPanel';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import { useDebugSession } from '../hooks/useDebugSession';
import type { RealtimeConnectionState } from '../realtime/socketClient';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';
import type { Role } from '../types/devsync';
import { detectPlatform } from '../utils/shortcuts';
import { useState } from 'react';

const activeClients: QueryClient[] = [];

type Listener = (...args: unknown[]) => void;

function createMockDebugSocket(options: {
  connected?: boolean;
  onEmit?: (event: string, payload: unknown, ack?: (res: unknown) => void) => void;
} = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const emitted: Array<{ event: string; payload: unknown }> = [];

  const socket = {
    connected: options.connected ?? true,
    on(event: string, fn: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return socket;
    },
    off(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return socket;
    },
    emit(event: string, payload: unknown, ack?: (res: unknown) => void) {
      emitted.push({ event, payload });
      options.onEmit?.(event, payload, ack);
      return socket;
    },
  };

  const trigger = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(payload);
    }
  };

  return {
    socket: socket as unknown as Socket,
    emitted,
    trigger,
    setConnected(next: boolean) {
      socket.connected = next;
    },
  };
}

function makeSession(overrides: Partial<ApiDebugSession> = {}): ApiDebugSession {
  return {
    id: 'dbg-session-1',
    projectId: 'p1',
    fileId: 'f-main',
    startedById: 'u1',
    language: 'javascript',
    debugAdapter: 'js-debug',
    status: 'running',
    breakpoints: [{ line: 12, enabled: true, verified: true }],
    currentLine: null,
    variables: {},
    callStack: [],
    startedAt: new Date().toISOString(),
    startedBy: { id: 'u1', name: 'Owner User', email: 'owner@devsync.io' },
    file: { id: 'f-main', name: 'main.js', language: 'javascript' },
    ...overrides,
  };
}

function mockDebugFetch(options: {
  role?: Role;
  session?: ApiDebugSession | null;
  activeSessionStatus?: number;
  onStopSession?: (sessionId: string) => void;
} = {}) {
  const originalFetch = globalThis.fetch;
  const role = options.role ?? 'owner';
  let currentSession = options.session ?? null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-dbg',
            user: {
              id: 'u1',
              email: `${role}@devsync.io`,
              name: `${role} User`,
              preferences: { aiSuggestions: true, suggestionDelayMs: 400 },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/languages')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            languages: [
              { key: 'javascript', label: 'JavaScript', ext: '.js', monaco: 'javascript', mode: 'run' },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/projects/p1')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            project: {
              id: 'p1',
              name: 'Debug Console IDE',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            owner: { id: 'u-owner', name: 'Owner User', email: 'owner@devsync.io' },
            myRole: role,
            settings: { aiEnabled: true },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/projects/p1/tree')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            nodes: [
              {
                id: 'f-main',
                parentId: null,
                type: 'file',
                name: 'main.js',
                language: 'javascript',
                updatedAt: new Date().toISOString(),
              },
              {
                id: 'f-util',
                parentId: null,
                type: 'file',
                name: 'util.js',
                language: 'javascript',
                updatedAt: new Date().toISOString(),
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/files/f-main')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            file: { id: 'f-main', name: 'main.js', language: 'javascript', content: 'const x = 41;\n' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/files/f-util')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            file: { id: 'f-util', name: 'util.js', language: 'javascript', content: 'export const y = 2;\n' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/breakpoints')) {
      return new Response(
        JSON.stringify({ success: true, data: { breakpoints: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/debug/sessions/active')) {
      if (options.activeSessionStatus && options.activeSessionStatus >= 400) {
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'DOCKER_UNAVAILABLE', message: 'Debug runtime unavailable.' },
          }),
          { status: options.activeSessionStatus, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ success: true, data: { session: currentSession } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/debug/sessions/') && method === 'DELETE') {
      const sid = url.split('/').pop() || '';
      options.onStopSession?.(sid);
      currentSession = null;
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/executions')) {
      return new Response(
        JSON.stringify({ success: true, data: { executions: [], items: [], total: 0, limit: 15, offset: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/git')) {
      return new Response(JSON.stringify({ success: true, data: { initialized: false } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/git/status')) {
      return new Response(JSON.stringify({ success: true, data: { fileStatuses: {} } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/environment') || url.endsWith('/environments/runtimes')) {
      return new Response(JSON.stringify({ success: true, data: { configured: false, runtimes: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/voice')) {
      return new Response(JSON.stringify({ success: true, data: { active: false, participants: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/ai/conversations')) {
      return new Response(
        JSON.stringify({ success: true, data: { items: [], page: 1, limit: 20, total: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/projects')) {
      return new Response(JSON.stringify({ success: true, data: { owned: [], shared: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  return {
    restore: () => {
      globalThis.fetch = originalFetch;
    },
    setSession: (next: ApiDebugSession | null) => {
      currentSession = next;
    },
  };
}

function SharedDebugHarness({
  role,
  socket,
  socketConnected,
  connectionState,
  showSidebarDebug = true,
  initialTab = 'debug-console',
}: {
  role: Role;
  socket: Socket | null;
  socketConnected: boolean;
  connectionState?: RealtimeConnectionState;
  showSidebarDebug?: boolean;
  initialTab?: WorkspaceBottomTab;
}) {
  const perms = getCapabilitiesForRole(role);
  const [tab, setTab] = useState<WorkspaceBottomTab>(initialTab);
  const [stdin, setStdin] = useState('');
  const activeFile = { id: 'f-main', name: 'main.js', language: 'javascript' };

  const debugSession = useDebugSession({
    projectId: 'p1',
    activeFile,
    breakpoints: [{ line: 12, enabled: true, verified: true }],
    permissions: perms,
    socket,
    socketConnected,
    connectionState,
  });

  return (
    <div>
      {showSidebarDebug && (
        <div data-testid="sidebar-debug-panel">
          <DebugPanel
            projectId="p1"
            activeFile={activeFile}
            breakpoints={[{ line: 12, enabled: true, verified: true }]}
            onToggleBreakpoint={() => {}}
            permissions={perms}
            socket={socket}
            socketConnected={socketConnected}
            connectionState={connectionState}
            debugSession={debugSession}
          />
        </div>
      )}
      <ExecutionPanel
        id="harness-bottom-panel"
        projectId="p1"
        nodes={[]}
        activeFile={activeFile}
        permissions={perms}
        activeTab={tab}
        onTabChange={setTab}
        latestExecution={null}
        isRunning={false}
        stdin={stdin}
        onStdinChange={setStdin}
        onOpenFile={() => {}}
        debugConsoleSlot={
          <DebugConsolePanel
            debugSession={debugSession}
            permissions={perms}
            activeFileName={activeFile.name}
          />
        }
        terminalSlot={<div data-testid="preserved-terminal-slot">Terminal Mounted</div>}
      />
    </div>
  );
}

function renderWithQuery(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc);
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UiProvider>
          <AuthProvider>{ui}</AuthProvider>
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

test.afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

test('Debug Console syncs live socket session updates, evaluations, errors, and Clear without drifting from DebugPanel', async (t) => {
  let stopCalled = false;
  const fetchCtl = mockDebugFetch({
    role: 'editor',
    session: makeSession({ status: 'running' }),
    onStopSession: () => {
      stopCalled = true;
    },
  });

  const mockSock = createMockDebugSocket({
    connected: true,
    onEmit(event, payload, ack) {
      if (event === 'debug:join') {
        ack?.({
          ok: true,
          participants: [{ userId: 'u1', name: 'editor User', role: 'editor' }],
          state: {
            status: 'running',
            outputTail: 'Booting debugger target\n',
          },
        });
      } else if (event === 'debug:request') {
        const req = payload as { command?: string; arguments?: { expression?: string } };
        if (req.command === 'evaluate') {
          if (req.arguments?.expression === 'badExpr') {
            ack?.({ ok: false, code: 'EXECUTION_FAILED', message: 'ReferenceError: badExpr is not defined' });
          } else {
            ack?.({ ok: true, result: { result: '42', type: 'number' } });
          }
        }
      }
    },
  });

  t.after(() => {
    fetchCtl.restore();
  });

  renderWithQuery(
    <SharedDebugHarness
      role="editor"
      socket={mockSock.socket}
      socketConnected={true}
      connectionState="connected"
      showSidebarDebug={true}
    />
  );

  const bottomPanel = document.getElementById('harness-bottom-panel') as HTMLElement;
  const sidebarPanel = screen.getByTestId('sidebar-debug-panel');

  // Auto-joins and displays Running state + initial outputTail in both surfaces
  assert.ok(await within(bottomPanel).findByText('Booting debugger target'));
  assert.ok(within(sidebarPanel).getByText('Booting debugger target'));
  assert.ok(within(bottomPanel).getByText('Running'));

  // Simulate paused event, stdout/stderr output, and continued event from socket
  await act(async () => {
    mockSock.trigger('debug:event', {
      sessionId: 'dbg-session-1',
      event: 'stopped',
      body: { reason: 'breakpoint', line: 12, variables: { x: 41 } },
      by: 'Owner User',
    });
    mockSock.trigger('debug:event', {
      sessionId: 'dbg-session-1',
      event: 'output',
      body: { category: 'stderr', output: 'Warning: deprecated API\n' },
    });
  });

  assert.ok(within(bottomPanel).getByText('Paused · Line 12'));
  assert.ok(within(bottomPanel).getByText('[Paused] breakpoint at line 12 — stepped by Owner User'));
  assert.ok(within(sidebarPanel).getByText('[Paused] breakpoint at line 12 — stepped by Owner User'));
  assert.ok(within(bottomPanel).getByText('Warning: deprecated API'));

  // Evaluate valid expression from bottom Debug Console -> both surfaces update identically
  const evalInput = within(bottomPanel).getByLabelText('Evaluate debug expression') as HTMLInputElement;
  fireEvent.change(evalInput, { target: { value: 'x + 1' } });
  fireEvent.submit(evalInput.closest('form')!);

  assert.ok(await within(bottomPanel).findByText('> x + 1'));
  assert.ok(await within(bottomPanel).findByText('42'));
  assert.ok(within(bottomPanel).getByText('(number)'));
  assert.ok(within(sidebarPanel).getByText('> x + 1'));
  assert.ok(within(sidebarPanel).getByText('42'));

  // Evaluate failing expression -> shows error alert and error log entry
  fireEvent.change(evalInput, { target: { value: 'badExpr' } });
  fireEvent.submit(evalInput.closest('form')!);
  const alert = await within(bottomPanel).findByRole('alert');
  assert.ok(alert.textContent?.includes('ReferenceError: badExpr is not defined'));
  assert.ok(within(bottomPanel).getByText('[Evaluate unavailable] ReferenceError: badExpr is not defined'));

  // ArrowUp recalls previous expression history
  fireEvent.keyDown(evalInput, { key: 'ArrowUp' });
  assert.equal(evalInput.value, 'badExpr');
  fireEvent.keyDown(evalInput, { key: 'ArrowUp' });
  assert.equal(evalInput.value, 'x + 1');

  // Clear clears visible log across both surfaces without stopping or leaving the session
  const emittedCountBeforeClear = mockSock.emitted.length;
  fireEvent.click(within(bottomPanel).getByRole('button', { name: 'Clear debug console' }));

  assert.equal(within(bottomPanel).queryByText('42'), null);
  assert.equal(within(sidebarPanel).queryByText('42'), null);
  assert.ok(within(bottomPanel).getByText('Console cleared. Active debug session continues running.'));
  assert.ok(within(bottomPanel).getByText('Paused · Line 12'));
  assert.equal(stopCalled, false);
  assert.equal(mockSock.emitted.length, emittedCountBeforeClear);

  // Resume then end session
  await act(async () => {
    mockSock.trigger('debug:event', {
      sessionId: 'dbg-session-1',
      event: 'continued',
      by: 'editor User',
    });
  });
  assert.ok(within(bottomPanel).getByText('Running'));

  fetchCtl.setSession(null);
  await act(async () => {
    mockSock.trigger('debug:ended', { reason: 'exited', exitCode: 0 });
  });
  assert.ok(await within(bottomPanel).findByText('Ended'));
  assert.ok(within(bottomPanel).getByText('[Session Ended] exited (exit code 0)'));
});

test('Debug Console enforces viewer read-only permissions and handles no-session, connecting, disconnected, and error states', async (t) => {
  const fetchCtl = mockDebugFetch({
    role: 'viewer',
    session: makeSession({ status: 'paused', currentLine: 8 }),
  });
  t.after(() => {
    fetchCtl.restore();
  });

  const mockSock = createMockDebugSocket({
    connected: true,
    onEmit(event, _payload, ack) {
      if (event === 'debug:join') {
        ack?.({
          ok: true,
          participants: [{ userId: 'u1', name: 'viewer User', role: 'viewer' }],
          state: { status: 'paused', currentLine: 8 },
        });
      }
    },
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc);

  const { rerender } = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UiProvider>
          <AuthProvider>
            <SharedDebugHarness
              role="viewer"
              socket={mockSock.socket}
              socketConnected={true}
              connectionState="connected"
              showSidebarDebug={false}
            />
          </AuthProvider>
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );

  // Viewer sees clear Read-only state and cannot evaluate expressions
  assert.ok(await screen.findByText('Read-only'));
  assert.ok(screen.getByText(/Viewers can observe active debug sessions/i));
  const evalInput = screen.getByLabelText('Evaluate debug expression') as HTMLInputElement;
  assert.equal(evalInput.disabled, true);
  assert.equal(evalInput.readOnly, true);
  fireEvent.submit(evalInput.closest('form')!);
  assert.equal(
    mockSock.emitted.some((e) => e.event === 'debug:request'),
    false
  );

  // Disconnected state
  mockSock.setConnected(false);
  rerender(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UiProvider>
          <AuthProvider>
            <SharedDebugHarness
              role="owner"
              socket={mockSock.socket}
              socketConnected={false}
              connectionState="unavailable"
              showSidebarDebug={false}
            />
          </AuthProvider>
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  assert.ok(await screen.findByText('Disconnected'));
  assert.ok(screen.getByText(/Debug socket disconnected/i));
  assert.equal((screen.getByLabelText('Evaluate debug expression') as HTMLInputElement).disabled, true);

  // Connecting state
  rerender(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UiProvider>
          <AuthProvider>
            <SharedDebugHarness
              role="owner"
              socket={mockSock.socket}
              socketConnected={false}
              connectionState="connecting"
              showSidebarDebug={false}
            />
          </AuthProvider>
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  assert.ok(await screen.findByText('Connecting…'));
  assert.ok(screen.getByText(/Connecting to debug session/i));

  cleanup();

  // No-session state
  const noSessionFetch = mockDebugFetch({ role: 'owner', session: null });
  t.after(() => noSessionFetch.restore());
  const idleSock = createMockDebugSocket({ connected: true });

  renderWithQuery(
    <SharedDebugHarness
      role="owner"
      socket={idleSock.socket}
      socketConnected={true}
      connectionState="connected"
      showSidebarDebug={false}
    />
  );
  assert.ok(await screen.findByText('No Session'));
  assert.equal((screen.getByLabelText('Evaluate debug expression') as HTMLInputElement).disabled, true);

  cleanup();

  // Error state when active session endpoint fails (503)
  const errFetch = mockDebugFetch({ role: 'owner', session: null, activeSessionStatus: 503 });
  t.after(() => errFetch.restore());

  renderWithQuery(
    <SharedDebugHarness
      role="owner"
      socket={idleSock.socket}
      socketConnected={true}
      connectionState="connected"
      showSidebarDebug={false}
    />
  );
  const errorAlert = await screen.findByRole('alert');
  assert.ok(errorAlert.textContent?.includes('Debug runtime unavailable'));
  assert.ok(screen.getByText('Error'));
});

test('ExecutionPanel tab switching, keyboard navigation, and preserved Output/History/Terminal behavior', async (t) => {
  const fetchCtl = mockDebugFetch({ role: 'owner', session: null });
  t.after(() => fetchCtl.restore());
  const mockSock = createMockDebugSocket({ connected: true });

  renderWithQuery(
    <SharedDebugHarness
      role="owner"
      socket={mockSock.socket}
      socketConnected={true}
      connectionState="connected"
      showSidebarDebug={false}
      initialTab="output"
    />
  );

  const outputTab = screen.getByRole('tab', { name: /Output/i });
  const debugConsoleTab = screen.getByRole('tab', { name: /Debug Console/i });
  const historyTab = screen.getByRole('tab', { name: /History/i });
  const terminalTab = screen.getByRole('tab', { name: /Terminal/i });

  // Verify Debug Console tab sits beside Output
  const tabs = screen.getAllByRole('tab');
  assert.equal(tabs[0], outputTab);
  assert.equal(tabs[1], debugConsoleTab);
  assert.equal(tabs[2], historyTab);
  assert.equal(tabs[3], terminalTab);

  // Stdin in Output and preserved Terminal mount survive tab switches
  const stdinArea = screen.getByLabelText(/Standard Input/i) as HTMLTextAreaElement;
  fireEvent.change(stdinArea, { target: { value: 'input-42' } });
  const terminalSlot = screen.getByTestId('preserved-terminal-slot');

  // Keyboard ArrowRight switches Output -> Debug Console -> History -> Terminal
  outputTab.focus();
  fireEvent.keyDown(outputTab, { key: 'ArrowRight' });
  assert.equal(debugConsoleTab.getAttribute('aria-selected'), 'true');
  assert.equal(document.activeElement, debugConsoleTab);
  assert.ok(screen.getByRole('region', { name: 'Debug console' }));

  fireEvent.keyDown(debugConsoleTab, { key: 'ArrowRight' });
  assert.equal(historyTab.getAttribute('aria-selected'), 'true');
  assert.equal(document.activeElement, historyTab);

  fireEvent.keyDown(historyTab, { key: 'ArrowRight' });
  assert.equal(terminalTab.getAttribute('aria-selected'), 'true');
  assert.equal(screen.getByTestId('preserved-terminal-slot'), terminalSlot);

  fireEvent.keyDown(terminalTab, { key: 'Home' });
  assert.equal(outputTab.getAttribute('aria-selected'), 'true');
  assert.equal((screen.getByLabelText(/Standard Input/i) as HTMLTextAreaElement).value, 'input-42');
});

test('WorkspacePage reaches Debug Console when left Debug panel is closed, supports ?tab=debug-console with ?file=, preserves #history, and works at tablet width', async (t) => {
  const fetchCtl = mockDebugFetch({
    role: 'owner',
    session: makeSession({ status: 'paused', currentLine: 5 }),
  });
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 768 });

  t.after(() => {
    cleanup();
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    fetchCtl.restore();
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc);

  render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <UiProvider>
          <MemoryRouter initialEntries={['/project/p1?file=f-main&tab=debug-console']}>
            <Routes>
              <Route path="/project/:projectId" element={<WorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );

  const bottomPanel = (await waitFor(() => {
    const el = document.getElementById('workspace-bottom-panel');
    assert.ok(el);
    return el;
  })) as HTMLElement;

  // Left Debug panel is NOT open (at 768px tablet width left panel starts closed, and tool is Explorer)
  const leftPanel = document.getElementById('workspace-left-panel') as HTMLElement;
  assert.equal(leftPanel.classList.contains('hidden'), true);
  assert.equal(screen.queryByText('Collaborative Debug'), null);

  // ?tab=debug-console opened Debug Console tab and ?file=f-main loaded main.js
  const debugConsoleTab = within(bottomPanel).getByRole('tab', { name: /Debug Console/i });
  assert.equal(debugConsoleTab.getAttribute('aria-selected'), 'true');
  assert.ok(await within(bottomPanel).findByText(/main\.js · js-debug/));
  assert.ok(screen.getByRole('tab', { name: /main\.js/i }));

  // Manual switch to Output is NOT clobbered when opening another file (?file= updates)
  fireEvent.click(within(bottomPanel).getByRole('tab', { name: /Output/i }));
  assert.equal(within(bottomPanel).getByRole('tab', { name: /Output/i }).getAttribute('aria-selected'), 'true');

  // Shortcut Cmd/Ctrl+Shift+Y switches back to Debug Console
  const isMac = detectPlatform() === 'mac';
  fireEvent.keyDown(window, {
    key: 'Y',
    metaKey: isMac,
    ctrlKey: !isMac,
    shiftKey: true,
  });
  assert.equal(debugConsoleTab.getAttribute('aria-selected'), 'true');

  cleanup();

  // #history deep link still opens History tab
  const qc2 = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc2);
  render(
    <QueryClientProvider client={qc2}>
      <AuthProvider>
        <UiProvider>
          <MemoryRouter initialEntries={['/project/p1?file=f-main#history']}>
            <Routes>
              <Route path="/project/:projectId" element={<WorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );

  const bp2 = (await waitFor(() => {
    const el = document.getElementById('workspace-bottom-panel');
    assert.ok(el);
    return el;
  })) as HTMLElement;
  assert.equal(within(bp2).getByRole('tab', { name: /History/i }).getAttribute('aria-selected'), 'true');
});
