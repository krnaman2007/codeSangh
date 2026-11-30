import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client';
import type { ApiDebugSession } from '../api/debug.api';
import { WorkspacePage } from '../components/WorkspacePage';
import type { FileSaveState } from '../components/MonacoCodeEditor';
import { DebugPanel } from '../components/workspace/DebugPanel';
import { DebugStartChoiceDialog, TopBarDebugButton } from '../components/workspace/TopBarDebugControl';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import { useDebugSession } from '../hooks/useDebugSession';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';
import type { Role } from '../types/devsync';
import { resolveTopBarDebugState, type DebugUnsafeChoiceReason } from '../utils/debugControl';

const activeClients: QueryClient[] = [];

type Listener = (...args: unknown[]) => void;

function createMockDebugSocket() {
  const listeners = new Map<string, Set<Listener>>();
  const socket = {
    connected: true,
    on(event: string, fn: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return socket;
    },
    off(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return socket;
    },
    emit(event: string, _payload: unknown, ack?: (res: unknown) => void) {
      if (event === 'debug:join') {
        ack?.({ ok: true, participants: [], state: { status: 'running' } });
      }
      return socket;
    },
  };

  return {
    socket: socket as unknown as Socket,
    trigger(event: string, payload: unknown) {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload);
      }
    },
  };
}

function makeSession(overrides: Partial<ApiDebugSession> = {}): ApiDebugSession {
  return {
    id: 'dbg-top-1',
    projectId: 'p1',
    fileId: 'f-main',
    startedById: 'u1',
    language: 'javascript',
    debugAdapter: 'js-debug',
    status: 'running',
    breakpoints: [],
    currentLine: null,
    variables: {},
    callStack: [],
    startedAt: new Date().toISOString(),
    startedBy: { id: 'u1', name: 'Owner User', email: 'owner@devsync.io' },
    file: { id: 'f-main', name: 'main.js', language: 'javascript' },
    ...overrides,
  };
}

function mockTopBarFetch(options: {
  role?: Role;
  initialSession?: ApiDebugSession | null;
  delayStartMs?: number;
  emptyTree?: boolean;
} = {}) {
  const originalFetch = globalThis.fetch;
  const role = options.role ?? 'owner';
  let currentSession = options.initialSession ?? null;
  const startCalls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-topbar',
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
              {
                key: 'javascript',
                label: 'JavaScript',
                ext: '.js',
                monaco: 'javascript',
                judge0Id: 63,
                mode: 'run',
                debug: true,
                debugAdapter: 'js-debug',
                envRuntime: 'node',
              },
              {
                key: 'css',
                label: 'CSS',
                ext: '.css',
                monaco: 'css',
                judge0Id: null,
                mode: 'none',
                debug: false,
                debugAdapter: null,
                envRuntime: null,
              },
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
              name: 'TopBar Debug IDE',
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
            nodes: options.emptyTree
              ? []
              : [
                  {
                    id: 'f-main',
                    parentId: null,
                    type: 'file',
                    name: 'main.js',
                    language: 'javascript',
                    updatedAt: new Date().toISOString(),
                  },
                  {
                    id: 'f-style',
                    parentId: null,
                    type: 'file',
                    name: 'style.css',
                    language: 'css',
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
            file: {
              id: 'f-main',
              name: 'main.js',
              language: 'javascript',
              content: 'const a = 1;\n',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/files/f-style')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            file: {
              id: 'f-style',
              name: 'style.css',
              language: 'css',
              content: 'body { margin: 0; }\n',
            },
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
      return new Response(
        JSON.stringify({ success: true, data: { session: currentSession } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/debug') && method === 'POST') {
      if (options.delayStartMs) {
        await new Promise((r) => setTimeout(r, options.delayStartMs));
      }
      startCalls.push(url);
      currentSession = makeSession({ status: 'running' });
      return new Response(
        JSON.stringify({ success: true, data: { session: currentSession } }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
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
    startCalls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function renderWorkspace(initialEntry: string) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc);
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <UiProvider>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/project/:projectId" element={<WorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

function ConnectedTopBarHarness({
  socket,
  initialSaveState = 'saved',
  onSaveFile,
}: {
  socket: Socket;
  initialSaveState?: FileSaveState;
  onSaveFile: () => Promise<boolean>;
}) {
  const perms = getCapabilitiesForRole('owner');
  const activeFile = { id: 'f-main', name: 'main.js', language: 'javascript' };
  const [panelOpen, setPanelOpen] = useState(false);
  const [saveState, setSaveState] = useState<FileSaveState>(initialSaveState);
  const [choiceReason, setChoiceReason] = useState<DebugUnsafeChoiceReason>(null);

  const debugSession = useDebugSession({
    projectId: 'p1',
    activeFile,
    breakpoints: [],
    permissions: perms,
    socket,
    socketConnected: true,
    connectionState: 'connected',
  });

  const state = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: perms.canDebug,
    permissionDenialReason: perms.denialReason('debug'),
    activeFile,
    activeLanguageDebuggable: true,
    activeFileSaveState: saveState,
    debugSession,
  });

  const onClick = () => {
    setPanelOpen(true);
    if (state.hasActiveSession) return;
    if (state.unsafeChoiceReason) {
      setChoiceReason(state.unsafeChoiceReason);
      return;
    }
    void debugSession.handleStart();
  };

  return (
    <div>
      <header>
        <TopBarDebugButton state={state} onClick={onClick} />
      </header>
      {panelOpen && (
        <aside aria-label="Debugger panel">
          <DebugPanel
            projectId="p1"
            activeFile={activeFile}
            breakpoints={[]}
            onToggleBreakpoint={() => {}}
            permissions={perms}
            socket={socket}
            socketConnected={true}
            connectionState="connected"
            debugSession={debugSession}
          />
        </aside>
      )}
      <DebugStartChoiceDialog
        reason={choiceReason}
        fileName={activeFile.name}
        onClose={() => setChoiceReason(null)}
        onReconnect={() => setChoiceReason(null)}
        onStartAnyway={() => {
          setChoiceReason(null);
          void debugSession.handleStart();
        }}
        onSaveAndStart={() => {
          void onSaveFile().then((ok) => {
            if (ok) {
              setSaveState('saved');
              setChoiceReason(null);
              void debugSession.handleStart();
            }
          });
        }}
      />
    </div>
  );
}

test.afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

test('WorkspacePage top-bar Debug button sits near Run, handles disconnected choice, non-debuggable CSS, F5 guard, and no open file', async (t) => {
  const fetchCtl = mockTopBarFetch({ role: 'owner', initialSession: null });
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });

  t.after(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    fetchCtl.restore();
  });

  renderWorkspace('/project/p1?file=f-main');

  // Top-bar Debug button sits in the same header alongside Run
  const runBtn = await screen.findByRole('button', { name: /Run/i });
  const header = runBtn.closest('header') as HTMLElement;
  assert.ok(header);

  const debugBtn = await within(header).findByRole('button', {
    name: 'Debug socket disconnected — click for debug options',
  });
  assert.equal(debugBtn.hasAttribute('disabled'), false);

  // Clicking while disconnected opens Debug panel and presents the unsafe-start choice dialog
  fireEvent.click(debugBtn);
  assert.ok(await screen.findByText('Collaborative Debug'));
  const dialog = await screen.findByRole('dialog', { name: 'Debug socket is disconnected' });
  assert.equal(fetchCtl.startCalls.length, 0);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Start Anyway' }));
  await waitFor(() => {
    assert.equal(fetchCtl.startCalls.length, 1);
    assert.ok(fetchCtl.startCalls[0].endsWith('/files/f-main/debug'));
  });
  assert.ok(await screen.findByRole('button', { name: 'Stop' }));

  cleanup();

  // Non-debuggable file style.css -> top-bar Debug button disabled and F5 does not start a session
  const cssFetch = mockTopBarFetch({ role: 'owner', initialSession: null });
  t.after(() => cssFetch.restore());
  renderWorkspace('/project/p1?file=f-style');

  const cssDebugBtn = await screen.findByRole('button', {
    name: 'Debug unavailable for css files',
  });
  assert.equal(cssDebugBtn.hasAttribute('disabled'), true);

  fireEvent.keyDown(window, { key: 'F5' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cssFetch.startCalls.length, 0);

  // Project with no open files switches top-bar Debug button to no-open-file state
  cleanup();
  const emptyFetch = mockTopBarFetch({ role: 'owner', initialSession: null, emptyTree: true });
  t.after(() => emptyFetch.restore());
  renderWorkspace('/project/p1');

  const noFileDebugBtn = await screen.findByRole('button', {
    name: 'Debug unavailable — no open file',
  });
  assert.equal(noFileDebugBtn.hasAttribute('disabled'), true);
});

test('TopBarDebugButton starts connected sessions immediately, transitions starting -> running -> paused, and handles unsaved changes choice', async (t) => {
  const fetchCtl = mockTopBarFetch({ role: 'owner', initialSession: null, delayStartMs: 50 });
  const mockSock = createMockDebugSocket();
  let saveCalled = 0;

  t.after(() => {
    fetchCtl.restore();
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc);

  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UiProvider>
          <AuthProvider>
            <ConnectedTopBarHarness
              socket={mockSock.socket}
              initialSaveState="saved"
              onSaveFile={async () => {
                saveCalled += 1;
                return true;
              }}
            />
          </AuthProvider>
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );

  // Clean saved file starts immediately and shows Starting… -> Debugging
  const debugBtn = await screen.findByRole('button', { name: 'Debug main.js' });
  fireEvent.click(debugBtn);
  assert.ok(await screen.findByRole('button', { name: 'Starting debug session' }));
  assert.ok(await screen.findByText('Collaborative Debug'));

  await waitFor(() => {
    assert.equal(fetchCtl.startCalls.length, 1);
  });
  assert.ok(await screen.findByRole('button', { name: 'Debug session running — Open Debug panel' }));

  // Socket stopped event updates top-bar button to Paused · L12 and clicking keeps Debug panel open with controls
  await act(async () => {
    mockSock.trigger('debug:event', {
      sessionId: 'dbg-top-1',
      event: 'stopped',
      body: { reason: 'breakpoint', line: 12 },
    });
  });
  const pausedBtn = await screen.findByRole('button', {
    name: 'Debug session paused at line 12 — Open Debug panel',
  });
  assert.ok(within(pausedBtn).getByText('Paused · L12'));
  fireEvent.click(pausedBtn);
  assert.equal(fetchCtl.startCalls.length, 1);
  assert.ok(screen.getByRole('button', { name: 'Continue' }));
  assert.ok(screen.getByRole('button', { name: 'Pause' }));
  assert.ok(screen.getByRole('button', { name: 'Stop' }));

  cleanup();

  // Unsaved changes ('dirty') opens choice dialog and saves before starting
  const dirtyFetch = mockTopBarFetch({ role: 'owner', initialSession: null });
  t.after(() => dirtyFetch.restore());
  const qc2 = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  activeClients.push(qc2);

  render(
    <QueryClientProvider client={qc2}>
      <MemoryRouter>
        <UiProvider>
          <AuthProvider>
            <ConnectedTopBarHarness
              socket={mockSock.socket}
              initialSaveState="dirty"
              onSaveFile={async () => {
                saveCalled += 1;
                return true;
              }}
            />
          </AuthProvider>
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Debug main.js' }));
  const choiceDialog = await screen.findByRole('dialog', { name: 'Unsaved changes before debugging' });
  assert.equal(dirtyFetch.startCalls.length, 0);

  fireEvent.click(within(choiceDialog).getByRole('button', { name: 'Save & Start Debug' }));
  await waitFor(() => {
    assert.equal(saveCalled, 1);
    assert.equal(dirtyFetch.startCalls.length, 1);
  });
});

test('WorkspacePage top-bar Debug button enforces viewer permissions and supports observation mode on active sessions at tablet width', async (t) => {
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 768 });

  const idleViewerFetch = mockTopBarFetch({ role: 'viewer', initialSession: null });
  t.after(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    idleViewerFetch.restore();
  });

  renderWorkspace('/project/p1?file=f-main');
  const deniedBtn = await screen.findByRole('button', {
    name: 'Debug unavailable — permission denied',
  });
  assert.equal(deniedBtn.hasAttribute('disabled'), true);

  cleanup();

  const activeViewerFetch = mockTopBarFetch({
    role: 'viewer',
    initialSession: makeSession({ status: 'paused', currentLine: 7 }),
  });
  t.after(() => activeViewerFetch.restore());

  renderWorkspace('/project/p1?file=f-main');
  const observeBtn = await screen.findByRole('button', {
    name: /Debug session .*Open Debug panel/,
  });
  assert.equal(observeBtn.hasAttribute('disabled'), false);
  assert.equal(observeBtn.getAttribute('aria-pressed'), 'true');

  fireEvent.click(observeBtn);
  const leftPanel = document.getElementById('workspace-left-panel') as HTMLElement;
  assert.ok(await within(leftPanel).findByText('Collaborative Debug'));
  assert.ok(within(leftPanel).getByText('Observing'));
  assert.equal(within(leftPanel).queryByRole('button', { name: 'Continue' }), null);
  assert.equal(within(leftPanel).queryByRole('button', { name: 'Pause' }), null);
  assert.equal(within(leftPanel).queryByRole('button', { name: 'Stop' }), null);
});
