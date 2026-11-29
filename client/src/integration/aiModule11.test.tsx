import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AiAssistantPanel } from '../components/workspace/AiAssistantPanel';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import { AuthProvider } from '../state/authStore';
import { UiProvider, useUiStore } from '../state/uiStore';
import { ToastContainer } from '../components/BrandMark';
import { YjsWorkspaceManager } from '../realtime/yjsManager';

function ToastHost() {
  const { toasts, dismissToast } = useUiStore();
  return <ToastContainer toasts={toasts} onDismiss={dismissToast} />;
}

const activeClients: QueryClient[] = [];

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  activeClients.push(qc);
  return (
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <UiProvider>
          <ToastHost />
          {ui}
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

test('Module 11 AiAssistantPanel: streams SSE, handles errors & retry, applies Diff/Insert/New File, restricts viewer, and supports undoable Yjs updates', async (t) => {
  const originalFetch = globalThis.fetch;
  let chatAttempt = 0;
  let lastChatBody: Record<string, unknown> | null = null;
  let appliedContent = '';
  let insertedSnippet = '';
  let createdFile: { name: string; language: string; content: string } | null = null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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
    if (url.endsWith('/ai/chat') && init?.method === 'POST') {
      chatAttempt++;
      lastChatBody = JSON.parse(String(init.body || '{}'));
      const encoder = new TextEncoder();
      const attemptNum = chatAttempt;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: meta\ndata: ${JSON.stringify({
                conversationId: 'c-1',
                messageId: `m-${attemptNum}`,
                provider: 'gemini',
                model: 'gemini-2.5-flash',
              })}\n\n`
            )
          );
          if (attemptNum === 1) {
            controller.enqueue(
              encoder.encode(
                `event: error\ndata: ${JSON.stringify({
                  code: 'AI_UNAVAILABLE',
                  message: 'Transient Gemini error',
                })}\n\n`
              )
            );
          } else {
            controller.enqueue(
              encoder.encode(
                `event: delta\ndata: ${JSON.stringify({
                  text: 'Here is a fix:\n```js\nconst fixed = 42;\n```',
                })}\n\n`
              )
            );
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify({
                  messageId: `m-${attemptNum}`,
                  provider: 'gemini',
                  model: 'gemini-2.5-flash',
                  usage: { inputTokens: 80, outputTokens: 20 },
                })}\n\n`
              )
            );
          }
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

  t.after(() => {
    cleanup();
    for (const qc of activeClients) qc.clear();
    activeClients.length = 0;
    globalThis.fetch = originalFetch;
  });

  render(
    wrap(
      <AiAssistantPanel
        projectId="p1"
        aiEnabled={true}
        activeFile={{
          id: 'f1',
          name: 'app.js',
          language: 'javascript',
          content: 'const broken = 1;\n',
        }}
        activeSelection={{ fileId: 'f1', startLine: 1, endLine: 1, text: 'const broken = 1;' }}
        latestExecution={null}
        permissions={getCapabilitiesForRole('editor')}
        inlineSuggestionsEnabled={true}
        onToggleInlineSuggestions={() => {}}
        onApplyCodeToActiveFile={(_fid, next) => {
          appliedContent = next;
        }}
        onInsertCodeAtCursor={(_fid, snippet) => {
          insertedSnippet = snippet;
        }}
        onCreateFileFromAi={async (name, language, content) => {
          createdFile = { name, language, content };
        }}
      />
    )
  );

  // Provider disclosure + selection chip visible
  assert.ok(screen.getByText(/Provider: Google Gemini/i));
  assert.ok(screen.getByRole('button', { name: '@L1-1' }));

  // Switch to Fix mode and submit -> first attempt hits stream error, then Retry succeeds!
  fireEvent.click(screen.getByRole('button', { name: 'Fix' }));
  fireEvent.change(screen.getByLabelText('Ask AI coding assistant'), {
    target: { value: 'Fix broken variable' },
  });
  fireEvent.submit(screen.getByLabelText('Ask AI coding assistant').closest('form')!);

  assert.ok(await screen.findByText(/Transient Gemini error/));
  assert.equal((lastChatBody as { mode?: string } | null)?.mode, 'fix');
  assert.deepEqual(
    ((lastChatBody as { context?: { selection?: unknown } } | null)?.context)?.selection,
    { startLine: 1, endLine: 1 }
  );

  fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
  assert.ok(await screen.findByText('80↑/20↓ tok'));

  // Insert at cursor
  fireEvent.click(screen.getByRole('button', { name: /Insert/i }));
  assert.equal(insertedSnippet, 'const fixed = 42;');

  // Apply Diff opens MonacoDiffSurface before applying
  fireEvent.click(screen.getByRole('button', { name: /Apply Diff/i }));
  const diffEl = await screen.findByTestId('ai-apply-diff-container');
  assert.equal(diffEl.dataset.monacoDiffMounted, 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Apply Suggestion' }));
  assert.equal(appliedContent, 'const fixed = 42;');

  // Create File modal prefills suggested .js filename
  fireEvent.click(screen.getByRole('button', { name: /New File/i }));
  const nameInput = await screen.findByLabelText(/File Name/i);
  assert.equal((nameInput as HTMLInputElement).value, 'generated.js');
  fireEvent.click(screen.getByRole('button', { name: 'Create File' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(createdFile, {
    name: 'generated.js',
    language: 'javascript',
    content: 'const fixed = 42;',
  });

  cleanup();

  // Verify Viewer restrictions disable Apply / Insert / New File
  render(
    wrap(
      <AiAssistantPanel
        projectId="p1"
        aiEnabled={true}
        activeFile={{
          id: 'f1',
          name: 'app.js',
          language: 'javascript',
          content: 'const a = 1;\n',
        }}
        latestExecution={null}
        permissions={getCapabilitiesForRole('viewer')}
        inlineSuggestionsEnabled={false}
        onToggleInlineSuggestions={() => {}}
        onApplyCodeToActiveFile={() => {}}
        onInsertCodeAtCursor={() => {}}
        onCreateFileFromAi={() => {}}
      />
    )
  );
  fireEvent.change(screen.getByLabelText('Ask AI coding assistant'), {
    target: { value: 'Viewer ask' },
  });
  fireEvent.submit(screen.getByLabelText('Ask AI coding assistant').closest('form')!);
  assert.ok(await screen.findByText('80↑/20↓ tok'));
  assert.equal(screen.getByRole('button', { name: /Apply Diff/i }).hasAttribute('disabled'), true);
  assert.equal(screen.getByRole('button', { name: /Insert/i }).hasAttribute('disabled'), true);
  assert.equal(screen.getByRole('button', { name: /New File/i }).hasAttribute('disabled'), true);

  // Verify YjsWorkspaceManager AI apply/insert is collaborative AND undoable!
  const yjs = new YjsWorkspaceManager();
  yjs.getOrCreateDoc('f1', { id: 'u1', name: 'Editor' });
  yjs.replaceContent('f1', 'const initial = 1;\n', 'monaco');
  yjs.replaceContent('f1', 'const fixed = 42;\n', 'ai-apply');
  assert.equal(yjs.getContent('f1'), 'const fixed = 42;\n');
  assert.equal(yjs.undo('f1'), true);
  assert.equal(yjs.getContent('f1'), 'const initial = 1;\n');
  yjs.destroyAll();
});
