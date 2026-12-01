import { apiClient } from './client';

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServersResponse {
  iceServers: IceServerEntry[];
  ttl: number;
  maxParticipants: number;
  turnConfigured?: boolean;
  relayAvailable?: boolean;
  natTraversalMode?: 'stun-only' | 'stun+turn';
  warning?: string | null;
}

export interface ApiVoiceSessionResponse {
  active: boolean;
  participants: Array<{
    userId: string;
    name: string;
    avatarColor?: string;
    muted: boolean;
  }>;
}

export const voiceApi = {
  getIceServers: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<IceServersResponse>(`/projects/${projectId}/voice/ice-servers`, { signal }),

  getVoiceSession: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<ApiVoiceSessionResponse>(`/projects/${projectId}/voice`, { signal }),
};
