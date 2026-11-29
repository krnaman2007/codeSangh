import type { Socket } from 'socket.io-client';

export type VoiceConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'waiting'
  | 'connected'
  | 'reconnecting'
  | 'failed';

interface PeerEntry {
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  remoteDescSet: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  iceRetryCount: number;
  relayFallback: boolean;
  connected: boolean;
  audioEl?: HTMLAudioElement;
}

export interface PeerManagerOptions {
  projectId: string;
  socket: Socket;
  iceServers: RTCIceServer[];
  localStream: MediaStream | null;
  maxParticipants?: number;
  onStatusChange: (status: VoiceConnectionStatus) => void;
  onWarning?: (message: string) => void;
}

function hasTurnServer(iceServers: RTCIceServer[]): boolean {
  return iceServers.some((srv) => {
    const urls = Array.isArray(srv.urls) ? srv.urls : [srv.urls];
    return urls.some((u) => typeof u === 'string' && /^turns?:/i.test(u));
  });
}

export class PeerManager {
  private readonly projectId: string;
  private socket: Socket;
  private iceServers: RTCIceServer[];
  private localStream: MediaStream | null;
  private maxParticipants: number;
  private onStatusChange: (status: VoiceConnectionStatus) => void;
  private onWarning?: (message: string) => void;
  private peers = new Map<string, PeerEntry>();
  private destroyed = false;

  constructor(options: PeerManagerOptions) {
    this.projectId = options.projectId;
    this.socket = options.socket;
    this.iceServers = options.iceServers;
    this.localStream = options.localStream;
    this.maxParticipants = options.maxParticipants ?? 8;
    this.onStatusChange = options.onStatusChange;
    this.onWarning = options.onWarning;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  updateSocket(socket: Socket): void {
    this.socket = socket;
  }

  setMuted(muted: boolean): void {
    if (!this.localStream) return;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !muted;
    }
  }

  evaluateStatus(): void {
    if (this.destroyed) {
      this.onStatusChange('disconnected');
      return;
    }
    if (this.peers.size === 0) {
      this.onStatusChange('waiting');
      return;
    }
    let anyConnected = false;
    let anyReconnecting = false;
    let allFailed = true;
    for (const entry of this.peers.values()) {
      if (entry.connected) anyConnected = true;
      const state = entry.pc.connectionState || entry.pc.iceConnectionState;
      if (state === 'disconnected' || entry.iceRetryCount > 0) anyReconnecting = true;
      if (state !== 'failed') allFailed = false;
    }
    if (anyConnected) {
      this.onStatusChange('connected');
    } else if (allFailed) {
      this.onStatusChange('failed');
    } else if (anyReconnecting) {
      this.onStatusChange('reconnecting');
    } else {
      this.onStatusChange('connecting');
    }
  }

  createPeer(peerSocketId: string, polite: boolean, forceRelay = false): PeerEntry | null {
    if (this.destroyed || typeof RTCPeerConnection === 'undefined') return null;
    if (!this.peers.has(peerSocketId) && this.peers.size >= Math.max(1, this.maxParticipants - 1)) {
      this.onWarning?.(`Voice peer mesh limit (${this.maxParticipants} participants) reached.`);
      return null;
    }

    this.removePeer(peerSocketId, false);

    const rtcConfig: RTCConfiguration = {
      iceServers: this.iceServers,
      ...(forceRelay ? { iceTransportPolicy: 'relay' } : {}),
    };
    const pc = new RTCPeerConnection(rtcConfig);
    const entry: PeerEntry = {
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      remoteDescSet: false,
      pendingCandidates: [],
      iceRetryCount: forceRelay ? 1 : 0,
      relayFallback: forceRelay,
      connected: false,
    };

    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        pc.addTrack(track, this.localStream);
      }
    } else if (typeof pc.addTransceiver === 'function') {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    pc.ontrack = (event) => {
      if (typeof document === 'undefined') return;
      const remoteStream =
        event.streams?.[0] ??
        (typeof MediaStream !== 'undefined' && event.track ? new MediaStream([event.track]) : null);
      if (!remoteStream) return;
      if (!entry.audioEl) {
        const audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.setAttribute('playsinline', 'true');
        audioEl.style.display = 'none';
        document.body.appendChild(audioEl);
        entry.audioEl = audioEl;
      }
      entry.audioEl.srcObject = remoteStream;
      if (typeof entry.audioEl.play === 'function') {
        void entry.audioEl.play().catch(() => {
          this.onWarning?.('Audio playback paused by browser autoplay policy.');
        });
      }
    };

    pc.onicecandidate = (event) => {
      if (this.destroyed) return;
      if (event.candidate && this.socket?.connected) {
        this.socket.emit('voice:ice-candidate', {
          projectId: this.projectId,
          to: peerSocketId,
          candidate:
            typeof event.candidate.toJSON === 'function'
              ? event.candidate.toJSON()
              : event.candidate,
        });
      }
    };

    pc.onnegotiationneeded = async () => {
      if (this.destroyed || !this.socket?.connected) return;
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.socket.emit('voice:offer', {
            projectId: this.projectId,
            to: peerSocketId,
            sdp: pc.localDescription,
          });
        }
      } catch {
        // Ignore transient negotiation errors
      } finally {
        entry.makingOffer = false;
      }
    };

    const handleStateTransition = () => {
      if (this.destroyed) return;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        entry.connected = true;
        entry.iceRetryCount = 0;
        this.evaluateStatus();
        return;
      }
      if (conn === 'failed' || ice === 'failed') {
        entry.connected = false;
        if (entry.iceRetryCount === 0 && typeof pc.restartIce === 'function') {
          entry.iceRetryCount = 1;
          this.evaluateStatus();
          pc.restartIce();
          return;
        }
        if (!entry.relayFallback && hasTurnServer(this.iceServers)) {
          this.onWarning?.('Direct connection failed — switching peer to TURN relay fallback.');
          const next = this.createPeer(peerSocketId, polite, true);
          if (next) {
            this.evaluateStatus();
            return;
          }
        }
      } else if (conn === 'disconnected' || ice === 'disconnected') {
        entry.connected = false;
      }
      this.evaluateStatus();
    };

    pc.oniceconnectionstatechange = handleStateTransition;
    pc.onconnectionstatechange = handleStateTransition;

    this.peers.set(peerSocketId, entry);
    this.evaluateStatus();
    return entry;
  }

  async handleOffer(from: string, sdp: RTCSessionDescriptionInit): Promise<void> {
    if (this.destroyed || !from || !sdp) return;
    const entry = this.peers.get(from) ?? this.createPeer(from, true);
    if (!entry) return;

    const readyForOffer =
      !entry.makingOffer &&
      (entry.pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
    const offerCollision = sdp.type === 'offer' && !readyForOffer;
    entry.ignoreOffer = !entry.polite && offerCollision;
    if (entry.ignoreOffer) return;

    entry.isSettingRemoteAnswerPending = sdp.type === 'answer';
    try {
      await entry.pc.setRemoteDescription(sdp);
      entry.remoteDescSet = true;
      await this.flushCandidates(entry);
    } finally {
      entry.isSettingRemoteAnswerPending = false;
    }

    if (sdp.type === 'offer') {
      await entry.pc.setLocalDescription();
      if (entry.pc.localDescription && this.socket?.connected) {
        this.socket.emit('voice:answer', {
          projectId: this.projectId,
          to: from,
          sdp: entry.pc.localDescription,
        });
      }
    }
  }

  async handleAnswer(from: string, sdp: RTCSessionDescriptionInit): Promise<void> {
    if (this.destroyed) return;
    const entry = this.peers.get(from);
    if (!entry || !sdp) return;
    entry.isSettingRemoteAnswerPending = true;
    try {
      await entry.pc.setRemoteDescription(sdp);
      entry.remoteDescSet = true;
      await this.flushCandidates(entry);
    } catch {
      // Ignore stale answer
    } finally {
      entry.isSettingRemoteAnswerPending = false;
    }
  }

  async handleCandidate(from: string, candidate: RTCIceCandidateInit): Promise<void> {
    if (this.destroyed || !candidate) return;
    const entry = this.peers.get(from);
    if (!entry) return;
    if (!entry.remoteDescSet) {
      entry.pendingCandidates.push(candidate);
      return;
    }
    try {
      await entry.pc.addIceCandidate(candidate);
    } catch {
      // Ignore stale candidate
    }
  }

  private async flushCandidates(entry: PeerEntry): Promise<void> {
    while (entry.pendingCandidates.length > 0) {
      const next = entry.pendingCandidates.shift();
      if (!next) continue;
      try {
        await entry.pc.addIceCandidate(next);
      } catch {
        // Ignore stale candidate
      }
    }
  }

  removePeer(peerSocketId: string, reevaluate = true): void {
    const entry = this.peers.get(peerSocketId);
    if (!entry) return;
    try {
      entry.pc.onicecandidate = null;
      entry.pc.ontrack = null;
      entry.pc.onnegotiationneeded = null;
      entry.pc.oniceconnectionstatechange = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.close();
    } catch {
      // Ignore
    }
    if (entry.audioEl) {
      try {
        entry.audioEl.pause?.();
      } catch {
        // Ignore
      }
      entry.audioEl.srcObject = null;
      entry.audioEl.remove();
    }
    this.peers.delete(peerSocketId);
    if (reevaluate) this.evaluateStatus();
  }

  closeAllPeers(): void {
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id, false);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.closeAllPeers();
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
    }
    this.onStatusChange('disconnected');
  }
}
