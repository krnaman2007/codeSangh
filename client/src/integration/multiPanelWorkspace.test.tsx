import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WorkspacePage } from '../components/WorkspacePage';
import { ExecutionPanel } from '../components/ExecutionPanel';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';
import { detectPlatform } from '../utils/shortcuts';

const activeClients: QueryClient[] = [];

function mockMultiPanelFetch(role: 'owner' | 'editor' | 'viewer' = 'owner') {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-multi',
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
              name: 'MultiPanel IDE',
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
                id: 'f-helper',
                parentId: null,
                type: 'file',
                name: 'helper.js',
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
            file: {
              id: 'f-main',
              name: 'main.js',
              language: 'javascript',
              content: 'console.log("main");\n',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/files/f-helper')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            file: {
              id: 'f-helper',
              name: 'helper.js',
              language: 'javascript',
              content: 'export const x = 2;\n',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/ai/conversations')) {
      return new Response(
        JSON.stringify({ success: true, data: { items: [], page: 1, limit: 20, total: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/ai/chat') && init?.method === 'POST') {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('event: meta\ndata: {"conversationId":"c-mp","messageId":"m-mp"}\n\n')
          );
          controller.enqueue(
            encoder.encode('event: delta\ndata: {"text":"Multi-panel AI reply"}\n\n')
          );
          controller.enqueue(
            encoder.encode(
              'event: done\ndata: {"messageId":"m-mp","usage":{"inputTokens":20,"outputTokens":10}}\n\n'
            )
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url.includes('/executions')) {
      return new Response(
        JSON.stringify({ success: true, data: { items: [], total: 0, limit: 20, offset: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/git')) {
      return new Response(
        JSON.stringify({ success: true, data: { initialized: false } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/git/status')) {
      return new Response(
        JSON.stringify({ success: true, data: { fileStatuses: {} } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/environment') || url.endsWith('/environments/runtimes')) {
      return new Response(
        JSON.stringify({ success: true, data: { configured: false, runtimes: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/voice') || url.endsWith('/debug/sessions/active')) {
      return new Response(
        JSON.stringify({ success: true, data: { active: false, participants: [], session: null } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/projects')) {
      return new Response(
        JSON.stringify({ success: true, data: { owned: [], shared: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

function renderWorkspace(initialEntry: string) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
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

test('Desktop combinations (Explorer+Editor+AI & Debug+Editor+AI), independent bottom panel, and preserved panel state across switches and tablet resize', async (t) => {
  const restoreFetch = mockMultiPanelFetch('owner');
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });

  t.after(() => {
    cleanup();
    for (const qc of activeClients) qc.clear();
    activeClients.length = 0;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    restoreFetch();
  });

  renderWorkspace('/project/p1?file=f-main');

  const toolsNav = await screen.findByRole('navigation', { name: 'Workspace tools' });
  const leftToggle = screen.getByRole('button', { name: 'Hide side panel' });
  const bottomToggle = screen.getByRole('button', { name: 'Hide bottom panel' });
  const aiToggle = screen.getByRole('button', { name: 'Open AI Assistant' });

  assert.equal(leftToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(bottomToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'false');

  // 1. Explorer + Editor + AI combination
  fireEvent.click(aiToggle);
  const leftPanel = document.getElementById('workspace-left-panel') as HTMLElement;
  const bottomPanel = document.getElementById('workspace-bottom-panel') as HTMLElement;
  const aiPanel = document.getElementById('workspace-ai-panel') as HTMLElement;
  assert.equal(leftPanel.classList.contains('hidden'), false);
  assert.ok(screen.getByLabelText('Project file explorer'));
  assert.equal(aiPanel.classList.contains('hidden'), false);

  // Send AI chat and add bottom panel stdin state
  const aiPrompt = within(aiPanel).getByLabelText('Ask AI coding assistant');
  fireEvent.change(aiPrompt, { target: { value: 'Check code' } });
  fireEvent.submit(aiPrompt.closest('form')!);
  assert.ok(await within(aiPanel).findByText('Multi-panel AI reply'));

  const stdinArea = within(bottomPanel).getByLabelText(/Standard Input/i) as HTMLTextAreaElement;
  fireEvent.change(stdinArea, { target: { value: 'sample-stdin-42' } });

  // 2. Switch left panel to Debug -> Debug + Editor + AI simultaneously
  const debugToolBtn = within(toolsNav).getByRole('button', { name: 'Debug' });
  const explorerToolBtn = within(toolsNav).getByRole('button', { name: 'Explorer' });
  fireEvent.click(debugToolBtn);
  assert.equal(debugToolBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(explorerToolBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(aiPanel.classList.contains('hidden'), false);
  assert.ok(within(aiPanel).getByText('Multi-panel AI reply'));

  // Enter watch draft inside DebugPanel
  const watchInput = within(leftPanel).getByPlaceholderText('Evaluate & watch expression…') as HTMLInputElement;
  fireEvent.change(watchInput, { target: { value: 'user.id' } });
  assert.equal(watchInput.value, 'user.id');

  // Switch back to Explorer, hide left panel, then reopen Debug -> watch input draft is preserved!
  fireEvent.click(explorerToolBtn);
  assert.equal(explorerToolBtn.getAttribute('aria-pressed'), 'true');
  fireEvent.click(leftToggle);
  assert.equal(screen.getByRole('button', { name: 'Show side panel' }).getAttribute('aria-pressed'), 'false');
  assert.equal(leftPanel.classList.contains('hidden'), true);
  // AI and Bottom panels remain unaffected by left panel hide
  assert.equal(aiPanel.classList.contains('hidden'), false);
  assert.equal(bottomToggle.getAttribute('aria-pressed'), 'true');

  fireEvent.click(debugToolBtn);
  assert.equal(leftPanel.classList.contains('hidden'), false);
  assert.equal(
    (within(leftPanel).getByPlaceholderText('Evaluate & watch expression…') as HTMLInputElement).value,
    'user.id'
  );

  // 3. Bottom panel toggles independently without altering side panels; terminal/stdin preserved
  fireEvent.click(within(bottomPanel).getByRole('tab', { name: /Terminal/i }));
  const terminalHost = bottomPanel.querySelector('[aria-label="Integrated workspace terminal"]');
  assert.ok(terminalHost);

  fireEvent.click(bottomToggle);
  assert.equal(screen.getByRole('button', { name: 'Show bottom panel' }).getAttribute('aria-pressed'), 'false');
  assert.equal(bottomPanel.parentElement?.classList.contains('hidden'), true);
  assert.equal(leftPanel.classList.contains('hidden'), false);
  assert.equal(aiPanel.classList.contains('hidden'), false);

  fireEvent.click(screen.getByRole('button', { name: 'Show bottom panel' }));
  assert.equal(screen.getByRole('button', { name: 'Hide bottom panel' }).getAttribute('aria-pressed'), 'true');
  assert.equal(bottomPanel.querySelector('[aria-label="Integrated workspace terminal"]'), terminalHost);
  fireEvent.click(within(bottomPanel).getByRole('tab', { name: /Output/i }));
  assert.equal(
    (within(bottomPanel).getByLabelText(/Standard Input/i) as HTMLTextAreaElement).value,
    'sample-stdin-42'
  );

  // 4. Tablet resize collapses secondary side panels cleanly while preserving state and using overlays
  window.innerWidth = 800;
  fireEvent(window, new Event('resize'));
  await waitFor(() => {
    assert.equal(screen.getByRole('button', { name: 'Show side panel' }).getAttribute('aria-pressed'), 'false');
    assert.equal(screen.getByRole('button', { name: 'Open AI Assistant' }).getAttribute('aria-pressed'), 'false');
  });

  // Notice banner targets < 768px (`md:hidden`) matching "768px+" copy
  const minWidthBanner = screen.getByText('IDE layout works best at 768px+ viewport width.').parentElement;
  assert.ok(minWidthBanner?.className.includes('md:hidden'));

  // At 800px tablet width, opening left tool uses overlay drawer; opening AI closes left overlay cleanly
  fireEvent.click(explorerToolBtn);
  assert.equal(leftPanel.getAttribute('role'), 'dialog');
  assert.equal(screen.getByRole('button', { name: 'Hide side panel' }).getAttribute('aria-pressed'), 'true');

  fireEvent.click(screen.getByRole('button', { name: 'Open AI Assistant' }));
  assert.equal(aiPanel.getAttribute('role'), 'dialog');
  assert.equal(screen.getByRole('button', { name: 'Show side panel' }).getAttribute('aria-pressed'), 'false');
  assert.ok(within(aiPanel).getByText('Multi-panel AI reply'));
});

test('Deep link ?panel=debug&ai=1 opens Debug+Editor+AI+Terminal, respects shortcuts & viewer permissions, and ExecutionPanel collapsed tabs are unambiguous', async (t) => {
  const restoreFetch = mockMultiPanelFetch('viewer');
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });

  t.after(() => {
    cleanup();
    for (const qc of activeClients) qc.clear();
    activeClients.length = 0;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    restoreFetch();
  });

  renderWorkspace('/project/p1?panel=debug&ai=1&file=f-main#terminal');

  const toolsNav = await screen.findByRole('navigation', { name: 'Workspace tools' });
  const debugToolBtn = within(toolsNav).getByRole('button', { name: 'Debug' });
  await waitFor(() => {
    assert.equal(debugToolBtn.getAttribute('aria-pressed'), 'true');
  });

  const aiToggle = screen.getByRole('button', { name: 'Hide AI Assistant' });
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'true');

  const bottomPanel = document.getElementById('workspace-bottom-panel') as HTMLElement;
  assert.equal(within(bottomPanel).getByRole('tab', { name: /Terminal/i }).getAttribute('aria-selected'), 'true');

  // Viewer cannot create files or edit in Explorer when switched via shortcut Cmd/Ctrl+Shift+E
  const isMac = detectPlatform() === 'mac';
  fireEvent.keyDown(window, {
    key: 'E',
    metaKey: isMac,
    ctrlKey: !isMac,
    shiftKey: true,
  });
  const explorerToolBtn = within(toolsNav).getByRole('button', { name: 'Explorer' });
  assert.equal(explorerToolBtn.getAttribute('aria-pressed'), 'true');
  const explorerAside = screen.getByLabelText('Project file explorer');
  assert.equal(within(explorerAside).getByRole('button', { name: 'New File' }).hasAttribute('disabled'), true);

  // Cmd/Ctrl+J toggles bottom panel cleanly
  fireEvent.keyDown(window, {
    key: 'J',
    metaKey: isMac,
    ctrlKey: !isMac,
  });
  assert.equal(screen.getByRole('button', { name: 'Show bottom panel' }).getAttribute('aria-pressed'), 'false');

  cleanup();

  // Standalone ExecutionPanel collapsed state clears ambiguous active tab selection
  const standaloneQc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  activeClients.push(standaloneQc);
  render(
    <QueryClientProvider client={standaloneQc}>
      <MemoryRouter>
        <UiProvider>
          <ExecutionPanel
            projectId="p1"
            nodes={[]}
            activeFile={null}
            permissions={getCapabilitiesForRole('editor')}
            activeTab="output"
            onTabChange={() => {}}
            latestExecution={null}
            isRunning={false}
            stdin=""
            onStdinChange={() => {}}
            onOpenFile={() => {}}
          />
        </UiProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );

  const collapseBtn = screen.getByRole('button', { name: 'Collapse bottom panel' });
  assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(screen.getByRole('tab', { name: /Output/i }).getAttribute('aria-selected'), 'true');

  fireEvent.click(collapseBtn);
  const expandBtn = screen.getByRole('button', { name: 'Expand bottom panel' });
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.getByRole('tab', { name: /Output/i }).getAttribute('aria-selected'), 'false');
});
