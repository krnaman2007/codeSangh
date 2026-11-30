import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WorkspacePage } from '../components/WorkspacePage';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';
import { detectPlatform } from '../utils/shortcuts';

const activeClients: QueryClient[] = [];

function mockWorkspaceFetch() {
  const originalFetch = globalThis.fetch;
  let chatCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-ai-panel',
            user: {
              id: 'u1',
              email: 'owner@devsync.io',
              name: 'Owner Dev',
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
              { key: 'html', label: 'HTML', ext: '.html', monaco: 'html', mode: 'preview' },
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
              name: 'Workspace AI Layout',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            owner: { id: 'u1', name: 'Owner Dev', email: 'owner@devsync.io' },
            myRole: 'owner',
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
                id: 'f-index',
                parentId: null,
                type: 'file',
                name: 'index.html',
                language: 'html',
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
              content: 'const answer = 1;\nconsole.log(answer);\n',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/files/f-index')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            file: {
              id: 'f-index',
              name: 'index.html',
              language: 'html',
              content: '<h1>Hello Workspace</h1>',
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
      chatCount++;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: meta\ndata: ${JSON.stringify({
                conversationId: 'conv-right-1',
                messageId: `msg-${chatCount}`,
                provider: 'gemini',
                model: 'gemini-2.5-flash',
              })}\n\n`
            )
          );
          controller.enqueue(
            encoder.encode(
              `event: delta\ndata: ${JSON.stringify({
                text: 'Updated value:\n```js\nconst answer = 42;\nconsole.log(answer);\n```',
              })}\n\n`
            )
          );
          controller.enqueue(
            encoder.encode(
              `event: done\ndata: ${JSON.stringify({
                messageId: `msg-${chatCount}`,
                provider: 'gemini',
                model: 'gemini-2.5-flash',
                usage: { inputTokens: 45, outputTokens: 15 },
              })}\n\n`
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

test('Right-side AI panel coexists with Explorer, preserves state across tool switches, resizes within bounds, and switches to accessible compact drawer', async (t) => {
  const restoreFetch = mockWorkspaceFetch();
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
  assert.equal(within(toolsNav).queryByRole('button', { name: 'AI Assistant' }), null);

  // Explorer is visible on the left initially
  assert.ok(screen.getByLabelText('Project file explorer'));

  const aiToggle = screen.getByRole('button', { name: 'Open AI Assistant' });
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(aiToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(aiToggle.getAttribute('aria-controls'), 'workspace-ai-panel');

  // Open AI panel on right
  fireEvent.click(aiToggle);

  const aiPanel = document.getElementById('workspace-ai-panel') as HTMLElement;
  assert.ok(aiPanel);
  assert.equal(aiToggle.getAttribute('aria-label'), 'Hide AI Assistant');
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(aiToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(aiPanel.style.width, '360px');

  // Explorer remains visible on the left while AI is open on the right
  assert.ok(screen.getByLabelText('Project file explorer'));
  // Single AiAssistantPanel heading (never duplicated)
  assert.equal(within(aiPanel).getAllByText('AI Assistant').length, 1);

  // Stream a chat response inside right AI panel
  const promptInput = within(aiPanel).getByLabelText('Ask AI coding assistant');
  fireEvent.change(promptInput, { target: { value: 'Set answer to 42' } });
  fireEvent.submit(promptInput.closest('form')!);
  assert.ok(await within(aiPanel).findByText('45↑/15↓ tok'));

  // Switch left activity tools (Source Control -> Explorer): AI conversation & open state stay intact
  fireEvent.click(within(toolsNav).getByRole('button', { name: 'Source Control' }));
  assert.ok(screen.getByText('Source Control'));
  assert.ok(within(aiPanel).getByText('45↑/15↓ tok'));

  fireEvent.click(within(toolsNav).getByRole('button', { name: 'Explorer' }));
  assert.ok(screen.getByLabelText('Project file explorer'));
  assert.ok(within(aiPanel).getByText('45↑/15↓ tok'));

  // Resize separator enforces sensible min/max widths leaving >= 360px for editor (1280 - 296 - 360 = 624 max)
  const resizer = within(aiPanel).getByRole('separator', { name: 'Resize AI Assistant panel' });
  assert.equal(resizer.getAttribute('aria-valuemin'), '280');
  assert.equal(resizer.getAttribute('aria-valuemax'), '624');
  assert.equal(resizer.getAttribute('aria-valuenow'), '360');

  fireEvent.mouseDown(resizer, { clientX: 920 });
  fireEvent.mouseMove(window, { clientX: 820 });
  fireEvent.mouseUp(window);
  assert.equal(aiPanel.style.width, '460px');

  // Clamp upper bound (preserves editor usable width) and lower bound (280px)
  fireEvent.mouseDown(resizer, { clientX: 820 });
  fireEvent.mouseMove(window, { clientX: 200 });
  fireEvent.mouseUp(window);
  assert.equal(aiPanel.style.width, '624px');

  fireEvent.keyDown(resizer, { key: 'Home' });
  assert.equal(aiPanel.style.width, '280px');
  fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
  assert.equal(aiPanel.style.width, '304px');

  // Close & reopen AI preserves streamed conversation state
  fireEvent.click(within(aiPanel).getByRole('button', { name: 'Close AI Assistant' }));
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'false');
  fireEvent.click(aiToggle);
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'true');
  assert.ok(within(aiPanel).getByText('45↑/15↓ tok'));

  // Resizing below 1024px auto-collapses open side panels; reopening uses accessible dialog drawer without losing conversation
  window.innerWidth = 768;
  fireEvent(window, new Event('resize'));
  await waitFor(() => {
    assert.equal(aiToggle.getAttribute('aria-pressed'), 'false');
  });
  fireEvent.click(aiToggle);
  assert.equal(aiPanel.getAttribute('role'), 'dialog');
  assert.equal(aiPanel.getAttribute('aria-modal'), 'true');
  assert.ok(within(aiPanel).getByText('45↑/15↓ tok'));
  assert.ok(document.querySelector('header')?.hasAttribute('inert'));

  // Escape closes compact drawer and restores focus to header toggle button
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(document.activeElement, aiToggle);

  // Reopen in compact mode moves focus into the drawer's Close button
  fireEvent.click(aiToggle);
  const drawerCloseBtn = within(aiPanel).getByRole('button', { name: 'Close AI Assistant' });
  assert.equal(document.activeElement, drawerCloseBtn);
});

test('Deep link ?panel=ai opens right-side AI alongside ?file= and #history without replacing Explorer', async (t) => {
  const restoreFetch = mockWorkspaceFetch();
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

  renderWorkspace('/project/p1?file=f-index&panel=ai#history');

  const aiToggle = await screen.findByRole('button', { name: 'Hide AI Assistant' });
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'true');

  // Explorer remains open on the left
  assert.ok(screen.getByLabelText('Project file explorer'));

  // ?file=f-index and #history still work simultaneously
  assert.ok(screen.getByTitle('HTML preview for index.html'));
  assert.equal(screen.getByRole('tab', { name: /History/i }).getAttribute('aria-selected'), 'true');

  // AI right panel is open and stays single-instanced
  const aiPanel = document.getElementById('workspace-ai-panel') as HTMLElement;
  assert.ok(aiPanel);
  assert.equal(aiPanel.classList.contains('hidden'), false);
  assert.equal(within(aiPanel).getByLabelText('Ask AI coding assistant').hasAttribute('disabled'), false);

  // Closing AI clears ?panel=ai without re-opening on subsequent file switches
  fireEvent.click(aiToggle);
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(aiPanel.classList.contains('hidden'), true);

  // Shortcut Cmd/Ctrl+Shift+A toggles AI without hiding Explorer
  const isMac = detectPlatform() === 'mac';
  fireEvent.keyDown(window, {
    key: 'A',
    metaKey: isMac,
    ctrlKey: !isMac,
    shiftKey: true,
  });
  assert.equal(aiToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(aiPanel.classList.contains('hidden'), false);
  assert.ok(screen.getByLabelText('Project file explorer'));
});
