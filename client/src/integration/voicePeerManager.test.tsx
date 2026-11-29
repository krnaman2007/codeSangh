import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EventEmitter } from 'node:events';
import { VoiceControl } from '../components/workspace/VoiceControl';
import { AuthProvider } from '../state/authStore';
import { UiProvider, useUiStore } from '../state/uiStore';
import { ToastContainer } from '../components/BrandMark';

class FakeSocket extends EventEmitter {
  id = 'sock-local-1';
  connected = true;
  emitted: Array<{ event: string; payload: unknown }> = [];
  joinHandler: ((payload: unknown, ack?: (res: unknown) => void) => void) | null = null;

  override emit(event: string | symbol, payload?: unknown, ack?: (res: unknown) => void): boolean {
    if (typeof event === 'string') {
      this.emitted.push({ event, payload });
      if (event === 'voice:join' && this.joinHandler) {
        this.joinHandler(payload, ack);
        return true;
      }
      if (event === 'voice:leave' && typeof ack === 'function') {
        ack({ ok: true });
      }
    }
    return super.emit(event, payload as never);
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  iceConnectionState = 'new';
  connectionState = 'new';
  signalingState = 'stable';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  config: RTCConfiguration;
  addedTracks: unknown[] = [];
  transceivers: Array<{ kind: string; init?: unknown }> = [];
  addedCandidates: RTCIceCandidateInit[] = [];
  restartIceCalls = 0;
  closed = false;

  ontrack: ((ev: { streams: MediaStream[]; track?: MediaStreamTrack }) => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  constructor(config: RTCConfiguration = {}) {
    this.config = config;
    FakeRTCPeerConnection.instances.push(this);
  }

  addTrack(track: unknown) {
    this.addedTracks.push(track);
  }

  addTransceiver(kind: string, init?: unknown) {
    this.transceivers.push({ kind, init });
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit) {
    this.localDescription = desc ?? { type: 'offer', sdp: 'fake-sdp' };
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteDescription = desc;
  }

  async addIceCandidate(candidate: RTCIceCandidateInit) {
    this.addedCandidates.push(candidate);
  }

  restartIce() {
    this.restartIceCalls++;
  }

  close() {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

function ToastHost() {
  const { toasts, dismissToast } = useUiStore();
  return <ToastContainer toasts={toasts} onDismiss={dismissToast} />;
}

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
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

test('Module 10 VoiceControl: preserves acquired mic stream on join, tracks real connection status, supports listen-only/TURN fallback, and cleans up on revocation', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalRTC = globalThis.RTCPeerConnection;
  const originalMedia = navigator.mediaDevices;

  FakeRTCPeerConnection.instances = [];
  (globalThis as unknown as { RTCPeerConnection: typeof FakeRTCPeerConnection }).RTCPeerConnection =
    FakeRTCPeerConnection;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/refresh')) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    if (url.endsWith('/voice/ice-servers')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            iceServers: [
              { urls: ['stun:stun.l.google.com:19302'] },
              {
                urls: ['turn:turn.devsync.test:3478?transport=udp'],
                username: '123:u1',
                credential: 'abc',
              },
            ],
            ttl: 3600,
            maxParticipants: 8,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/voice')) {
      return new Response(
        JSON.stringify({ success: true, data: { active: false, participants: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as typeof fetch;

  let stopCount = 0;
  const fakeTrack = {
    kind: 'audio',
    enabled: true,
    stop() {
      stopCount++;
    },
  };
  const fakeStream = {
    getTracks: () => [fakeTrack],
    getAudioTracks: () => [fakeTrack],
  } as unknown as MediaStream;

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => fakeStream,
    },
  });

  t.after(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    (globalThis as unknown as { RTCPeerConnection: typeof RTCPeerConnection }).RTCPeerConnection =
      originalRTC;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMedia,
    });
  });

  const sock = new FakeSocket();
  sock.joinHandler = (_payload, ack) => {
    ack?.({
      ok: true,
      selfSocketId: 'sock-local-1',
      peers: [{ socketId: 'sock-peer-2' }],
      participants: [
        { userId: 'u1', name: 'Local User', muted: false },
        { userId: 'u2', name: 'Remote User', muted: false },
      ],
    });
  };

  render(wrap(<VoiceControl projectId="p1" socket={sock as never} socketConnected={true} />));

  fireEvent.click(screen.getByRole('button', { name: /Voice/i }));

  // Connected state MUST NOT claim "Live" until RTCPeerConnection connects; starts as "Connecting"
  assert.ok(await screen.findByText('Connecting'));
  assert.equal(stopCount, 0); // Mic cleanup bug fixed: newly acquired track was NOT stopped on join!
  assert.equal(FakeRTCPeerConnection.instances.length, 1);

  const pc1 = FakeRTCPeerConnection.instances[0];
  assert.equal(pc1.addedTracks.length, 1);

  // Queued ICE candidate before setRemoteDescription should buffer and flush cleanly after offer arrives
  await sock.emit('voice:ice-candidate', {
    from: 'sock-peer-2',
    candidate: { candidate: 'candidate:buffered' },
  });
  assert.equal(pc1.addedCandidates.length, 0);
  await sock.emit('voice:offer', {
    from: 'sock-peer-2',
    sdp: { type: 'offer', sdp: 'v=0\r\n' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pc1.addedCandidates.length, 1);

  // Transition RTCPeerConnection to connected -> "Live" appears
  pc1.connectionState = 'connected';
  pc1.iceConnectionState = 'connected';
  pc1.onconnectionstatechange?.();
  assert.ok(await screen.findByText('Live'));

  // Mute toggles track.enabled and emits voice:mute
  fireEvent.click(screen.getByRole('button', { name: /Mute microphone/i }));
  assert.equal(fakeTrack.enabled, false);
  assert.ok(sock.emitted.some((e) => e.event === 'voice:mute'));

  // ICE failures trigger restartIce -> then TURN relay fallback!
  pc1.connectionState = 'failed';
  pc1.iceConnectionState = 'failed';
  pc1.oniceconnectionstatechange?.();
  assert.equal(pc1.restartIceCalls, 1);

  pc1.oniceconnectionstatechange?.();
  assert.equal(FakeRTCPeerConnection.instances.length, 2);
  const relayPc = FakeRTCPeerConnection.instances[1];
  assert.equal(relayPc.config.iceTransportPolicy, 'relay');

  // Revocation tears down tracks, closes PeerConnections, and resets UI to disconnected Voice button
  sock.emit('project:access-revoked', { projectId: 'p1' });
  await screen.findByRole('button', { name: /Voice/i });
  assert.equal(stopCount, 1);
  assert.equal(relayPc.closed, true);

  cleanup();

  // Verify listen-only fallback when mic is blocked
  FakeRTCPeerConnection.instances = [];
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => {
        throw new Error('Permission denied');
      },
    },
  });
  render(wrap(<VoiceControl projectId="p1" socket={sock as never} socketConnected={true} />));
  fireEvent.click(screen.getByRole('button', { name: /Voice/i }));
  await screen.findByText('Connecting');
  const listenPc = FakeRTCPeerConnection.instances[0];
  assert.deepEqual(listenPc.transceivers[0], {
    kind: 'audio',
    init: { direction: 'recvonly' },
  });
  listenPc.connectionState = 'connected';
  listenPc.iceConnectionState = 'connected';
  listenPc.onconnectionstatechange?.();
  assert.ok(await screen.findByText('Listen'));
});
