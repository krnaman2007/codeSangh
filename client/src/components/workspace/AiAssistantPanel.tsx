import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  History,
  Plus,
  Send,
  Sparkles,
  Square,
  Trash2,
  Wand2,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { aiApi, type AiChatMode, type AiConversationSummary } from '../../api/ai.api';
import { apiClient } from '../../api/client';
import { ApiClientError } from '../../api/errors';
import type { ApiExecutionRecord } from '../../api/types';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { queryKeys } from '../../lib/queryClient';
import { useAuth } from '../../state/authStore';
import { useUiStore } from '../../state/uiStore';
import { extractFirstCodeBlock, renderSanitizedAiMarkdown } from '../../utils/aiMarkdown';
import { Dialog, GlassButton, StatusChip, Tooltip } from '../ui';

interface AiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  incomplete?: boolean;
}

interface AiAssistantPanelProps {
  projectId: string;
  aiEnabled: boolean;
  activeFile: { id: string; name: string; language: string; content: string } | null;
  latestExecution: ApiExecutionRecord | null;
  permissions: WorkspaceCapabilities;
  inlineSuggestionsEnabled: boolean;
  onToggleInlineSuggestions: (enabled: boolean) => void;
  onApplyCodeToActiveFile: (fileId: string, nextContent: string) => void;
}

const CHAT_MODES: Array<{ id: AiChatMode; label: string }> = [
  { id: 'ask', label: 'Ask' },
  { id: 'explain', label: 'Explain' },
  { id: 'fix', label: 'Fix' },
  { id: 'generate', label: 'Generate' },
];

export function AiAssistantPanel({
  projectId,
  aiEnabled,
  activeFile,
  latestExecution,
  permissions,
  inlineSuggestionsEnabled,
  onToggleInlineSuggestions,
  onApplyCodeToActiveFile,
}: AiAssistantPanelProps) {
  const { user, refreshUser, updateCurrentUser } = useAuth();
  const { pushToast } = useUiStore();
  const qc = useQueryClient();

  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<AiChatMode>('ask');
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [includeFileContext, setIncludeFileContext] = useState(true);
  const [includeErrorContext, setIncludeErrorContext] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [streamError, setStreamError] = useState<{ code: string; message: string } | null>(null);
  const [togglingProjectAi, setTogglingProjectAi] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingApplyCode, setPendingApplyCode] = useState<string | null>(null);
  const [messages, setMessages] = useState<AiMessage[]>([]);

  const abortRef = useRef<AbortController | null>(null);

  const conversationsQuery = useQuery({
    queryKey: queryKeys.aiConversations(projectId),
    queryFn: ({ signal }) => aiApi.getConversations(projectId, 1, 20, signal),
    enabled: Boolean(projectId),
  });

  useEffect(() => {
    setConversationId(null);
    setMessages([]);
    setStreamError(null);
    abortRef.current?.abort();
  }, [projectId]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleToggleSuggestions = async () => {
    const next = !inlineSuggestionsEnabled;
    onToggleInlineSuggestions(next);
    if (user) {
      try {
        const res = await apiClient.patch<{ user: NonNullable<typeof user> }>('/users/me', {
          preferences: { aiSuggestions: next },
        });
        if (res?.user) {
          updateCurrentUser(res.user);
        } else {
          await refreshUser();
        }
        pushToast(`Inline AI suggestions ${next ? 'enabled' : 'disabled'}`, 'info');
      } catch (err) {
        onToggleInlineSuggestions(!next);
        const msg =
          err instanceof ApiClientError ? err.userMessage : 'Could not save suggestion preference.';
        pushToast('Preference update failed', 'error', msg);
      }
    }
  };

  const handleToggleProjectAi = async () => {
    if (!permissions.canEditEnvironment) return;
    setTogglingProjectAi(true);
    try {
      await aiApi.updateProjectSettings(projectId, !aiEnabled);
      await qc.invalidateQueries({ queryKey: queryKeys.project(projectId) });
      pushToast(`Project AI ${!aiEnabled ? 'enabled' : 'disabled'}`, 'info');
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not update project AI setting.';
      pushToast('Settings update failed', 'error', msg);
    } finally {
      setTogglingProjectAi(false);
    }
  };

  const handleSelectConversation = async (item: AiConversationSummary) => {
    try {
      const res = await aiApi.getConversation(projectId, item.id);
      setConversationId(res.conversation.id);
      setMessages(
        res.conversation.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
        }))
      );
      setShowHistory(false);
      setStreamError(null);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Could not load conversation.';
      pushToast('Load failed', 'error', msg);
    }
  };

  const handleDeleteConversation = async (id: string) => {
    try {
      await aiApi.deleteConversation(projectId, id);
      if (conversationId === id) {
        setConversationId(null);
        setMessages([]);
      }
      await qc.invalidateQueries({ queryKey: queryKeys.aiConversations(projectId) });
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not delete conversation.';
      pushToast('Delete failed', 'error', msg);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || streaming || !aiEnabled) return;

    const userMsg: AiMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: trimmed,
    };
    const assistantId = `a-${Date.now() + 1}`;
    setMessages((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', content: '' }]);
    setPrompt('');
    setStreaming(true);
    setStreamError(null);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await aiApi.streamChat(
        projectId,
        {
          conversationId,
          message: trimmed,
          mode,
          context: {
            fileId: includeFileContext && activeFile ? activeFile.id : undefined,
            includeLastError: Boolean(
              includeErrorContext && (latestExecution?.stderr || latestExecution?.compileOutput)
            ),
          },
        },
        {
          signal: controller.signal,
          onMeta: (meta) => {
            if (meta.conversationId) {
              setConversationId(meta.conversationId);
            }
          },
          onDelta: (deltaText) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + deltaText } : m
              )
            );
          },
          onDone: () => {
            void qc.invalidateQueries({ queryKey: queryKeys.aiConversations(projectId) });
          },
          onError: (err) => {
            setStreamError(err);
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, incomplete: true } : m))
            );
          },
        }
      );
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'REQUEST_ABORTED') {
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, incomplete: true } : m))
        );
      } else {
        const apiErr = err instanceof ApiClientError ? err : null;
        const code = apiErr?.code || 'AI_UNAVAILABLE';
        const message = apiErr?.userMessage || 'AI service unavailable.';
        setStreamError({ code, message });
        setMessages((prev) => prev.filter((m) => !(m.id === assistantId && !m.content)));
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--surface-base)]">
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
          <span className="text-[12px] font-semibold text-[var(--text-primary)] truncate">
            AI Assistant
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setShowHistory((p) => !p)}
            aria-label="Conversation history"
            title="Conversation history"
            className={`p-1 rounded border cursor-pointer transition-mechanical ${
              showHistory
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                : 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <History className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => {
              setConversationId(null);
              setMessages([]);
              setStreamError(null);
              setShowHistory(false);
            }}
            aria-label="New conversation"
            title="New conversation"
            className="p-1 rounded border border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer transition-mechanical"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={inlineSuggestionsEnabled && aiEnabled}
            disabled={!aiEnabled}
            onClick={() => void handleToggleSuggestions()}
            className={`px-2 py-0.5 rounded-full border text-[10px] font-mono cursor-pointer transition-mechanical disabled:opacity-50 ${
              inlineSuggestionsEnabled && aiEnabled
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                : 'bg-white/[0.04] border-[var(--border-hairline)] text-[var(--text-muted)]'
            }`}
          >
            Ghost: {inlineSuggestionsEnabled && aiEnabled ? 'On' : 'Off'}
          </button>
        </div>
      </div>

      {/* Mode Selector + Owner Project AI Switch */}
      <div className="px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[#08080C] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1">
          {CHAT_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              className={`px-2 py-0.5 rounded text-[10px] font-mono cursor-pointer transition-mechanical ${
                mode === m.id
                  ? 'bg-[var(--accent-soft)] text-[#c7d2fe] border border-[var(--accent-primary)]/40'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>

        {permissions.canEditEnvironment && (
          <button
            type="button"
            disabled={togglingProjectAi}
            onClick={() => void handleToggleProjectAi()}
            className="text-[10px] font-mono text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Owner toggle: enable or disable AI for the entire project"
          >
            {aiEnabled ? 'Disable AI' : 'Enable AI'}
          </button>
        )}
      </div>

      {/* Context Chips */}
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] bg-[#08080C] flex flex-wrap items-center gap-1.5 text-[11px] shrink-0">
        {activeFile && (
          <button
            type="button"
            aria-pressed={includeFileContext}
            onClick={() => setIncludeFileContext((p) => !p)}
            className={`px-2 py-0.5 rounded-full border font-mono cursor-pointer ${
              includeFileContext
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                : 'border-[var(--border-hairline)] text-[var(--text-muted)]'
            }`}
          >
            @{activeFile.name}
          </button>
        )}
        {(latestExecution?.stderr || latestExecution?.compileOutput) && (
          <button
            type="button"
            aria-pressed={includeErrorContext}
            onClick={() => setIncludeErrorContext((p) => !p)}
            className={`px-2 py-0.5 rounded-full border font-mono cursor-pointer ${
              includeErrorContext
                ? 'bg-[var(--state-danger-bg)] border-[var(--state-danger-border)] text-[#fca5a5]'
                : 'border-[var(--border-hairline)] text-[var(--text-muted)]'
            }`}
          >
            @latest-error
          </button>
        )}
      </div>

      {/* Project AI Disabled Banner */}
      {!aiEnabled && (
        <div className="m-3 rounded-lg bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] p-3 text-[11px] text-[#fde047] flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">AI is turned off for this project</p>
            <p className="mt-0.5 text-[var(--text-secondary)]">
              The project owner disabled the AI assistant and inline code suggestions.
            </p>
          </div>
        </div>
      )}

      {/* Conversation History Drawer */}
      {showHistory && (
        <div className="border-b border-[var(--border-hairline)] bg-[#07070B] max-h-48 overflow-y-auto p-2 space-y-1 shrink-0">
          <p className="px-1.5 text-[10px] font-mono uppercase text-[var(--text-muted)]">
            Saved Conversations
          </p>
          {(conversationsQuery.data?.items ?? []).length === 0 ? (
            <p className="px-1.5 py-2 text-[11px] text-[var(--text-muted)]">
              No saved conversations yet.
            </p>
          ) : (
            (conversationsQuery.data?.items ?? []).map((conv) => (
              <div
                key={conv.id}
                className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded text-[11px] ${
                  conv.id === conversationId
                    ? 'bg-[var(--accent-soft)] text-[#c7d2fe]'
                    : 'hover:bg-[var(--surface-hover)] text-[var(--text-secondary)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => void handleSelectConversation(conv)}
                  className="flex-1 text-left truncate cursor-pointer"
                >
                  {conv.title || 'Untitled conversation'}
                </button>
                <button
                  type="button"
                  aria-label={`Delete conversation ${conv.title}`}
                  onClick={() => void handleDeleteConversation(conv.id)}
                  className="text-[var(--text-muted)] hover:text-[#fca5a5] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {/* Conversation */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3 text-[12px]">
        {messages.length === 0 && aiEnabled && (
          <div className="rounded-lg p-3 bg-[#08080C] border border-[var(--border-hairline)] text-[var(--text-secondary)]">
            Ask a question about your active file, switch modes (`Explain`, `Fix`, `Generate`), or
            include the latest run error. Code is sent to the server Gemini provider only when you
            ask.
          </div>
        )}

        {messages.map((msg) => {
          const codeBlock =
            msg.role === 'assistant' ? extractFirstCodeBlock(msg.content) : null;
          return (
            <div
              key={msg.id}
              className={`rounded-lg p-3 ${
                msg.role === 'user'
                  ? 'bg-[var(--accent-soft)] border border-[var(--accent-primary)]/30 ml-4'
                  : 'bg-[#08080C] border border-[var(--border-hairline)]'
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <StatusChip tone={msg.role === 'user' ? 'accent' : 'neutral'}>
                  {msg.role === 'user' ? 'You' : 'DevSync AI'}
                </StatusChip>
                {msg.incomplete && (
                  <span className="text-[10px] font-mono text-[#fde047]">Incomplete</span>
                )}
              </div>
              <div
                className="prose prose-invert max-w-none text-[12px] leading-relaxed text-[var(--text-primary)] [&_pre]:mt-2 [&_pre]:p-2.5 [&_pre]:rounded [&_pre]:bg-[var(--surface-base)] [&_pre]:border [&_pre]:border-[var(--border-hairline)] [&_pre]:overflow-x-auto [&_code]:font-mono [&_code]:text-[11px]"
                dangerouslySetInnerHTML={{
                  __html: renderSanitizedAiMarkdown(msg.content || '…'),
                }}
              />
              {codeBlock && !streaming && (
                <div className="mt-2.5 pt-2 border-t border-[var(--border-hairline)] flex items-center gap-2">
                  <GlassButton
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void navigator.clipboard?.writeText(codeBlock);
                      setCopiedId(msg.id);
                      window.setTimeout(() => setCopiedId(null), 1500);
                    }}
                  >
                    {copiedId === msg.id ? (
                      <Check className="w-3 h-3 text-[var(--state-success)]" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                  </GlassButton>

                  <Tooltip
                    label={
                      permissions.canApplyAiChanges
                        ? 'Review and apply to active file'
                        : permissions.denialReason('applyAiChanges') ?? 'Read-only mode'
                    }
                  >
                    <GlassButton
                      size="sm"
                      variant="glass"
                      disabled={!permissions.canApplyAiChanges || !activeFile}
                      onClick={() => setPendingApplyCode(codeBlock)}
                    >
                      <Wand2 className="w-3 h-3" />
                      <span>Apply to File</span>
                    </GlassButton>
                  </Tooltip>
                </div>
              )}
            </div>
          );
        })}

        {streamError && (
          <div
            role="alert"
            className="rounded-lg bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] p-3 text-[11px] text-[#fca5a5]"
          >
            <p className="font-semibold font-mono">{streamError.code}</p>
            <p className="mt-0.5 text-[var(--text-primary)]">{streamError.message}</p>
          </div>
        )}
      </div>

      {/* Prompt Input */}
      <form
        onSubmit={handleSubmit}
        className="p-2.5 border-t border-[var(--border-hairline)] bg-[#08080C] flex items-center gap-2 shrink-0"
      >
        <input
          type="text"
          value={prompt}
          disabled={!aiEnabled}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={aiEnabled ? `Ask (${mode}) about code or errors…` : 'AI disabled'}
          aria-label="Ask AI coding assistant"
          className="flex-1 rounded-md bg-[var(--surface-base)] border border-[var(--border-hairline)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
        />
        {streaming ? (
          <GlassButton
            type="button"
            size="sm"
            variant="danger"
            aria-label="Stop AI response"
            onClick={() => abortRef.current?.abort()}
          >
            <Square className="w-3.5 h-3.5" />
          </GlassButton>
        ) : (
          <GlassButton
            type="submit"
            size="sm"
            variant="primary"
            disabled={!aiEnabled || !prompt.trim()}
          >
            <Send className="w-3.5 h-3.5" />
          </GlassButton>
        )}
      </form>

      {/* Apply Diff Confirmation Dialog */}
      <Dialog
        open={Boolean(pendingApplyCode)}
        onClose={() => setPendingApplyCode(null)}
        title={`Apply AI suggestion to ${activeFile?.name ?? 'file'}?`}
        description="This replaces the active editor buffer with the suggested snippet."
        maxWidthClass="max-w-[540px]"
      >
        <pre className="rounded-lg bg-[#050507] border border-[var(--border-hairline)] p-3 font-mono text-[11px] text-[var(--text-primary)] max-h-60 overflow-auto">
          {pendingApplyCode}
        </pre>
        <div className="flex justify-end gap-2 pt-4">
          <GlassButton variant="ghost" autoFocus onClick={() => setPendingApplyCode(null)}>
            Cancel
          </GlassButton>
          <GlassButton
            variant="primary"
            onClick={() => {
              if (activeFile && pendingApplyCode !== null) {
                onApplyCodeToActiveFile(activeFile.id, pendingApplyCode);
                pushToast(`Applied suggestion to ${activeFile.name}`, 'success');
              }
              setPendingApplyCode(null);
            }}
          >
            Apply Suggestion
          </GlassButton>
        </div>
      </Dialog>
    </div>
  );
}
