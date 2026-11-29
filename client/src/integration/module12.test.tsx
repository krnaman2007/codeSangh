import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildSandboxedHtmlSrcDoc, extractHtmlAssetRefs } from '../utils/htmlPreview';
import { MonacoCodeEditor } from '../components/MonacoCodeEditor';
import { WorkspacePage } from '../components/WorkspacePage';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';

const activeClients: QueryClient[] = [];

test('Module 12 HTML Preview: inlines linked relative CSS, JS, and SVG assets securely into sandboxed srcDoc', () => {
  const html = `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="./styles/app.css" />
    <link rel="stylesheet" href="https://cdn.example.com/external.css" />
  </head>
  <body>
    <img src="../assets/logo.svg" alt="logo" />
    <script src="scripts/main.js"></script>
  </body>
</html>`;

  const refs = extractHtmlAssetRefs(html, 'pages/index.html');
  assert.deepEqual(refs, ['pages/styles/app.css', 'assets/logo.svg', 'pages/scripts/main.js']);

  const { srcDoc, inlinedCount } = buildSandboxedHtmlSrcDoc(html, 'pages/index.html', {
    'pages/styles/app.css': 'body { color: #fff; }',
    'pages/scripts/main.js': 'console.log("hi");',
    'assets/logo.svg': '<svg viewBox="0 0 10 10"></svg>',
  });

  assert.equal(inlinedCount, 3);
  assert.ok(srcDoc.includes('<style data-devsync-asset="pages/styles/app.css">'));
  assert.ok(srcDoc.includes('body { color: #fff; }'));
  assert.ok(srcDoc.includes('<script data-devsync-asset="pages/scripts/main.js">'));
  assert.ok(srcDoc.includes('data:image/svg+xml;charset=utf-8,'));
  // External CSS remains untouched (never fetched/inlined)
  assert.ok(srcDoc.includes('https://cdn.example.com/external.css'));
});

test('Module 12 MonacoCodeEditor & WorkspacePage: supports ?file= & #history deep links and sandboxed HTML preview iframe without allow-same-origin', async (t) => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-m12',
            user: { id: 'u1', email: 'm12@devsync.io', name: 'M12 User', preferences: {} },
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
              { key: 'html', label: 'HTML', ext: '.html', monaco: 'html', mode: 'preview' },
              { key: 'css', label: 'CSS', ext: '.css', monaco: 'css', mode: 'none' },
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
              name: 'DeepLink App',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            owner: { id: 'u1', name: 'M12 User', email: 'm12@devsync.io' },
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
                id: 'f-readme',
                parentId: null,
                type: 'file',
                name: 'readme.txt',
                language: 'text',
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
    if (url.endsWith('/files/f-index')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            file: {
              id: 'f-index',
              name: 'index.html',
              language: 'html',
              content: '<link rel="stylesheet" href="style.css" /><h1>Hello</h1>',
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
              content: 'h1 { color: indigo; }',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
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

  t.after(() => {
    cleanup();
    for (const qc of activeClients) qc.clear();
    activeClients.length = 0;
    globalThis.fetch = originalFetch;
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  activeClients.push(qc);

  render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <UiProvider>
          <MemoryRouter initialEntries={['/project/p1?file=f-index#history']}>
            <Routes>
              <Route path="/project/:projectId" element={<WorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );

  // ?file=f-index opens index.html tab and renders sandboxed HTML preview with auto-fetched style.css
  const iframe = (await screen.findByTitle(
    'HTML preview for index.html'
  )) as HTMLIFrameElement;
  assert.equal(iframe.getAttribute('sandbox'), 'allow-scripts');

  // Wait for sibling CSS auto-fetch to populate srcDoc
  await new Promise((r) => setTimeout(r, 80));
  const srcDoc = iframe.getAttribute('srcdoc') || '';
  assert.ok(srcDoc.includes('h1 { color: indigo; }'));

  // #history opens History tab automatically
  const historyTab = screen.getByRole('tab', { name: /History/i });
  assert.equal(historyTab.getAttribute('aria-selected'), 'true');
  assert.ok(screen.getByText('1 asset(s) linked'));

  cleanup();

  // Direct MonacoCodeEditor check for sandbox without allow-same-origin
  render(
    <MonacoCodeEditor
      openFiles={[
        { id: '1', name: 'a.html', path: 'a.html', language: 'html', content: '<p>Hi</p>' },
      ]}
      activeFile={{ id: '1', name: 'a.html', path: 'a.html', language: 'html', content: '<p>Hi</p>' }}
      languages={[]}
      canEditCode={true}
      saveStates={{ '1': 'saved' }}
      onSelectTab={() => {}}
      onCloseTab={() => {}}
      onChangeContent={() => {}}
    />
  );
  const frame2 = screen.getByTitle('HTML preview for a.html');
  assert.equal(frame2.getAttribute('sandbox'), 'allow-scripts');
});
