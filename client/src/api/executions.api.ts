import { apiClient } from './client';
import type { ApiExecutionFallback, ApiExecutionRecord } from './types';

export interface ListExecutionsParams {
  limit?: number;
  offset?: number;
  fileId?: string;
  status?: 'all' | 'success' | 'error' | 'errors' | 'timeout' | 'compilation_error';
  range?: 'all' | 'today' | '24h' | '7d' | '30d';
  from?: string;
  to?: string;
}

export const executionsApi = {
  runFile: (
    projectId: string,
    fileId: string,
    input: { stdin?: string; content?: string }
  ) =>
    apiClient.post<{ execution: ApiExecutionRecord; fallback?: ApiExecutionFallback }>(
      `/projects/${projectId}/files/${fileId}/run`,
      input
    ),

  list: (
    projectId: string,
    params: ListExecutionsParams = {},
    signal?: AbortSignal
  ) =>
    apiClient.get<{ total: number; executions: ApiExecutionRecord[] }>(
      `/projects/${projectId}/executions`,
      {
        query: {
          limit: params.limit ?? 20,
          offset: params.offset ?? 0,
          ...(params.fileId ? { fileId: params.fileId } : {}),
          ...(params.status && params.status !== 'all' ? { status: params.status } : {}),
          ...(params.range && params.range !== 'all' ? { range: params.range } : {}),
          ...(params.from ? { from: params.from } : {}),
          ...(params.to ? { to: params.to } : {}),
        },
        signal,
      }
    ),

  getById: (projectId: string, executionId: string, signal?: AbortSignal) =>
    apiClient.get<{ execution: ApiExecutionRecord }>(
      `/projects/${projectId}/executions/${executionId}`,
      { signal }
    ),

  clearAll: (projectId: string) =>
    apiClient.delete<void>(`/projects/${projectId}/executions`),
};
