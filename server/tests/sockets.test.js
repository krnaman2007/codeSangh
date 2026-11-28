import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { initSocketServer } from '../src/sockets/index.js';
import { voiceRooms } from '../src/services/voice.service.js';

function startTestSocketServer() {
  const app = express();
  const server = http.createServer(app);
  const io = initSocketServer(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        io,
        server,
        url: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

test('Socket.IO Realtime Gateway & Handlers', async (t) => {
  await t.test('mounts Engine.IO / Socket.IO endpoint and rejects unauthenticated namespace connect', async () => {
    const { io, server, url } = await startTestSocketServer();

    try {
      // 1. Engine.IO polling handshake returns valid session id
      const handshakeRes = await fetch(`${url}/socket.io/?EIO=4&transport=polling`);
      assert.equal(handshakeRes.status, 200);
      const handshakeText = await handshakeRes.text();
      const jsonMatch = handshakeText.match(/^0(\{.*\})/);
      assert.ok(jsonMatch, 'Expected Engine.IO open packet');
      const { sid } = JSON.parse(jsonMatch[1]);

      // 2. Send Socket.IO CONNECT ("40") without auth token -> must receive CONNECT_ERROR ("44...")
      const postRes = await fetch(`${url}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
        method: 'POST',
        body: '40',
      });
      assert.equal(postRes.status, 200);

      const pollRes = await fetch(`${url}/socket.io/?EIO=4&transport=polling&sid=${sid}`);
      const pollText = await pollRes.text();
      assert.ok(pollText.includes('AUTH_REQUIRED'), `Expected AUTH_REQUIRED rejection, got: ${pollText}`);
    } finally {
      io.close();
      await new Promise((r) => server.close(r));
    }
  });

  await t.test('voice signalling handler rejects cross-room relay and enforces cleanup', async () => {
    const { registerVoiceHandlers, leaveAllVoiceRoomsForSocket } = await import(
      '../src/sockets/voice.handlers.js'
    );

    const emitted = [];
    const joinedRooms = new Set();
    const listeners = {};
    const mockSocket = {
      id: 'sock-1',
      data: { user: { id: 'u1', name: 'Om', avatarColor: '#5E5CE6' } },
      join: async (r) => joinedRooms.add(r),
      leave: (r) => joinedRooms.delete(r),
      to: (room) => ({
        emit: (ev, payload) => emitted.push({ target: room, ev, payload }),
      }),
      on: (ev, fn) => {
        listeners[ev] = fn;
      },
    };
    const mockIo = {
      to: (room) => ({
        emit: (ev, payload) => emitted.push({ target: room, ev, payload }),
      }),
    };

    const projectId = '99999999-9999-4999-a999-999999999991';
    voiceRooms.delete(projectId);

    registerVoiceHandlers(mockIo, mockSocket, async () => 'editor');

    // Join voice room
    let joinAck = null;
    await listeners['voice:join']({ projectId, muted: false }, (ack) => {
      joinAck = ack;
    });
    assert.equal(joinAck.ok, true);
    assert.equal(joinAck.participants.length, 1);
    assert.equal(joinedRooms.has(`voice:${projectId}`), true);

    // Reject WebRTC offer to a socket NOT in the voice room
    let offerAck = null;
    listeners['voice:offer'](
      { projectId, to: 'stranger-socket', sdp: { type: 'offer', sdp: 'v=0' } },
      (ack) => {
        offerAck = ack;
      }
    );
    assert.equal(offerAck.ok, false);
    assert.equal(offerAck.code, 'FORBIDDEN');

    // Cleanup on leaveAllVoiceRoomsForSocket
    leaveAllVoiceRoomsForSocket(mockIo, mockSocket);
    assert.equal(voiceRooms.has(projectId), false);
    assert.equal(joinedRooms.has(`voice:${projectId}`), false);
  });

  await t.test('terminal & debug socket handlers enforce roles and unavailable runtime states', async () => {
    const { registerTerminalHandlers } = await import('../src/sockets/terminal.handlers.js');
    const { registerDebugHandlers } = await import('../src/sockets/debug.handlers.js');

    const termListeners = {};
    const debugListeners = {};
    const termSocket = {
      id: 'sock-term',
      data: { projectId: 'proj-1', user: { id: 'u-viewer', name: 'Viewer' } },
      on: (ev, fn) => {
        termListeners[ev] = fn;
      },
    };
    const debugSocket = {
      id: 'sock-debug',
      data: { projectId: 'proj-1', user: { id: 'u-viewer', name: 'Viewer' } },
      on: (ev, fn) => {
        debugListeners[ev] = fn;
      },
    };

    registerTerminalHandlers(termSocket, async () => 'viewer');
    registerDebugHandlers({}, debugSocket, async () => 'viewer');

    let termAck = null;
    await termListeners['terminal:open']({ projectId: 'proj-1' }, (ack) => {
      termAck = ack;
    });
    assert.equal(termAck.ok, false);
    assert.equal(termAck.code, 'FORBIDDEN');

    let debugAck = null;
    await debugListeners['debug:request'](
      { sessionId: 'sess-1', command: 'next' },
      (ack) => {
        debugAck = ack;
      }
    );
    assert.equal(debugAck.ok, false);
    assert.equal(debugAck.code, 'FORBIDDEN');
  });
});
