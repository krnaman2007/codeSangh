import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, PhoneOff, Volume2 } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import { ApiClientError } from '../../api/errors';
import { voiceApi } from '../../api/voice.api';
import { useAuth } from '../../state/authStore';
import { useUiStore } from '../../state/uiStore';
import { GlassButton, GlassPanel, Tooltip } from '../ui';

interface VoiceParticipant {
  userId: string;
  name: string;
  avatarColor?: string;
  muted: boolean;
  speaking?: boolean;
}

interface VoiceControlProps {
  projectId: string;
  socket: Socket | null;
  socketConnected: boolean;
}

interface PeerState {
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  audioEl?: HTMLAudioElement;
}

export function VoiceControl({ projectId, socket, socketConnected }: VoiceControlProps) {
  const { user } = useAuth();
  const { pushToast } = useUiStore();

  const [joined, setJoined] = useState(false);
  const [joining, setJoining] = useState(false);
  const [listenOnly, setListenOnly] = useState(false);
  const [muted, setMuted] = useState(false);
  const [speakingUsers, setSpeakingUsers] = useState<Record<string, boolean>>({});
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [remoteParticipants, setRemoteParticipants] = useState<VoiceParticipant[]>([]);

  const streamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef<Map<string, PeerState>>(new Map());
  const iceServersRef = useRef<RTCIceServer[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);

  const cleanupPeer = (peerSocketId: string) => {
    const entry = peersRef.current.get(peerSocketId);
    if (!entry) return;
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    if (entry.audioEl) {
      entry.audioEl.srcObject = null;
      entry.audioEl.remove();
    }
    peersRef.current.delete(peerSocketId);
  };

  const cleanupAllPeersAndMedia = () => {
    for (const peerSocketId of Array.from(peersRef.current.keys())) {
      cleanupPeer(peerSocketId);
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
  };

  const createPeerConnection = (peerSocketId: string, polite: boolean): PeerState | null => {
    if (typeof RTCPeerConnection === 'undefined') return null;
    cleanupPeer(peerSocketId);

    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    const state: PeerState = {
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
    };

    if (streamRef.current) {
      for (const track of streamRef.current.getAudioTracks()) {
        pc.addTrack(track, streamRef.current);
      }
    }

    pc.ontrack = (event) => {
      const remoteStream = event.streams[0];
      if (!remoteStream || typeof document === 'undefined') return;
      if (!state.audioEl) {
        const audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.setAttribute('playsinline', 'true');
        audioEl.style.display = 'none';
        document.body.appendChild(audioEl);
        state.audioEl = audioEl;
      }
      state.audioEl.srcObject = remoteStream;
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && socket?.connected) {
        socket.emit('voice:ice-candidate', {
          projectId,
          to: peerSocketId,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.onnegotiationneeded = async () => {
      if (!socket?.connected) return;
      try {
        state.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          socket.emit('voice:offer', {
            projectId,
            to: peerSocketId,
            sdp: pc.localDescription,
          });
        }
      } catch {
        // Ignore transient negotiation errors
      } finally {
        state.makingOffer = false;
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        pc.restartIce?.();
      }
    };

    peersRef.current.set(peerSocketId, state);
    return state;
  };

  const startSpeakingDetector = (stream: MediaStream) => {
    if (typeof AudioContext === 'undefined') return;
    try {
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      audioCtxRef.current = ctx;

      const data = new Uint8Array(analyser.frequencyBinCount);
      let lastSent = 0;
      let prevSpeaking = false;

      const tick = () => {
        analyser.getByteFrequencyData(data);
        const avg = data.reduce((sum, v) => sum + v, 0) / Math.max(1, data.length);
        const isSpeakingNow = avg > 16;
        const now = Date.now();
        if (
          socket?.connected &&
          (isSpeakingNow !== prevSpeaking || now - lastSent > 400)
        ) {
          prevSpeaking = isSpeakingNow;
          lastSent = now;
          socket.emit('voice:speaking', { projectId, speaking: isSpeakingNow });
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch {
      // Browser audio analyser unavailable
    }
  };

  // Load initial voice session occupancy before joining
  useEffect(() => {
    let active = true;
    if (!projectId) return;
    void voiceApi
      .getVoiceSession(projectId)
      .then((res) => {
        if (active) setRemoteParticipants(res.participants);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [projectId]);

  useEffect(() => {
    return () => {
      cleanupAllPeersAndMedia();
      if (socket?.connected && joined) {
        socket.emit('voice:leave', { projectId });
      }
    };
  }, [projectId, socket, joined]);

  useEffect(() => {
    if (!socket) return;

    const handleParticipants = (payload: { participants?: VoiceParticipant[] }) => {
      if (Array.isArray(payload?.participants)) {
        setRemoteParticipants(payload.participants);
      }
    };

    const handleUserJoined = async (peer: { socketId: string }) => {
      if (!joined || !peer?.socketId) return;
      createPeerConnection(peer.socketId, false);
    };

    const handleUserLeft = ({ socketId }: { socketId?: string }) => {
      if (socketId) cleanupPeer(socketId);
    };

    const handleOffer = async ({ from, sdp }: { from: string; sdp: RTCSessionDescriptionInit }) => {
      if (!joined || !from || !sdp) return;
      const state = peersRef.current.get(from) ?? createPeerConnection(from, true);
      if (!state) return;

      const offerCollision =
        sdp.type === 'offer' && (state.makingOffer || state.pc.signalingState !== 'stable');
      state.ignoreOffer = !state.polite && offerCollision;
      if (state.ignoreOffer) return;

      await state.pc.setRemoteDescription(sdp);
      if (sdp.type === 'offer') {
        await state.pc.setLocalDescription();
        if (state.pc.localDescription) {
          socket.emit('voice:answer', {
            projectId,
            to: from,
            sdp: state.pc.localDescription,
          });
        }
      }
    };

    const handleAnswer = async ({ from, sdp }: { from: string; sdp: RTCSessionDescriptionInit }) => {
      const state = peersRef.current.get(from);
      if (!state || !sdp) return;
      await state.pc.setRemoteDescription(sdp).catch(() => {});
    };

    const handleCandidate = async ({
      from,
      candidate,
    }: {
      from: string;
      candidate: RTCIceCandidateInit;
    }) => {
      const state = peersRef.current.get(from);
      if (!state || !candidate) return;
      try {
        await state.pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE candidates
      }
    };

    const handleSpeaking = ({ userId, speaking }: { userId?: string; speaking?: boolean }) => {
      if (!userId) return;
      setSpeakingUsers((prev) => ({ ...prev, [userId]: Boolean(speaking) }));
    };

    socket.on('voice:participants', handleParticipants);
    socket.on('voice:user-joined', handleUserJoined);
    socket.on('voice:user-left', handleUserLeft);
    socket.on('voice:offer', handleOffer);
    socket.on('voice:answer', handleAnswer);
    socket.on('voice:ice-candidate', handleCandidate);
    socket.on('voice:speaking', handleSpeaking);

    return () => {
      socket.off('voice:participants', handleParticipants);
      socket.off('voice:user-joined', handleUserJoined);
      socket.off('voice:user-left', handleUserLeft);
      socket.off('voice:offer', handleOffer);
      socket.off('voice:answer', handleAnswer);
      socket.off('voice:ice-candidate', handleCandidate);
      socket.off('voice:speaking', handleSpeaking);
    };
  }, [socket, joined, projectId]);

  const handleJoin = async () => {
    if (!socket || !socketConnected) {
      pushToast(
        'Voice unavailable',
        'error',
        'Real-time WebRTC signaling requires an active Socket.IO connection.'
      );
      return;
    }

    if (typeof RTCPeerConnection === 'undefined') {
      pushToast(
        'Voice unavailable',
        'error',
        'WebRTC RTCPeerConnection is not supported in this browser.'
      );
      return;
    }

    setJoining(true);
    try {
      const iceConfig = await voiceApi.getIceServers(projectId);
      iceServersRef.current = iceConfig.iceServers as RTCIceServer[];

      let isListenOnly = false;
      if (navigator.mediaDevices?.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
          streamRef.current = stream;
          startSpeakingDetector(stream);
        } catch {
          isListenOnly = true;
          pushToast(
            'Microphone blocked — joined listen-only',
            'info',
            'Allow microphone permission in browser settings to speak.'
          );
        }
      } else {
        isListenOnly = true;
      }

      socket.emit(
        'voice:join',
        { projectId, muted: isListenOnly, listenOnly: isListenOnly },
        async (ack?: {
          ok: boolean;
          code?: string;
          message?: string;
          peers?: Array<{ socketId: string }>;
          participants?: VoiceParticipant[];
        }) => {
          setJoining(false);
          if (!ack?.ok) {
            cleanupAllPeersAndMedia();
            pushToast('Could not join voice', 'error', ack?.message || 'Voice join failed.');
            return;
          }
          setJoined(true);
          setListenOnly(isListenOnly);
          setMuted(isListenOnly);
          if (Array.isArray(ack.participants)) {
            setRemoteParticipants(ack.participants);
          }

          // Newcomer sends offers as polite side to existing peers
          for (const peer of ack.peers ?? []) {
            const state = createPeerConnection(peer.socketId, true);
            if (state && !streamRef.current) {
              // Listen-only needs recvonly transceiver to negotiate audio without mic track
              state.pc.addTransceiver('audio', { direction: 'recvonly' });
            }
          }
        }
      );
    } catch (err) {
      setJoining(false);
      cleanupAllPeersAndMedia();
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not fetch ICE server configuration.';
      pushToast('Voice unavailable', 'error', msg);
    }
  };

  const handleLeave = () => {
    cleanupAllPeersAndMedia();
    setJoined(false);
    setMuted(false);
    setListenOnly(false);
    setPopoverOpen(false);
    if (socket?.connected) {
      socket.emit('voice:leave', { projectId });
    }
  };

  const toggleMute = () => {
    if (listenOnly) {
      pushToast('Microphone unavailable', 'info', 'Enable microphone permission and rejoin to speak.');
      return;
    }
    const nextMuted = !muted;
    setMuted(nextMuted);
    if (streamRef.current) {
      for (const track of streamRef.current.getAudioTracks()) {
        track.enabled = !nextMuted;
      }
    }
    if (socket?.connected) {
      socket.emit('voice:mute', { projectId, muted: nextMuted });
    }
  };

  const allParticipants: VoiceParticipant[] = joined
    ? [
        {
          userId: user?.id ?? 'self',
          name: `${user?.name ?? 'You'} (You)`,
          muted,
          speaking: !muted && Boolean(user?.id && speakingUsers[user.id]),
        },
        ...remoteParticipants
          .filter((p) => p.userId !== user?.id)
          .map((p) => ({ ...p, speaking: Boolean(speakingUsers[p.userId]) })),
      ]
    : remoteParticipants;

  if (!joined) {
    return (
      <Tooltip
        label={
          socketConnected
            ? 'Join project WebRTC voice call'
            : 'Voice unavailable: realtime socket disconnected'
        }
      >
        <GlassButton
          size="sm"
          variant="glass"
          disabled={!socketConnected}
          loading={joining}
          onClick={() => void handleJoin()}
          title={socketConnected ? 'Join voice session' : 'Voice unavailable without realtime socket'}
        >
          <Mic className="w-3.5 h-3.5 text-[var(--text-secondary)]" strokeWidth={1.5} />
          <span className="hidden xl:inline">
            {remoteParticipants.length > 0 ? `Voice (${remoteParticipants.length})` : 'Voice'}
          </span>
        </GlassButton>
      </Tooltip>
    );
  }

  return (
    <div className="relative flex items-center gap-1">
      <GlassButton
        size="sm"
        variant={muted ? 'glass' : 'primary'}
        onClick={toggleMute}
        aria-pressed={muted}
        aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
        title={muted ? 'Unmute microphone' : 'Mute microphone'}
      >
        {muted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
        <span className="hidden lg:inline">
          {listenOnly ? 'Listen' : muted ? 'Muted' : 'Live'}
        </span>
      </GlassButton>

      <button
        type="button"
        onClick={() => setPopoverOpen((prev) => !prev)}
        aria-expanded={popoverOpen}
        aria-label="Voice channel participants"
        className="h-8 px-2 rounded-md bg-[var(--surface-elevated)] border border-[var(--border-hairline)] text-[11px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
      >
        <Volume2 className="w-3 h-3 text-[var(--state-success)]" />
        <span>{allParticipants.length}</span>
      </button>

      <button
        type="button"
        onClick={handleLeave}
        aria-label="Leave voice session"
        title="Leave voice session"
        className="h-8 px-2 rounded-md bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] text-[#fca5a5] hover:bg-[#ef4444]/25 inline-flex items-center cursor-pointer"
      >
        <PhoneOff className="w-3.5 h-3.5" />
      </button>

      {popoverOpen && (
        <GlassPanel
          variant="elevated"
          className="absolute right-0 top-full mt-2 w-60 p-3 z-50 space-y-2 text-[12px]"
        >
          <p className="text-[11px] font-mono uppercase text-[var(--text-muted)]">
            Voice Participants ({allParticipants.length})
          </p>
          <ul className="space-y-1.5">
            {allParticipants.map((p) => (
              <li key={p.userId} className="flex items-center justify-between gap-2">
                <span className="truncate text-[var(--text-primary)]">{p.name}</span>
                {p.muted ? (
                  <MicOff className="w-3.5 h-3.5 text-[#fca5a5] shrink-0" />
                ) : (
                  <Mic
                    className={`w-3.5 h-3.5 shrink-0 ${
                      p.speaking ? 'text-[#4ade80]' : 'text-[var(--state-success)]'
                    }`}
                  />
                )}
              </li>
            ))}
          </ul>
        </GlassPanel>
      )}
    </div>
  );
}
