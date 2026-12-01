import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

test('VoiceControl: verifies mic track readyState, STUN-only diagnostics, autoplay "Enable audio" recovery, and two-user signaling', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalRTC = globalThis.RTCPeerConnection;
  const originalMedia = navigator.mediaDevices;
  const originalCreateElement = document.createElement.bind(document);

  let rejectPlay = true;
  let playCalls = 0;

  // Intercept <audio> creation to simulate browser autoplay blocking & recovery on user click
  document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    const el = originalCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'audio') {
      const audio = el as HTMLAudioElement;
      audio.play = () => {
        playCalls += 1;
        if (rejectPlay) {
          return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
        }
        return Promise.resolve();
      };
    }
    return el;
  }) as typeof document.createElement;

  FakeRTCPeerConnection.instances = [];
  (globalThis as unknown as { RTCPeerConnection: typeof FakeRTCPeerConnection }).RTCPeerConnection =
    FakeRTCPeerConnection;

  // Return STUN-only ICE config (no placeholder TURN)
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
            iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
            ttl: 3600,
            maxParticipants: 8,
            turnConfigured: false,
            relayAvailable: false,
            natTraversalMode: 'stun-only',
            warning: 'STUN-only mode: no TURN relay server is configured.',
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

  const trackListeners = new Map<string, Array<() => void>>();
  const liveTrack = {
    kind: 'audio',
    enabled: true,
    readyState: 'live' as 'live' | 'ended',
    addEventListener(ev: string, fn: () => void) {
      const list = trackListeners.get(ev) ?? [];
      list.push(fn);
      trackListeners.set(ev, list);
    },
    removeEventListener(ev: string, fn: () => void) {
      trackListeners.set(ev, (trackListeners.get(ev) ?? []).filter((f) => f !== fn));
    },
    stop() {
      this.readyState = 'ended';
    },
  };
  const liveStream = {
    getTracks: () => [liveTrack],
    getAudioTracks: () => [liveTrack],
  } as unknown as MediaStream;

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => liveStream,
    },
  });

  t.after(() => {
    cleanup();
    document.createElement = originalCreateElement;
    globalThis.fetch = originalFetch;
    (globalThis as unknown as { RTCPeerConnection: typeof RTCPeerConnection }).RTCPeerConnection =
      originalRTC;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMedia,
    });
  });

  // Two sockets connected through a local signaling hub
  const sockA = new FakeSocket();
  sockA.id = 'sock-a';
  const sockB = new FakeSocket();
  sockB.id = 'sock-b';

  const relayMap = new Map<string, FakeSocket>([
    ['sock-a', sockA],
    ['sock-b', sockB],
  ]);

  for (const sock of [sockA, sockB]) {
    const origEmit = sock.emit.bind(sock);
    sock.emit = ((event: string, payload?: any, ack?: (res: any) => void) => {
      if (event === 'voice:offer' || event === 'voice:answer' || event === 'voice:ice-candidate') {
        sock.emitted.push({ event, payload });
        const target = relayMap.get(payload?.to);
        if (target) {
          queueMicrotask(() => {
            EventEmitter.prototype.emit.call(target, event, {
              from: sock.id,
              sdp: payload.sdp,
              candidate: payload.candidate,
            });
          });
        }
        ack?.({ ok: true });
        return true;
      }
      return origEmit(event, payload, ack);
    }) as typeof sock.emit;
  }

  sockA.joinHandler = (_payload, ack) => {
    ack?.({
      ok: true,
      selfSocketId: 'sock-a',
      peers: [{ socketId: 'sock-b' }],
      participants: [
        { userId: 'u1', name: 'Alice', muted: false },
        { userId: 'u2', name: 'Bob', muted: false },
      ],
    });
  };
  sockB.joinHandler = (_payload, ack) => {
    ack?.({
      ok: true,
      selfSocketId: 'sock-b',
      peers: [{ socketId: 'sock-a' }],
      participants: [
        { userId: 'u1', name: 'Alice', muted: false },
        { userId: 'u2', name: 'Bob', muted: false },
      ],
    });
  };

  // Wire Peer B's real PeerManager so offer -> answer -> ICE candidates flow symmetrically
  const { PeerManager } = await import('../realtime/peerManager');
  let peerBStatus = 'disconnected';
  const pmB = new PeerManager({
    projectId: 'p1',
    socket: sockB as never,
    iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
    localStream: null,
    onStatusChange: (s) => {
      peerBStatus = s;
    },
  });
  sockB.on('voice:offer', ({ from, sdp }) => {
    void pmB.handleOffer(from, sdp);
  });
  sockB.on('voice:answer', ({ from, sdp }) => {
    void pmB.handleAnswer(from, sdp);
  });
  sockB.on('voice:ice-candidate', ({ from, candidate }) => {
    void pmB.handleCandidate(from, candidate);
  });
  t.after(() => pmB.destroy());

  render(wrap(<VoiceControl projectId="p1" socket={sockA as never} socketConnected={true} />));
  fireEvent.click(screen.getByRole('button', { name: /Voice/i }));

  assert.ok(await screen.findByText('Connecting'));
  const pcA = FakeRTCPeerConnection.instances[0];

  // Two-user offer -> Peer B handleOffer -> answer relay -> Peer A handleAnswer + ICE candidate relay
  await pcA.onnegotiationneeded?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    sockA.emitted.some(
      (e) => e.event === 'voice:offer' && (e.payload as { to?: string } | undefined)?.to === 'sock-b'
    )
  );
  assert.ok(
    sockB.emitted.some(
      (e) => e.event === 'voice:answer' && (e.payload as { to?: string } | undefined)?.to === 'sock-a'
    )
  );
  assert.ok(pcA.remoteDescription?.sdp);
  assert.notEqual(peerBStatus, 'failed');

  pcA.onicecandidate?.({
    candidate: { candidate: 'candidate:host-a', sdpMid: '0', toJSON: () => ({ candidate: 'candidate:host-a', sdpMid: '0' }) } as unknown as RTCIceCandidate,
  });
  await new Promise((r) => setTimeout(r, 20));
  const pcB = FakeRTCPeerConnection.instances[1];
  assert.equal(pcB.addedCandidates.length, 1);

  pcA.connectionState = 'connected';
  pcA.iceConnectionState = 'connected';
  pcA.onconnectionstatechange?.();

  // Remote audio track arrives while autoplay rejects -> UI shows "Audio blocked" + "Enable audio" action (NOT "Live")
  pcA.ontrack?.({ streams: [{} as MediaStream] });
  assert.ok(await screen.findByText('Audio blocked'));
  assert.equal(screen.queryByText('Live'), null);
  const enableAudioBtn = screen.getByRole('button', { name: /Enable audio/i });
  assert.equal(playCalls, 1);

  // Open popover and verify STUN-only diagnostic is shown
  fireEvent.click(screen.getByRole('button', { name: /Voice channel participants/i }));
  assert.ok(screen.getByText('STUN-only (No TURN)'));
  assert.ok(screen.getByText(/STUN-only mode/i));

  // User clicks "Enable audio" -> play() now succeeds -> UI transitions to "Live"
  rejectPlay = false;
  fireEvent.click(enableAudioBtn);
  await waitFor(() => {
    const muteBtn = screen.getByRole('button', { name: /Mute microphone/i });
    assert.match(muteBtn.getAttribute('title') || '', /Voice status: Live/);
  });
  assert.equal(playCalls, 2);

  // If mic track ends unexpectedly mid-call -> UI stops claiming "Live" and switches to "Mic ended"
  liveTrack.readyState = 'ended';
  for (const fn of trackListeners.get('ended') ?? []) fn();
  await waitFor(() => {
    const muteBtn = screen.getByRole('button', { name: /Mute microphone/i });
    assert.match(muteBtn.getAttribute('title') || '', /Voice status: Mic ended/);
  });
  assert.ok(
    sockA.emitted.some(
      (e) => e.event === 'voice:mute' && (e.payload as { muted?: boolean } | undefined)?.muted === true
    )
  );
});
