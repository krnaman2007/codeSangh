import { apiClient } from './client';

export interface DebugBreakpoint {
  line: number;
  condition?: string | null;
  logMessage?: string | null;
  enabled?: boolean;
  verified?: boolean;
}

export interface DebugStackFrame {
  id: number;
  name: string;
  file: string;
  path?: string;
  line: number;
  column: number;
}

export interface DebugScopeInfo {
  name: string;
  variablesReference: number;
  expensive?: boolean;
}

export interface DebugParticipant {
  userId: string;
  name: string;
  role: 'owner' | 'editor' | 'viewer';
}

export interface ApiDebugSession {
  id: string;
  projectId: string;
  fileId: string;
  startedById: string;
  language: string;
  debugAdapter: string;
  adapter?: string;
  status: 'starting' | 'running' | 'paused' | 'ended' | 'failed' | 'active' | 'stopped';
  breakpoints: DebugBreakpoint[];
  currentLine: number | null;
  variables: Record<string, unknown>;
  scopes?: DebugScopeInfo[];
  callStack: DebugStackFrame[];
  watchExpressions?: string[];
  watchResults?: Record<string, string>;
  outputTail?: string;
  staleCode?: boolean;
  startedAt: string;
  startedBy?: {
    id: string;
    name: string;
    email: string;
    avatarColor?: string;
  };
  file?: {
    id: string;
    name: string;
    language: string;
  };
}

export const debugApi = {
  startSession: (
    projectId: string,
    fileId: string,
    breakpoints: Array<number | DebugBreakpoint> = []
  ) =>
    apiClient.post<{ session: ApiDebugSession }>(
      `/projects/${projectId}/files/${fileId}/debug`,
      { breakpoints }
    ),

  getActiveSession: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<{ session: ApiDebugSession | null }>(
      `/projects/${projectId}/debug/sessions/active`,
      { signal }
    ),

  stopSession: (projectId: string, sessionId: string) =>
    apiClient.delete<void>(`/projects/${projectId}/debug/sessions/${sessionId}`),

  getBreakpoints: (projectId: string, fileId: string, signal?: AbortSignal) =>
    apiClient.get<{ breakpoints: DebugBreakpoint[] }>(
      `/projects/${projectId}/files/${fileId}/breakpoints`,
      { signal }
    ),

  replaceBreakpoints: (
    projectId: string,
    fileId: string,
    breakpoints: Array<number | DebugBreakpoint>
  ) =>
    apiClient.put<{ breakpoints: DebugBreakpoint[] }>(
      `/projects/${projectId}/files/${fileId}/breakpoints`,
      { breakpoints }
    ),
};
