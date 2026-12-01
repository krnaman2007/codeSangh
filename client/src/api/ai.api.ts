import {
  apiClient,
  buildUrl,
  getAccessToken,
  refreshSessionToken,
} from './client';
import { ApiClientError, normalizeApiErrorPayload, toApiClientError } from './errors';

export type AiChatMode = 'ask' | 'explain' | 'fix' | 'generate';

export interface AiChatContext {
  fileId?: string;
  selection?: { startLine: number; endLine: number };
  includeLastError?: boolean;
}

export interface AiConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export interface AiConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  mode?: AiChatMode;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  createdAt: string;
}

export interface AiConversationDetail {
  id: string;
  title: string;
  messages: AiConversationMessage[];
}

export interface AiCompleteResponse {
  suggestion: {
    id: string;
    text: string;
  } | null;
  provider?: string;
  model?: string;
}

export interface AiStreamCallbacks {
  signal?: AbortSignal;
  onMeta?: (meta: {
    conversationId: string;
    messageId: string;
    provider?: string;
    model?: string;
  }) => void;
  onDelta?: (text: string) => void;
  onDone?: (done: {
    messageId: string;
    provider?: string;
    model?: string;
    usage?: { inputTokens: number; outputTokens: number };
  }) => void;
  onError?: (err: { code: string; message: string; partialSaved?: boolean }) => void;
}

async function openChatStream(
  projectId: string,
  body: {
    conversationId: string | null;
    message: string;
    mode: AiChatMode;
    context?: AiChatContext;
  },
  signal?: AbortSignal,
  skipRefreshRetry = false
): Promise<Response> {
  const token = getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(buildUrl(`/projects/${projectId}/ai/chat`), {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    throw toApiClientError(err);
  }

  if (response.status === 401 && !skipRefreshRetry) {
    const refreshed = await refreshSessionToken();
    if (refreshed?.accessToken) {
      return openChatStream(projectId, body, signal, true);
    }
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      parsed = null;
    }
    throw normalizeApiErrorPayload(response.status, parsed, response.statusText);
  }

  return response;
}

export const aiApi = {
  streamChat: async (
    projectId: string,
    body: {
      conversationId: string | null;
      message: string;
      mode: AiChatMode;
      context?: AiChatContext;
    },
    callbacks: AiStreamCallbacks
  ): Promise<void> => {
    const response = await openChatStream(projectId, body, callbacks.signal);
    if (!response.body) {
      throw new ApiClientError({
        status: 503,
        code: 'AI_UNAVAILABLE',
        message: 'AI streaming response body is unavailable.',
      });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let terminalEventSeen = false;

    const processEventBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      let eventType = 'message';
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');
      let parsed: any;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }

      if (eventType === 'meta') {
        callbacks.onMeta?.(parsed);
      } else if (eventType === 'delta' && typeof parsed?.text === 'string') {
        callbacks.onDelta?.(parsed.text);
      } else if (eventType === 'done') {
        terminalEventSeen = true;
        callbacks.onDone?.(parsed);
      } else if (eventType === 'error') {
        terminalEventSeen = true;
        callbacks.onError?.({
          code: parsed?.code || 'AI_UNAVAILABLE',
          message: parsed?.message || 'AI generation failed.',
          partialSaved: Boolean(parsed?.partialSaved),
        });
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          if (block.trim()) {
            processEventBlock(block);
          }
        }
      }
      if (buffer.trim()) {
        processEventBlock(buffer);
      }
      if (!terminalEventSeen && !callbacks.signal?.aborted) {
        callbacks.onError?.({
          code: 'AI_UNAVAILABLE',
          message: 'Response stream ended unexpectedly. Please try again.',
          partialSaved: false,
        });
      }
    } finally {
      reader.releaseLock();
    }
  },

  getConversations: (projectId: string, page = 1, limit = 20, signal?: AbortSignal) =>
    apiClient.get<{
      items: AiConversationSummary[];
      page: number;
      limit: number;
      total: number;
    }>(`/projects/${projectId}/ai/conversations`, {
      query: { page, limit },
      signal,
    }),

  getConversation: (projectId: string, conversationId: string, signal?: AbortSignal) =>
    apiClient.get<{ conversation: AiConversationDetail }>(
      `/projects/${projectId}/ai/conversations/${conversationId}`,
      { signal }
    ),

  deleteConversation: (projectId: string, conversationId: string) =>
    apiClient.delete<void>(`/projects/${projectId}/ai/conversations/${conversationId}`),

  completeCode: (
    projectId: string,
    body: {
      fileId: string;
      language: string;
      prefix: string;
      suffix: string;
      cursor?: { line: number; column: number };
    },
    signal?: AbortSignal
  ) =>
    apiClient.post<AiCompleteResponse>(`/projects/${projectId}/ai/complete`, body, { signal }),

  getProjectSettings: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<{ settings: { aiEnabled: boolean } }>(`/projects/${projectId}/settings`, {
      signal,
    }),

  updateProjectSettings: (projectId: string, aiEnabled: boolean) =>
    apiClient.patch<{ settings: { aiEnabled: boolean } }>(`/projects/${projectId}/settings`, {
      aiEnabled,
    }),
};
