import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WorkspacePage } from '../components/WorkspacePage';
import { MonacoCodeEditor } from '../components/MonacoCodeEditor';
import { setSocketFactoryForTests } from '../realtime/socketClient';
import { AuthProvider } from '../state/authStore';
import { UiProvider } from '../state/uiStore';

const activeClients: QueryClient[] = [];

class FakeCollabSocket {
  connected = false;
  handlers = new Map<string, Array<(...args: any[]) => void>>();
  io = {
    on: () => {},
    off: () => {},
  };
  auth: unknown = {};
  emitted: Array<{ event: string; payload: any }> = [];
  serverDoc: Y.Doc;
  remoteAwareness: Awareness;

  constructor(initialContent: string) {
    this.serverDoc = new Y.Doc();
    this.serverDoc.getText('monaco').insert(0, initialContent);
    const remoteDoc = new Y.Doc();
    this.remoteAwareness = new Awareness(remoteDoc);
    this.remoteAwareness.setLocalState({
      user: { id: 'u2', name: 'Aarav Mehta', color: '#818CF8' },
      selection: {
        anchor: Y.createRelativePositionFromTypeIndex(this.serverDoc.getText('monaco'), 0),
        head: Y.createRelativePositionFromTypeIndex(this.serverDoc.getText('monaco'), 3),
      },
    });
  }

  on(event: string, cb: (...args: any[]) => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }

  off(event: string, cb: (...args: any[]) => void) {
    const list = this.handlers.get(event) ?? [];
    this.handlers.set(
      event,
      list.filter((fn) => fn !== cb)
    );
    return this;
  }

  removeAllListeners() {
    this.handlers.clear();
    return this;
  }

  emit(event: string, payload?: any, ack?: (res: any) => void) {
    this.emitted.push({ event, payload });
    if (event === 'project:join' && ack) {
      queueMicrotask(() => {
        ack({
          ok: true,
          role: 'owner',
          participants: [
            { userId: 'u1', name: 'Om Upadhyay', email: 'om@devsync.io', role: 'owner', activeFileId: 'f-main' },
            { userId: 'u2', name: 'Aarav Mehta', email: 'aarav@devsync.io', role: 'editor', activeFileId: 'f-main' },
            { userId: 'u3', name: 'Maya Lin', email: 'maya@devsync.io', role: 'viewer', activeFileId: 'f-utils' },
          ],
        });
      });
    } else if (event === 'file:join' && ack) {
      const fid = payload?.fileId;
      queueMicrotask(() => {
        this.trigger('yjs:sync', {
          fileId: fid,
          update: Array.from(Y.encodeStateAsUpdate(this.serverDoc)),
        });
        this.trigger('awareness:update', {
          fileId: fid,
          update: Array.from(
            encodeAwarenessUpdate(this.remoteAwareness, [this.remoteAwareness.doc.clientID])
          ),
        });
        ack({ ok: true, role: 'owner', stateVector: Array.from(Y.encodeStateVector(this.serverDoc)) });
      });
    }
    return this;
  }

  connect() {
    this.connected = true;
    queueMicrotask(() => this.trigger('connect'));
    return this;
  }

  disconnect() {
    this.connected = false;
    return this;
  }

  trigger(event: string, ...args: any[]) {
    for (const cb of this.handlers.get(event) ?? []) {
      cb(...args);
    }
  }
}

test('Top bar displays all online collaborator avatars across mobile and desktop viewports, opens full online roster, and syncs live edits/cursors', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 440 });

  const fakeSocket = new FakeCollabSocket('int main() {}\n');
  setSocketFactoryForTests(() => fakeSocket as unknown as ReturnType<typeof import('../realtime/socketClient').createWorkspaceSocket>);

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'tok-collab',
            user: {
              id: 'u1',
              email: 'om@devsync.io',
              name: 'Om Upadhyay',
              preferences: { aiSuggestions: false },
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
              { key: 'cpp', label: 'C++', ext: '.cpp', monaco: 'cpp', mode: 'run' },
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
              name: 'Collab Graph',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            owner: { id: 'u1', name: 'Om Upadhyay', email: 'om@devsync.io' },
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
              { id: 'f-main', parentId: null, type: 'file', name: 'bfs.cpp', language: 'cpp' },
              { id: 'f-utils', parentId: null, type: 'file', name: 'utils.js', language: 'javascript' },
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
          data: { file: { id: 'f-main', name: 'bfs.cpp', language: 'cpp', content: 'int main() {}\n' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/executions') || url.endsWith('/git') || url.endsWith('/git/status') || url.endsWith('/voice') || url.endsWith('/debug/sessions/active') || url.includes('/projects')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: { items: [], total: 0, initialized: false, fileStatuses: {}, active: false, participants: [], session: null, owned: [], shared: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  t.after(() => {
    setSocketFactoryForTests(null);
    fakeSocket.remoteAwareness.destroy();
    fakeSocket.remoteAwareness.doc.destroy();
    fakeSocket.serverDoc.destroy();
    cleanup();
    for (const qc of activeClients) qc.clear();
    activeClients.length = 0;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    globalThis.fetch = originalFetch;
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  activeClients.push(qc);

  render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <UiProvider>
          <MemoryRouter initialEntries={['/project/p1?file=f-main']}>
            <Routes>
              <Route path="/project/:projectId" element={<WorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </UiProvider>
      </AuthProvider>
    </QueryClientProvider>
  );

  // Even at narrow 440px viewport, all 3 online avatars (OU, AM, ML) render with no hidden sm:flex hiding
  const onlineBtn = await screen.findByRole('button', { name: '3 collaborators online' });
  assert.equal(onlineBtn.parentElement?.className.includes('hidden sm:flex'), false);
  assert.ok(within(onlineBtn).getByText('OU'));
  assert.ok(within(onlineBtn).getByText('AM'));
  assert.ok(within(onlineBtn).getByText('ML'));

  // Clicking the online avatar stack opens the full online roster showing names and active files
  fireEvent.click(onlineBtn);
  const roster = screen.getByRole('dialog', { name: 'Online project collaborators' });
  assert.ok(within(roster).getByText('Om Upadhyay (You)'));
  assert.ok(within(roster).getByText('Aarav Mehta'));
  assert.ok(within(roster).getByText('Maya Lin'));
  assert.ok(within(roster).getByText('Editing utils.js'));

  // File room live cursor indicator reflects collaborator in bfs.cpp & remote edit notice fires cleanly
  assert.ok(screen.getByRole('status', { name: '1 other people viewing this file live' }));

  const prevSv = Y.encodeStateVector(fakeSocket.serverDoc);
  fakeSocket.serverDoc.transact(() => {
    fakeSocket.serverDoc.getText('monaco').insert(0, '// edited by Aarav\n');
  });
  fakeSocket.trigger('yjs:update', {
    fileId: 'f-main',
    update: Array.from(Y.encodeStateAsUpdate(fakeSocket.serverDoc, prevSv)),
    userId: 'u2',
    userName: 'Aarav Mehta',
  });
  assert.ok(await screen.findByText('Aarav Mehta editing'));
});

test('MonacoCodeEditor mounts reliably after initial null activeFile and displays live cursors status & collaborator chips', async (t) => {
  let attachedCalls = 0;
  t.after(() => cleanup());

  const { rerender } = render(
    <MonacoCodeEditor
      openFiles={[]}
      activeFile={null}
      languages={[]}
      canEditCode={true}
      saveStates={{}}
      onSelectTab={() => {}}
      onCloseTab={() => {}}
      onChangeContent={() => {}}
      onModelAttached={() => {
        attachedCalls += 1;
      }}
      liveConnected={true}
      collaboratorsInFile={[
        { userId: 'u2', name: 'Aarav', color: '#818CF8' },
        { userId: 'u3', name: 'Maya', color: '#2DD4BF' },
      ]}
    />
  );

  assert.ok(screen.getByText('No file open'));
  assert.equal(attachedCalls, 0);

  // Transition from null activeFile -> loaded activeFile mounts Monaco & attaches Yjs binding cleanly once
  rerender(
    <MonacoCodeEditor
      openFiles={[
        { id: 'f1', name: 'bfs.cpp', path: 'bfs.cpp', language: 'cpp', content: 'int main() {}\n' },
      ]}
      activeFile={{ id: 'f1', name: 'bfs.cpp', path: 'bfs.cpp', language: 'cpp', content: 'int main() {}\n' }}
      languages={[
        {
          key: 'cpp',
          label: 'C++',
          ext: '.cpp',
          monaco: 'cpp',
          mode: 'run',
          judge0Id: 54,
          debug: true,
          debugAdapter: 'cppdbg',
          envRuntime: 'cpp',
        },
      ]}
      canEditCode={true}
      saveStates={{ f1: 'saved' }}
      onSelectTab={() => {}}
      onCloseTab={() => {}}
      onChangeContent={() => {}}
      onModelAttached={() => {
        attachedCalls += 1;
      }}
      liveConnected={true}
      collaboratorsInFile={[
        { userId: 'u2', name: 'Aarav', color: '#818CF8' },
        { userId: 'u3', name: 'Maya', color: '#2DD4BF' },
      ]}
    />
  );

  await waitFor(() => {
    assert.equal(attachedCalls, 1);
  });
  assert.ok(screen.getByRole('status', { name: '2 other people viewing this file live' }));
  assert.ok(screen.getByText('Aarav'));
  assert.ok(screen.getByText('Maya'));
});
