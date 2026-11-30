import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Dashboard } from '../components/Dashboard';
import { DashboardPage } from '../components/DashboardPage';
import { WorkspacePage } from '../components/WorkspacePage';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';

const activeClients: QueryClient[] = [];

function LocationProbe() {
  const loc = useLocation();
  return (
    <div data-testid="nav-location">
      {loc.pathname}
      {loc.search}
      {loc.hash}
    </div>
  );
}

function mockDashboardAndWorkspaceFetch(options: {
  owned?: Array<{ id: string; name: string }>;
  shared?: Array<{ id: string; name: string; role: 'editor' | 'viewer'; ownerName: string }>;
} = {}) {
  const originalFetch = globalThis.fetch;
  const owned = options.owned ?? [];
  const shared = options.shared ?? [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-dash',
            user: {
              id: 'u1',
              email: 'adya@devsync.io',
              name: 'Adya User',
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
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/projects?') || url.endsWith('/projects')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            owned: owned.map((p) => ({
              id: p.id,
              name: p.name,
              fileCount: 2,
              folderCount: 0,
              collaboratorCount: 1,
              updatedAt: new Date().toISOString(),
            })),
            shared: shared.map((p) => ({
              id: p.id,
              name: p.name,
              role: p.role,
              owner: { id: 'u-other', name: p.ownerName },
              updatedAt: new Date().toISOString(),
            })),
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
              name: 'Alpha Workspace',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            owner: { id: 'u1', name: 'Adya User', email: 'adya@devsync.io' },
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
            file: { id: 'f-main', name: 'main.js', language: 'javascript', content: 'console.log(1);\n' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/breakpoints')) {
      return new Response(JSON.stringify({ success: true, data: { breakpoints: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/debug/sessions/active')) {
      return new Response(JSON.stringify({ success: true, data: { session: null } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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
    if (url.includes('/executions')) {
      return new Response(
        JSON.stringify({ success: true, data: { executions: [], items: [], total: 0, limit: 15, offset: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/ai/conversations')) {
      return new Response(
        JSON.stringify({ success: true, data: { items: [], page: 1, limit: 20, total: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

function renderDashboardRoute(initialEntry = '/dashboard') {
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
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/project/:projectId" element={<LocationProbe />} />
            </Routes>
          </MemoryRouter>
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

test.afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

test('Zero projects: module shortcuts show informative empty state and open Create Project flow', async (t) => {
  const restoreFetch = mockDashboardAndWorkspaceFetch({ owned: [], shared: [] });
  t.after(restoreFetch);

  renderDashboardRoute();

  await screen.findByText('No projects in this view');
  const modulesNav = screen.getByRole('navigation', { name: 'Workspace modules' });
  const gitBtn = within(modulesNav).getByRole('button', { name: 'Git Version Control' });
  fireEvent.click(gitBtn);

  const emptyDialog = await screen.findByRole('dialog', { name: 'Open Git Version Control' });
  assert.ok(within(emptyDialog).getByText('No projects available yet'));
  assert.ok(within(emptyDialog).getByText(/runs inside a project workspace/i));

  fireEvent.click(within(emptyDialog).getByRole('button', { name: 'Create Project' }));
  const createDialog = await screen.findByRole('dialog', { name: 'Create Project' });
  assert.ok(within(createDialog).getByLabelText(/Project Name/i));
});

test('One accessible project: each module shortcut opens that project with the corresponding deep link', async (t) => {
  const restoreFetch = mockDashboardAndWorkspaceFetch({
    owned: [{ id: 'p1', name: 'SoloProject' }],
    shared: [],
  });
  t.after(restoreFetch);

  const cases: Array<{ buttonName: string; expected: string }> = [
    { buttonName: 'Git Version Control', expected: '/project/p1?panel=git' },
    { buttonName: 'Collaborative Debug', expected: '/project/p1?panel=debug' },
    { buttonName: 'Voice Channels', expected: '/project/p1?panel=voice' },
    { buttonName: 'AI Code Assistant', expected: '/project/p1?panel=ai' },
  ];

  for (const item of cases) {
    renderDashboardRoute();
    await screen.findByText('SoloProject');
    const modulesNav = screen.getByRole('navigation', { name: 'Workspace modules' });
    fireEvent.click(within(modulesNav).getByRole('button', { name: item.buttonName }));

    const loc = await screen.findByTestId('nav-location');
    assert.equal(loc.textContent, item.expected);
    cleanup();
  }
});

test('Multiple accessible projects: module shortcut opens searchable project picker with name and role, preserving dashboard filters', async (t) => {
  const restoreFetch = mockDashboardAndWorkspaceFetch({
    owned: [
      { id: 'p1', name: 'AlphaCore' },
      { id: 'p2', name: 'BetaAPI' },
    ],
    shared: [{ id: 'p3', name: 'GammaShared', role: 'viewer', ownerName: 'Riya' }],
  });
  t.after(restoreFetch);

  renderDashboardRoute();
  await screen.findByText('AlphaCore');
  assert.ok(screen.getByText('GammaShared'));

  // Dashboard filters remain functional
  const collectionsNav = screen.getByRole('navigation', { name: 'Project collections' });
  fireEvent.click(within(collectionsNav).getByRole('button', { name: /Shared with me/i }));
  assert.equal(screen.queryByText('AlphaCore'), null);
  assert.ok(screen.getByText('GammaShared'));
  fireEvent.click(within(collectionsNav).getByRole('button', { name: /All Projects/i }));

  // Even when a search filter narrows the grid, module picker lists all accessible projects
  const sidebarSearch = screen.getAllByLabelText('Search projects')[0] as HTMLInputElement;
  fireEvent.change(sidebarSearch, { target: { value: 'Alpha' } });

  const modulesNav = screen.getByRole('navigation', { name: 'Workspace modules' });
  fireEvent.click(within(modulesNav).getByRole('button', { name: 'Collaborative Debug' }));

  const picker = await screen.findByRole('dialog', { name: 'Open Collaborative Debug' });
  assert.ok(within(picker).getByText('AlphaCore'));
  assert.ok(within(picker).getByText('BetaAPI'));
  assert.ok(within(picker).getByText('GammaShared'));
  assert.ok(within(picker).getAllByText('Owner').length >= 2);
  assert.ok(within(picker).getByText('Viewer'));
  assert.ok(within(picker).getByText('Observing'));

  // Search inside the picker by project name or role
  const pickerSearch = within(picker).getByLabelText('Search projects for module');
  fireEvent.change(pickerSearch, { target: { value: 'Gamma' } });
  assert.equal(within(picker).queryByText('AlphaCore'), null);
  assert.ok(within(picker).getByText('GammaShared'));

  fireEvent.click(within(picker).getByRole('button', { name: /GammaShared/i }));
  const loc = await screen.findByTestId('nav-location');
  assert.equal(loc.textContent, '/project/p3?panel=debug');
});

test('Disabled module feature flags explain unavailability instead of navigating to a broken state', () => {
  const navigated: string[] = [];
  render(
    <Dashboard
      user={{ id: 'u1', name: 'Adya', email: 'adya@devsync.io', initials: 'AD' }}
      projects={[
        {
          id: 'p1',
          name: 'SoloProject',
          role: 'owner',
          ownerName: 'Adya',
          updatedAt: new Date().toISOString(),
        },
      ]}
      searchQuery=""
      onSearchChange={() => {}}
      onOpenProject={(id) => navigated.push(`/project/${id}`)}
      onOpenProjectModule={(id, mod) => navigated.push(`/project/${id}?panel=${mod}`)}
      moduleFlags={{ git: true, debug: false, voice: false, aiAssistant: true }}
      onCreateProject={() => ({})}
      onRenameProject={() => ({})}
      onDeleteProject={() => ({})}
      onSignOut={() => {}}
    />
  );

  const modulesNav = screen.getByRole('navigation', { name: 'Workspace modules' });
  const debugBtn = within(modulesNav).getByRole('button', {
    name: 'Collaborative Debug (Unavailable)',
  });
  assert.equal(debugBtn.getAttribute('aria-disabled'), 'true');
  fireEvent.click(debugBtn);

  const dialog = screen.getByRole('dialog', { name: 'Collaborative Debug unavailable' });
  assert.ok(within(dialog).getByText(/VITE_FEATURE_DEBUG=false/));
  assert.equal(navigated.length, 0);
});

test('WorkspacePage handles ?panel=git, ?panel=debug, ?panel=ai, and ?panel=voice (focuses Voice without auto-joining mic) while preserving ?file= and #history', async (t) => {
  const restoreFetch = mockDashboardAndWorkspaceFetch({
    owned: [{ id: 'p1', name: 'Alpha Workspace' }],
  });
  let getUserMediaCalls = 0;
  const origMedia = navigator.mediaDevices;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => {
        getUserMediaCalls += 1;
        return {} as MediaStream;
      },
    },
  });

  t.after(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: origMedia,
    });
    restoreFetch();
  });

  const renderWs = (entry: string) => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });
    activeClients.push(qc);
    return render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <UiProvider>
            <MemoryRouter initialEntries={[entry]}>
              <Routes>
                <Route path="/project/:projectId" element={<WorkspacePage />} />
              </Routes>
            </MemoryRouter>
          </UiProvider>
        </AuthProvider>
      </QueryClientProvider>
    );
  };

  // 1. ?panel=git&file=f-main opens Git panel and preserves main.js
  renderWs('/project/p1?panel=git&file=f-main');
  assert.ok(await screen.findByLabelText('Source Control panel'));
  assert.ok(screen.getByRole('tab', { name: /main\.js/i }));
  cleanup();

  // 2. ?panel=debug&file=f-main#history opens Debug panel AND History bottom tab
  renderWs('/project/p1?panel=debug&file=f-main#history');
  assert.ok(await screen.findByText('Collaborative Debug'));
  assert.equal(screen.getByRole('tab', { name: /History/i }).getAttribute('aria-selected'), 'true');
  cleanup();

  // 3. ?panel=ai opens right-side AI panel
  renderWs('/project/p1?panel=ai');
  const aiPanel = await waitFor(() => {
    const el = document.getElementById('workspace-ai-panel');
    assert.ok(el);
    return el;
  });
  assert.equal(aiPanel.classList.contains('hidden'), false);
  cleanup();

  // 4. ?panel=voice exposes & highlights top-bar Voice control WITHOUT requesting mic or joining
  renderWs('/project/p1?panel=voice&file=f-main');
  assert.ok(await screen.findByText('Voice Channel Ready'));
  const voiceWrap = document.querySelector('[data-voice-highlighted="true"]') as HTMLElement;
  assert.ok(voiceWrap);
  assert.equal(getUserMediaCalls, 0);
  assert.ok(screen.getByRole('tab', { name: /main\.js/i }));
});
