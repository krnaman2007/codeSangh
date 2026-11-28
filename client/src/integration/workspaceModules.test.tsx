import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AiAssistantPanel } from '../components/workspace/AiAssistantPanel';
import { EnvironmentPanel } from '../components/workspace/EnvironmentPanel';
import { GitPanel } from '../components/workspace/GitPanel';
import { VoiceControl } from '../components/workspace/VoiceControl';
import { DebugPanel } from '../components/workspace/DebugPanel';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import { AuthProvider } from '../state/authStore';
import { UiProvider, useUiStore } from '../state/uiStore';
import { ToastContainer } from '../components/BrandMark';

const activeClients: QueryClient[] = [];

function TestToastHost() {
  const { toasts, dismissToast } = useUiStore();
  return <ToastContainer toasts={toasts} onDismiss={dismissToast} />;
}

function createWrapper(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  activeClients.push(qc);
  return (
    <QueryClientProvider client={qc}>
      <UiProvider>
        <AuthProvider>
          {ui}
          <TestToastHost />
        </AuthProvider>
      </UiProvider>
    </QueryClientProvider>
  );
}

test.afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

test('AiAssistantPanel streams real SSE chunks and respects AI_DISABLED state', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/refresh')) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    if (url.includes('/ai/conversations')) {
      return new Response(
        JSON.stringify({ success: true, data: { items: [], page: 1, limit: 20, total: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/ai/chat')) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('event: meta\ndata: {"conversationId":"c1","messageId":"m1"}\n\n')
          );
          controller.enqueue(
            encoder.encode('event: delta\ndata: {"text":"Use Array.isArray() check."}\n\n')
          );
          controller.enqueue(
            encoder.encode('event: done\ndata: {"messageId":"m1","usage":{"inputTokens":10,"outputTokens":8}}\n\n')
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  try {
    const perms = getCapabilitiesForRole('owner');
    const { rerender } = render(
      createWrapper(
        <AiAssistantPanel
          projectId="p1"
          aiEnabled={true}
          activeFile={{ id: 'f1', name: 'app.js', language: 'javascript', content: 'const a = 1;' }}
          latestExecution={null}
          permissions={perms}
          inlineSuggestionsEnabled={true}
          onToggleInlineSuggestions={() => {}}
          onApplyCodeToActiveFile={() => {}}
        />
      )
    );

    const input = await screen.findByLabelText('Ask AI coding assistant');
    fireEvent.change(input, { target: { value: 'How do I check arrays?' } });
    fireEvent.submit(input.closest('form')!);

    assert.ok(await screen.findByText(/Use Array\.isArray\(\) check\./));

    // When owner disables AI, panel shows explicit disabled notice and disables input
    rerender(
      createWrapper(
        <AiAssistantPanel
          projectId="p1"
          aiEnabled={false}
          activeFile={{ id: 'f1', name: 'app.js', language: 'javascript', content: 'const a = 1;' }}
          latestExecution={null}
          permissions={perms}
          inlineSuggestionsEnabled={true}
          onToggleInlineSuggestions={() => {}}
          onApplyCodeToActiveFile={() => {}}
        />
      )
    );

    assert.ok(await screen.findByText(/AI is turned off for this project/));
    assert.equal(screen.getByLabelText('Ask AI coding assistant').hasAttribute('disabled'), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('EnvironmentPanel shows explicit failed/unavailable state instead of fake ready timer', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/refresh')) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    if (url.endsWith('/environments/runtimes')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            runtimes: [
              {
                key: 'node',
                label: 'Node.js',
                versions: ['20'],
                defaultVersion: '20',
                managers: ['npm', 'apt'],
                languages: ['javascript'],
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/environment/build-log')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            status: 'failed',
            builtAt: null,
            log: '[Build failed] DOCKER_UNAVAILABLE: Docker daemon is unavailable.',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/environment')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            environment: {
              configured: true,
              runtime: 'node',
              runtimeVersion: '20',
              dependencies: [],
              envVars: {},
              executionMode: 'environment',
              status: 'failed',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  try {
    render(
      createWrapper(
        <EnvironmentPanel
          projectId="p1"
          nodes={[]}
          permissions={getCapabilitiesForRole('owner')}
        />
      )
    );

    assert.ok(await screen.findByText(/Container environment unavailable \/ failed/i));
    assert.ok(await screen.findByText(/DOCKER_UNAVAILABLE/));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GitPanel stages and commits changes via real REST endpoints', async () => {
  const originalFetch = globalThis.fetch;
  let commitCalled = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith('/auth/refresh')) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    if (url.endsWith('/git')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: { initialized: true, branch: 'main', remote: null, headCommit: null },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/git/status')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            status: {
              clean: false,
              branch: 'main',
              staged: ['app.js'],
              modified: [],
              untracked: [],
              deleted: [],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/git/branches')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: { current: 'main', branches: [{ name: 'main', sha: 'abc1234', current: true }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/git/log')) {
      return new Response(
        JSON.stringify({ success: true, data: { items: [], page: 1, limit: 20, total: 0 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/git/commit') && method === 'POST') {
      commitCalled = true;
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            commit: {
              sha: 'deadbeef1234567',
              message: 'Add feature',
              author: { name: 'Om', email: 'om@example.com' },
              committedAt: new Date().toISOString(),
            },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  try {
    render(
      createWrapper(<GitPanel projectId="p1" permissions={getCapabilitiesForRole('editor')} />)
    );

    const msgBox = await screen.findByPlaceholderText('Commit message…');
    fireEvent.change(msgBox, { target: { value: 'Add feature' } });
    fireEvent.click(screen.getByRole('button', { name: /Commit Staged \(1\)/i }));

    assert.ok(await screen.findByText(/Committed deadbee/i));
    assert.equal(commitCalled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('VoiceControl disables join when socket is disconnected and DebugPanel shows unavailable on 503 DOCKER_UNAVAILABLE', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith('/auth/refresh')) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    if (url.endsWith('/voice') || url.endsWith('/debug/sessions/active')) {
      return new Response(
        JSON.stringify({ success: true, data: { active: false, participants: [], session: null } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/debug') && method === 'POST') {
      return new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'DOCKER_UNAVAILABLE',
            message: 'Docker daemon is unavailable.',
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  try {
    render(
      createWrapper(
        <>
          <VoiceControl projectId="p1" socket={null} socketConnected={false} />
          <DebugPanel
            projectId="p1"
            activeFile={{ id: 'f1', name: 'app.js', language: 'javascript' }}
            breakpoints={[3]}
            onToggleBreakpoint={() => {}}
            permissions={getCapabilitiesForRole('owner')}
            socket={null}
            socketConnected={false}
          />
        </>
      )
    );

    const voiceBtn = screen.getByRole('button', { name: /Voice/i });
    assert.equal(voiceBtn.hasAttribute('disabled'), true);

    const startDebugBtn = await screen.findByRole('button', { name: /Start/i });
    fireEvent.click(startDebugBtn);
    assert.ok(await screen.findByText(/Debugger runtime unavailable/i));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
