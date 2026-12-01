import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Mic, MicOff, PhoneOff, Volume2 } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import { ApiClientError } from '../../api/errors';
import { voiceApi } from '../../api/voice.api';
import {
  PeerManager,
  hasTurnServer,
  type RemotePlaybackState,
  type VoiceConnectionStatus,
} from '../../realtime/peerManager';
import { useAuth } from '../../state/authStore';
import { useUiStore } from '../../state/uiStore';
import { GlassButton, GlassPanel, StatusChip, Tooltip } from '../ui';

type MicPermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

function hasLiveMicTrack(stream: MediaStream | null): boolean {
  if (!stream) return false;
  const tracks = stream.getAudioTracks();
  return tracks.length > 0 && tracks.some((track) => track.readyState !== 'ended');
}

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
  const [remotePlaybackState, setRemotePlaybackState] = useState<RemotePlaybackState>('idle');
  const [micTrackLive, setMicTrackLive] = useState(false);
  const [micPermission, setMicPermission] = useState<MicPermissionState>('unknown');
  const [turnConfigured, setTurnConfigured] = useState<boolean | null>(null);
  const [relayDiagnostic, setRelayDiagnostic] = useState<string | null>(null);
  const [speakingUsers, setSpeakingUsers] = useState<Record<string, boolean>>({});
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [remoteParticipants, setRemoteParticipants] = useState<VoiceParticipant[]>([]);

  const peerManagerRef = useRef<PeerManager | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackCleanupRef = useRef<(() => void) | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const joinButtonRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const joinAttemptSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const joinedRef = useRef(false);
  joinedRef.current = joined;
  const mutedRef = useRef(false);
  mutedRef.current = muted;
  const listenOnlyRef = useRef(false);
  listenOnlyRef.current = listenOnly;
  const socketRef = useRef<Socket | null>(socket);
  socketRef.current = socket;

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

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
      joinAttemptSeqRef.current += 1;
      joinedRef.current = false;
      trackCleanupRef.current?.();
      trackCleanupRef.current = null;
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
      setMicTrackLive(false);
      setRemotePlaybackState('idle');
      setTurnConfigured(null);
      setRelayDiagnostic(null);
      setPopoverOpen(false);
      setConnectionStatus('disconnected');
    },
    [projectId, stopSpeakingDetector]
  );

  const attachMicHealthListeners = useCallback(
    (stream: MediaStream) => {
      trackCleanupRef.current?.();
      const tracks = stream.getAudioTracks();
      const liveNow = tracks.length > 0 && tracks.some((t) => t.readyState !== 'ended');
      setMicTrackLive(liveNow);

      const handleEnded = () => {
        const stillLive = hasLiveMicTrack(streamRef.current);
        setMicTrackLive(stillLive);
        if (!stillLive && joinedRef.current) {
          stopSpeakingDetector();
          setMuted(true);
          peerManagerRef.current?.setMuted(true);
          if (socketRef.current?.connected) {
            socketRef.current.emit('voice:mute', { projectId, muted: true });
          }
          setRelayDiagnostic(
            'Microphone track ended unexpectedly. Rejoin voice or reconnect your microphone to speak.'
          );
          pushToast(
            'Microphone disconnected',
            'info',
            'Your microphone track ended. Peers will hear silence until you rejoin.'
          );
        }
      };

      const cleanups: Array<() => void> = [];
      for (const track of tracks) {
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', handleEnded);
          cleanups.push(() => track.removeEventListener('ended', handleEnded));
        }
      }
      trackCleanupRef.current = () => {
        for (const fn of cleanups) fn();
      };
    },
    [projectId, pushToast, stopSpeakingDetector]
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
      const liveMic = hasLiveMicTrack(streamRef.current);
      setMicTrackLive(liveMic);
      const effectiveListenOnly = listenOnlyRef.current || !liveMic;
      const effectiveMuted = mutedRef.current || effectiveListenOnly;
      socket.emit(
        'voice:join',
        { projectId, muted: effectiveMuted, listenOnly: effectiveListenOnly },
        (ack?: {
          ok: boolean;
          message?: string;
          peers?: Array<{ socketId: string }>;
          participants?: VoiceParticipant[];
        }) => {
          if (!joinedRef.current || socket !== socketRef.current || !socket.connected) return;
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

    const attemptSeq = ++joinAttemptSeqRef.current;
    const isStaleAttempt = () =>
      unmountedRef.current ||
      joinAttemptSeqRef.current !== attemptSeq ||
      socket !== socketRef.current ||
      !socket.connected;

    setJoining(true);
    setConnectionStatus('connecting');
    setRelayDiagnostic(null);

    try {
      if (navigator.permissions?.query) {
        try {
          const permStatus = await navigator.permissions.query({
            name: 'microphone' as PermissionName,
          });
          if (!isStaleAttempt() && permStatus?.state) {
            setMicPermission(permStatus.state as MicPermissionState);
          }
        } catch {
          // Permissions API for microphone is not supported in all browsers
        }
      }

      const iceConfig = await voiceApi.getIceServers(projectId);
      if (isStaleAttempt()) return;

      const iceServers = iceConfig.iceServers as RTCIceServer[];
      const hasTurn = iceConfig.turnConfigured ?? hasTurnServer(iceServers);
      setTurnConfigured(hasTurn);

      let isListenOnly = false;
      let acquiredStream: MediaStream | null = null;
      if (navigator.mediaDevices?.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
          if (isStaleAttempt()) {
            for (const track of stream.getTracks()) track.stop();
            return;
          }
          if (!hasLiveMicTrack(stream)) {
            for (const track of stream.getTracks()) track.stop();
            isListenOnly = true;
            setMicTrackLive(false);
            pushToast(
              'Microphone track ended — joined listen-only',
              'info',
              'No live audio input track was returned by your device.'
            );
          } else {
            acquiredStream = stream;
            streamRef.current = stream;
            setMicPermission('granted');
            attachMicHealthListeners(stream);
            startSpeakingDetector(stream);
          }
        } catch (mediaErr) {
          if (isStaleAttempt()) return;
          isListenOnly = true;
          setMicTrackLive(false);
          const errName = (mediaErr as { name?: string } | null)?.name || '';
          const denied = errName === 'NotAllowedError' || errName === 'PermissionDeniedError';
          if (denied) setMicPermission('denied');
          pushToast(
            denied ? 'Microphone blocked — joined listen-only' : 'Microphone unavailable — joined listen-only',
            'info',
            denied
              ? 'Allow microphone permission in browser settings to speak.'
              : 'No usable microphone was found; you can still listen.'
          );
        }
      } else {
        isListenOnly = true;
        setMicTrackLive(false);
      }

      if (isStaleAttempt()) {
        if (acquiredStream) {
          for (const track of acquiredStream.getTracks()) track.stop();
        }
        return;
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
          if (isStaleAttempt()) {
            if (ack?.ok && socket.connected) {
              socket.emit('voice:leave', { projectId });
            }
            if (acquiredStream) {
              for (const track of acquiredStream.getTracks()) track.stop();
            }
            streamRef.current = null;
            return;
          }

          setJoining(false);
          if (!ack?.ok) {
            tearDownVoice(false);
            pushToast('Could not join voice', 'error', ack?.message || 'Voice join failed.');
            return;
          }

          const pm = new PeerManager({
            projectId,
            socket,
            iceServers,
            localStream: streamRef.current,
            maxParticipants: iceConfig.maxParticipants ?? 8,
            onStatusChange: (nextStatus) => {
              setConnectionStatus(nextStatus);
              if (nextStatus === 'failed' && !hasTurn) {
                setRelayDiagnostic(
                  'Direct P2P connection failed and no TURN relay server is configured. Configure TURN_URL and TURN_SECRET for cross-network voice.'
                );
              }
            },
            onPlaybackStateChange: setRemotePlaybackState,
            onWarning: (msg) => {
              setRelayDiagnostic(msg);
              pushToast('Voice notice', 'info', msg);
            },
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
      if (isStaleAttempt()) return;
      tearDownVoice(false);
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not fetch ICE server configuration.';
      pushToast('Voice unavailable', 'error', msg);
    }
  };

  const handleLeave = () => {
    tearDownVoice(true);
  };

  const handleEnableAudio = async () => {
    if (audioCtxRef.current?.state === 'suspended') {
      await audioCtxRef.current.resume().catch(() => {});
    }
    const ok = await peerManagerRef.current?.resumeRemoteAudio();
    if (ok) {
      setRelayDiagnostic(null);
    } else {
      pushToast(
        'Audio still blocked',
        'error',
        'Allow audio playback in your browser and click Enable audio again.'
      );
    }
  };

  const toggleMute = () => {
    if (listenOnly) {
      pushToast('Microphone unavailable', 'info', 'Enable microphone permission and rejoin to speak.');
      return;
    }
    if (!micTrackLive || !hasLiveMicTrack(streamRef.current)) {
      setMicTrackLive(false);
      pushToast('Microphone ended', 'info', 'Your microphone track is no longer live. Rejoin voice to reacquire audio.');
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
          muted: muted || listenOnly || !micTrackLive,
          speaking: !muted && !listenOnly && micTrackLive && Boolean(user?.id && speakingUsers[user.id]),
        },
        ...remoteParticipants
          .filter((p) => p.userId !== user?.id)
          .map((p) => ({ ...p, speaking: Boolean(speakingUsers[p.userId]) })),
      ]
    : remoteParticipants;

  const isPeerConnected = connectionStatus === 'connected';
  const playbackBlocked = remotePlaybackState === 'blocked';
  const isVerifiedLive = isPeerConnected && !listenOnly && micTrackLive && !muted && !playbackBlocked;
  const statusLabel =
    connectionStatus === 'connected'
      ? playbackBlocked
        ? 'Audio blocked'
        : listenOnly
        ? 'Listen'
        : !micTrackLive
        ? 'Mic ended'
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

  const hasVoiceWarning =
    playbackBlocked ||
    connectionStatus === 'failed' ||
    turnConfigured === false ||
    (!listenOnly && !micTrackLive);

  return (
    <div className="relative flex items-center gap-1">
      <GlassButton
        size="sm"
        variant={isVerifiedLive ? 'primary' : 'glass'}
        onClick={toggleMute}
        aria-pressed={muted || !micTrackLive}
        aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
        title={`Voice status: ${statusLabel}`}
      >
        {muted || listenOnly || !micTrackLive ? (
          <MicOff className="w-3.5 h-3.5" />
        ) : (
          <Mic className="w-3.5 h-3.5" />
        )}
        <span className="hidden lg:inline">{statusLabel}</span>
      </GlassButton>

      {playbackBlocked && (
        <GlassButton
          size="sm"
          variant="primary"
          onClick={() => void handleEnableAudio()}
          aria-label="Enable audio"
          title="Browser autoplay policy paused remote audio — click to play"
        >
          <Volume2 className="w-3.5 h-3.5" />
          <span>Enable audio</span>
        </GlassButton>
      )}

      <button
        type="button"
        onClick={() => setPopoverOpen((prev) => !prev)}
        aria-expanded={popoverOpen}
        aria-label="Voice channel participants"
        className="h-8 px-2 rounded-md bg-[var(--surface-elevated)] border border-[var(--border-hairline)] text-[11px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
      >
        <Volume2
          className={`w-3 h-3 ${
            isVerifiedLive
              ? 'text-[var(--state-success)]'
              : connectionStatus === 'failed' || playbackBlocked
              ? 'text-[var(--state-danger-text)]'
              : 'text-[var(--state-warning)]'
          }`}
        />
        <span>{allParticipants.length}</span>
        {hasVoiceWarning && (
          <AlertTriangle
            className="w-3 h-3 text-[var(--state-warning)]"
            aria-label="Voice diagnostic warning"
          />
        )}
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
          className="absolute right-0 top-full mt-2 w-72 p-3 z-50 space-y-2.5 text-[12px]"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-mono uppercase text-[var(--text-muted)]">
              Voice ({allParticipants.length})
            </p>
            <StatusChip
              tone={
                isVerifiedLive
                  ? 'success'
                  : connectionStatus === 'failed' || playbackBlocked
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

          <div className="pt-2 border-t border-[var(--border-hairline)] space-y-1 text-[11px]">
            <div className="flex items-center justify-between text-[var(--text-secondary)]">
              <span>Microphone</span>
              <span className="font-mono text-[10px]">
                {listenOnly
                  ? micPermission === 'denied'
                    ? 'Blocked (Listen-only)'
                    : 'Listen-only'
                  : !micTrackLive
                  ? 'Track ended'
                  : muted
                  ? 'Live (Muted)'
                  : 'Live'}
              </span>
            </div>
            <div className="flex items-center justify-between text-[var(--text-secondary)]">
              <span>Remote audio</span>
              <span className="font-mono text-[10px]">
                {playbackBlocked
                  ? 'Blocked (Autoplay)'
                  : remotePlaybackState === 'playing'
                  ? 'Playing'
                  : 'Waiting for audio'}
              </span>
            </div>
            <div className="flex items-center justify-between text-[var(--text-secondary)]">
              <span>NAT relay</span>
              <span className="font-mono text-[10px]">
                {turnConfigured === true
                  ? 'TURN ready'
                  : turnConfigured === false
                  ? 'STUN-only (No TURN)'
                  : 'Checking…'}
              </span>
            </div>
            {playbackBlocked && (
              <GlassButton
                size="sm"
                variant="primary"
                onClick={() => void handleEnableAudio()}
                className="w-full mt-1"
              >
                Resume remote audio
              </GlassButton>
            )}
            {turnConfigured === false && (
              <p
                role="status"
                className="mt-1 rounded bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] px-2 py-1.5 text-[10px] leading-relaxed text-[#fde047]"
              >
                STUN-only mode: no TURN relay configured. Cross-network calls require TURN_URL and TURN_SECRET.
              </p>
            )}
            {relayDiagnostic && (
              <p
                role="status"
                className="mt-1 rounded bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] px-2 py-1.5 text-[10px] leading-relaxed text-[#fde047]"
              >
                {relayDiagnostic}
              </p>
            )}
          </div>
        </GlassPanel>
      )}
    </div>
  );
}
