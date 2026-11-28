import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SOCKET_EVENTS,
  isSocketAuthError,
  refreshSocketAuth,
} from './socketClient';
import { setAccessToken } from '../api/client';

test('Client Socket Contracts & TOKEN_EXPIRED Recovery Helper', async () => {
  assert.equal(SOCKET_EVENTS.AWARENESS_UPDATE, 'awareness:update');
  assert.equal(SOCKET_EVENTS.ACCESS_CHANGED, 'access:changed');
  assert.equal(SOCKET_EVENTS.TREE_CREATED, 'tree:created');
  assert.equal(SOCKET_EVENTS.FILE_DELETED, 'file:deleted');
  assert.equal(SOCKET_EVENTS.COLLAB_CHANGED, 'collab:changed');

  // Detects structured err.data.code AND string message patterns
  assert.equal(isSocketAuthError({ data: { code: 'TOKEN_EXPIRED' }, message: 'Unauthorized' }), true);
  assert.equal(isSocketAuthError({ message: '401 TOKEN_EXPIRED: Invalid or expired token' }), true);
  assert.equal(isSocketAuthError({ message: 'Network timeout' }), false);

  // refreshSocketAuth swaps socket.auth.token from /auth/refresh response
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: {
          accessToken: 'fresh-recovered-jwt',
          user: { id: 'u1', name: 'Om', email: 'om@devsync.dev' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  try {
    setAccessToken(null);
    const mockSocket = { auth: { token: 'expired-jwt' } } as unknown as Parameters<
      typeof refreshSocketAuth
    >[0];
    const ok = await refreshSocketAuth(mockSocket);
    assert.equal(ok, true);
    assert.equal((mockSocket.auth as { token?: string }).token, 'fresh-recovered-jwt');
  } finally {
    setAccessToken(null);
    globalThis.fetch = originalFetch;
  }
});
