import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, PhoneOff, Volume2 } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import { ApiClientError } from '../../api/errors';
import { voiceApi } from '../../api/voice.api';
import { PeerManager, type VoiceConnectionStatus } from '../../realtime/peerManager';
import { useAuth } from '../../state/authStore';
import { useUiStore } from '../../state/uiStore';
import { GlassButton, GlassPanel, StatusChip, Tooltip } from '../ui';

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
  highlighted?: boolean;
  focusTrigger?: number;
  onDismissHighlight?: () => void;
}

export function VoiceControl({
  projectId,
  socket,
  socketConnected,
  highlighted = false,
  focusTrigger = 0,
  onDismissHighlight,
}: VoiceControlProps) {
  const { user } = useAuth();
  const { pushToast } = useUiStore();

  const [joined, setJoined] = useState(false);
  const [joining, setJoining] = useState(false);
  const [listenOnly, setListenOnly] = useState(false);
  const [muted, setMuted] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<VoiceConnectionStatus>('disconnected');
  const [speakingUsers, setSpeakingUsers] = useState<Record<string, boolean>>({});
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [remoteParticipants, setRemoteParticipants] = useState<VoiceParticipant[]>([]);

  const peerManagerRef = useRef<PeerManager | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const joinButtonRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const joinedRef = useRef(false);
  joinedRef.current = joined;
  const mutedRef = useRef(false);
  mutedRef.current = muted;
  const listenOnlyRef = useRef(false);
  listenOnlyRef.current = listenOnly;
  const socketRef = useRef<Socket | null>(socket);
  socketRef.current = socket;

  const stopSpeakingDetector = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
  }, []);

  const tearDownVoice = useCallback(
    (emitLeave = false) => {
      const wasJoined = joinedRef.current;
      joinedRef.current = false;
      stopSpeakingDetector();
      if (peerManagerRef.current) {
        peerManagerRef.current.destroy();
        peerManagerRef.current = null;
        streamRef.current = null;
      } else if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          track.stop();
        }
        streamRef.current = null;
      }
      if (emitLeave && wasJoined && socketRef.current?.connected) {
        socketRef.current.emit('voice:leave', { projectId });
      }
      setJoined(false);
      setJoining(false);
      setMuted(false);
      setListenOnly(false);
      setPopoverOpen(false);
      setConnectionStatus('disconnected');
    },
    [projectId, stopSpeakingDetector]
  );

  const startSpeakingDetector = useCallback(
    (stream: MediaStream) => {
      stopSpeakingDetector();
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
          const isSpeakingNow = !mutedRef.current && avg > 16;
          const now = Date.now();
          if (
            socketRef.current?.connected &&
            joinedRef.current &&
            (isSpeakingNow !== prevSpeaking || now - lastSent > 400)
          ) {
            prevSpeaking = isSpeakingNow;
            lastSent = now;
            socketRef.current.emit('voice:speaking', {
              projectId,
              speaking: isSpeakingNow,
            });
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      } catch {
        // Browser AudioContext unavailable
      }
    },
    [projectId, stopSpeakingDetector]
  );

  // Focus the Voice control cleanly when opened via workspace deep link without auto-joining
  useEffect(() => {
    if (!highlighted) return;
    if (!joined && socketConnected && joinButtonRef.current) {
      joinButtonRef.current.focus();
    } else if (containerRef.current) {
      containerRef.current.focus();
    }
  }, [highlighted, focusTrigger, joined, socketConnected]);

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

  // Tear down microphone, peers, and voice membership ONLY on unmount, project switch, or socket instance swap
  useEffect(() => {
    return () => {
      tearDownVoice(true);
    };
  }, [projectId, socket, tearDownVoice]);

  // Register voice signaling & revocation listeners
  useEffect(() => {
    if (!socket) return;

    const handleParticipants = (payload: {
      projectId?: string;
      participants?: VoiceParticipant[];
    }) => {
      if (payload?.projectId && payload.projectId !== projectId) return;
      if (Array.isArray(payload?.participants)) {
        setRemoteParticipants(payload.participants);
      }
    };

    const handleUserJoined = (peer: { socketId: string }) => {
      if (!joinedRef.current || !peer?.socketId) return;
      peerManagerRef.current?.createPeer(peer.socketId, false);
    };

    const handleUserLeft = ({ socketId }: { socketId?: string }) => {
      if (socketId) {
        peerManagerRef.current?.removePeer(socketId);
      }
    };

    const handleOffer = async ({ from, sdp }: { from: string; sdp: RTCSessionDescriptionInit }) => {
      if (!joinedRef.current || !from || !sdp) return;
      await peerManagerRef.current?.handleOffer(from, sdp);
    };

    const handleAnswer = async ({ from, sdp }: { from: string; sdp: RTCSessionDescriptionInit }) => {
      if (!joinedRef.current || !from || !sdp) return;
      await peerManagerRef.current?.handleAnswer(from, sdp);
    };

    const handleCandidate = async ({
      from,
      candidate,
    }: {
      from: string;
      candidate: RTCIceCandidateInit;
    }) => {
      if (!joinedRef.current || !from || !candidate) return;
      await peerManagerRef.current?.handleCandidate(from, candidate);
    };

    const handleSpeaking = ({ userId, speaking }: { userId?: string; speaking?: boolean }) => {
      if (!userId) return;
      setSpeakingUsers((prev) => ({ ...prev, [userId]: Boolean(speaking) }));
    };

    const handleAccessRevoked = (payload: { projectId?: string }) => {
      if (payload?.projectId && payload.projectId !== projectId) return;
      if (joinedRef.current) {
        tearDownVoice(false);
        pushToast('Disconnected from voice', 'info', 'Project access was revoked.');
      }
    };

    const handleDisconnect = (reason: string) => {
      if (!joinedRef.current) return;
      if (reason === 'io server disconnect' || reason === 'io client disconnect') {
        tearDownVoice(false);
      } else {
        peerManagerRef.current?.closeAllPeers();
        setConnectionStatus('reconnecting');
      }
    };

    const handleReconnect = () => {
      if (!joinedRef.current) return;
      peerManagerRef.current?.updateSocket(socket);
      setConnectionStatus('reconnecting');
      socket.emit(
        'voice:join',
        { projectId, muted: mutedRef.current, listenOnly: listenOnlyRef.current },
        (ack?: {
          ok: boolean;
          message?: string;
          peers?: Array<{ socketId: string }>;
          participants?: VoiceParticipant[];
        }) => {
          if (!ack?.ok) {
            tearDownVoice(false);
            pushToast('Could not rejoin voice', 'error', ack?.message || 'Session expired.');
            return;
          }
          if (Array.isArray(ack.participants)) {
            setRemoteParticipants(ack.participants);
          }
          const pm = peerManagerRef.current;
          if (!pm) return;
          for (const peer of ack.peers ?? []) {
            pm.createPeer(peer.socketId, true);
          }
          pm.evaluateStatus();
        }
      );
    };

    socket.on('voice:participants', handleParticipants);
    socket.on('voice:user-joined', handleUserJoined);
    socket.on('voice:user-left', handleUserLeft);
    socket.on('voice:offer', handleOffer);
    socket.on('voice:answer', handleAnswer);
    socket.on('voice:ice-candidate', handleCandidate);
    socket.on('voice:speaking', handleSpeaking);
    socket.on('project:access-revoked', handleAccessRevoked);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect', handleReconnect);

    return () => {
      socket.off('voice:participants', handleParticipants);
      socket.off('voice:user-joined', handleUserJoined);
      socket.off('voice:user-left', handleUserLeft);
      socket.off('voice:offer', handleOffer);
      socket.off('voice:answer', handleAnswer);
      socket.off('voice:ice-candidate', handleCandidate);
      socket.off('voice:speaking', handleSpeaking);
      socket.off('project:access-revoked', handleAccessRevoked);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect', handleReconnect);
    };
  }, [socket, projectId, pushToast, tearDownVoice]);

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
    setConnectionStatus('connecting');
    try {
      const iceConfig = await voiceApi.getIceServers(projectId);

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
        (ack?: {
          ok: boolean;
          code?: string;
          message?: string;
          peers?: Array<{ socketId: string }>;
          participants?: VoiceParticipant[];
        }) => {
          setJoining(false);
          if (!ack?.ok) {
            tearDownVoice(false);
            pushToast('Could not join voice', 'error', ack?.message || 'Voice join failed.');
            return;
          }

          const pm = new PeerManager({
            projectId,
            socket,
            iceServers: iceConfig.iceServers as RTCIceServer[],
            localStream: streamRef.current,
            maxParticipants: iceConfig.maxParticipants ?? 8,
            onStatusChange: setConnectionStatus,
            onWarning: (msg) => pushToast('Voice notice', 'info', msg),
          });
          peerManagerRef.current = pm;
          joinedRef.current = true;
          setJoined(true);
          setListenOnly(isListenOnly);
          setMuted(isListenOnly);
          if (Array.isArray(ack.participants)) {
            setRemoteParticipants(ack.participants);
          }

          // Newcomer negotiates politely with all existing peers
          for (const peer of ack.peers ?? []) {
            pm.createPeer(peer.socketId, true);
          }
          pm.evaluateStatus();
        }
      );
    } catch (err) {
      tearDownVoice(false);
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not fetch ICE server configuration.';
      pushToast('Voice unavailable', 'error', msg);
    }
  };

  const handleLeave = () => {
    tearDownVoice(true);
  };

  const toggleMute = () => {
    if (listenOnly) {
      pushToast('Microphone unavailable', 'info', 'Enable microphone permission and rejoin to speak.');
      return;
    }
    const nextMuted = !muted;
    setMuted(nextMuted);
    peerManagerRef.current?.setMuted(nextMuted);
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

  const isPeerConnected = connectionStatus === 'connected';
  const statusLabel =
    connectionStatus === 'connected'
      ? listenOnly
        ? 'Listen'
        : muted
        ? 'Muted'
        : 'Live'
      : connectionStatus === 'waiting'
      ? 'Waiting'
      : connectionStatus === 'reconnecting'
      ? 'Reconnecting'
      : connectionStatus === 'failed'
      ? 'Failed'
      : 'Connecting';

  if (!joined) {
    return (
      <div
        ref={containerRef}
        tabIndex={highlighted && !socketConnected ? -1 : undefined}
        data-voice-highlighted={highlighted ? 'true' : undefined}
        className={`relative inline-flex items-center rounded-lg ${
          highlighted ? 'ring-2 ring-[var(--accent-primary)] ring-offset-1 ring-offset-[var(--surface-canvas)]' : ''
        }`}
      >
        <Tooltip
          label={
            socketConnected
              ? 'Join project WebRTC voice call'
              : 'Voice unavailable: realtime socket disconnected'
          }
        >
          <GlassButton
            ref={joinButtonRef}
            size="sm"
            variant="glass"
            disabled={!socketConnected}
            loading={joining}
            onClick={() => {
              onDismissHighlight?.();
              void handleJoin();
            }}
            aria-label={
              remoteParticipants.length > 0
                ? `Voice (${remoteParticipants.length} in channel)`
                : 'Voice'
            }
            title={socketConnected ? 'Join voice session' : 'Voice unavailable without realtime socket'}
          >
            <Mic className="w-3.5 h-3.5 text-[var(--text-secondary)]" strokeWidth={1.5} />
            <span className="hidden xl:inline">
              {remoteParticipants.length > 0 ? `Voice (${remoteParticipants.length})` : 'Voice'}
            </span>
          </GlassButton>
        </Tooltip>

        {highlighted && (
          <GlassPanel
            variant="elevated"
            role="status"
            className="absolute right-0 top-full mt-2 w-64 p-3 z-50 space-y-2 text-[12px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--text-primary)]">Voice Channel Ready</span>
              {onDismissHighlight && (
                <button
                  type="button"
                  onClick={onDismissHighlight}
                  aria-label="Dismiss voice highlight"
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  Dismiss
                </button>
              )}
            </div>
            <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
              {socketConnected
                ? 'Click Voice above when you are ready to connect and enable audio.'
                : 'Realtime socket is disconnected. Reconnect to join the project voice channel.'}
            </p>
          </GlassPanel>
        )}
      </div>
    );
  }

  return (
    <div className="relative flex items-center gap-1">
      <GlassButton
        size="sm"
        variant={isPeerConnected && !muted ? 'primary' : 'glass'}
        onClick={toggleMute}
        aria-pressed={muted}
        aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
        title={`Voice status: ${statusLabel}`}
      >
        {muted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
        <span className="hidden lg:inline">{statusLabel}</span>
      </GlassButton>

      <button
        type="button"
        onClick={() => setPopoverOpen((prev) => !prev)}
        aria-expanded={popoverOpen}
        aria-label="Voice channel participants"
        className="h-8 px-2 rounded-md bg-[var(--surface-elevated)] border border-[var(--border-hairline)] text-[11px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
      >
        <Volume2
          className={`w-3 h-3 ${
            isPeerConnected
              ? 'text-[var(--state-success)]'
              : connectionStatus === 'failed'
              ? 'text-[var(--state-danger-text)]'
              : 'text-[var(--state-warning)]'
          }`}
        />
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
          className="absolute right-0 top-full mt-2 w-64 p-3 z-50 space-y-2 text-[12px]"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-mono uppercase text-[var(--text-muted)]">
              Voice ({allParticipants.length})
            </p>
            <StatusChip
              tone={
                isPeerConnected
                  ? 'success'
                  : connectionStatus === 'failed'
                  ? 'danger'
                  : 'warning'
              }
            >
              {statusLabel}
            </StatusChip>
          </div>
          <ul className="space-y-1.5">
            {allParticipants.map((p) => (
              <li key={p.userId} className="flex items-center justify-between gap-2">
                <span className="truncate text-[var(--text-primary)]">{p.name}</span>
                {p.muted ? (
                  <MicOff className="w-3.5 h-3.5 text-[#fca5a5] shrink-0" />
                ) : (
                  <Mic
                    className={`w-3.5 h-3.5 shrink-0 ${
                      p.speaking ? 'text-[#4ade80]' : 'text-[var(--text-secondary)]'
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
