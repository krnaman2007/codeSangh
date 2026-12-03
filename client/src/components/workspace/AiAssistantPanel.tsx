import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type Ref } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  FilePlus2,
  History,
  Plus,
  RotateCw,
  Send,
  Sparkles,
  Square,
  TextCursorInput,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { aiApi, type AiChatContext, type AiChatMode, type AiConversationSummary } from '../../api/ai.api';
import { apiClient } from '../../api/client';
import { ApiClientError } from '../../api/errors';
import type { ApiExecutionRecord } from '../../api/types';
import type { WorkspaceCapabilities } from '../../hooks/usePermissions';
import { queryKeys } from '../../lib/queryClient';
import { useAuth } from '../../state/authStore';
import { useUiStore } from '../../state/uiStore';
import type { SupportedLanguage } from '../../types/devsync';
import { extractFirstCodeBlockInfo, renderSanitizedAiMarkdown } from '../../utils/aiMarkdown';
import { Dialog, FormField, GlassButton, StatusChip, TextInput, Tooltip } from '../ui';
import { MonacoDiffSurface } from './DiffViewerDialog';

interface AiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  incomplete?: boolean;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

interface AiAssistantPanelProps {
  projectId: string;
  aiEnabled: boolean;
  activeFile: { id: string; name: string; language: string; content: string } | null;
  activeSelection?: { fileId: string; startLine: number; endLine: number; text: string } | null;
  latestExecution: ApiExecutionRecord | null;
  permissions: WorkspaceCapabilities;
  inlineSuggestionsEnabled: boolean;
  onToggleInlineSuggestions: (enabled: boolean) => void;
  onApplyCodeToActiveFile: (fileId: string, nextContent: string) => void;
  onInsertCodeAtCursor?: (fileId: string, text: string) => void;
  onCreateFileFromAi?: (
    name: string,
    language: SupportedLanguage,
    content: string
  ) => Promise<void> | void;
  onClose?: () => void;
  closeButtonRef?: Ref<HTMLButtonElement>;
}

const LANG_EXT_MAP: Record<string, { ext: string; language: SupportedLanguage }> = {
  js: { ext: 'js', language: 'javascript' },
  javascript: { ext: 'js', language: 'javascript' },
  ts: { ext: 'ts', language: 'text' },
  typescript: { ext: 'ts', language: 'text' },
  py: { ext: 'py', language: 'python' },
  python: { ext: 'py', language: 'python' },
  java: { ext: 'java', language: 'java' },
  cpp: { ext: 'cpp', language: 'cpp' },
  'c++': { ext: 'cpp', language: 'cpp' },
  html: { ext: 'html', language: 'html' },
  css: { ext: 'css', language: 'css' },
  json: { ext: 'json', language: 'text' },
  md: { ext: 'md', language: 'text' },
  markdown: { ext: 'md', language: 'text' },
};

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
  activeSelection,
  latestExecution,
  permissions,
  inlineSuggestionsEnabled,
  onToggleInlineSuggestions,
  onApplyCodeToActiveFile,
  onInsertCodeAtCursor,
  onCreateFileFromAi,
  onClose,
  closeButtonRef,
}: AiAssistantPanelProps) {
  const { user, refreshUser, updateCurrentUser } = useAuth();
  const { pushToast } = useUiStore();
  const qc = useQueryClient();

  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<AiChatMode>('ask');
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [includeFileContext, setIncludeFileContext] = useState(true);
  const [includeSelectionContext, setIncludeSelectionContext] = useState(true);
  const [includeErrorContext, setIncludeErrorContext] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [streamError, setStreamError] = useState<{ code: string; message: string } | null>(null);
  const [providerModel, setProviderModel] = useState('gemini-3.5-flash-lite');
  const [togglingProjectAi, setTogglingProjectAi] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingApplyCode, setPendingApplyCode] = useState<string | null>(null);
  const [pendingCreateFile, setPendingCreateFile] = useState<{
    name: string;
    language: SupportedLanguage;
    content: string;
  } | null>(null);
  const [creatingFile, setCreatingFile] = useState(false);
  const [messages, setMessages] = useState<AiMessage[]>([]);

  const abortRef = useRef<AbortController | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastSubmittedRef = useRef<{
    text: string;
    mode: AiChatMode;
    context: AiChatContext;
  } | null>(null);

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

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming, streamError]);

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
          model: m.model,
          inputTokens: m.inputTokens,
          outputTokens: m.outputTokens,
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

  const buildCurrentContext = (): AiChatContext => {
    const matchingSelection =
      includeSelectionContext &&
      activeSelection &&
      activeFile &&
      activeSelection.fileId === activeFile.id
        ? {
            startLine: activeSelection.startLine,
            endLine: activeSelection.endLine,
          }
        : undefined;

    return {
      fileId: includeFileContext && activeFile ? activeFile.id : undefined,
      selection: matchingSelection,
      includeLastError: Boolean(
        includeErrorContext && (latestExecution?.stderr || latestExecution?.compileOutput)
      ),
    };
  };

  const runChatRequest = async (
    trimmed: string,
    requestMode: AiChatMode,
    requestContext: AiChatContext,
    options?: { replaceFailedTurn?: boolean }
  ) => {
    if (!trimmed || streaming || !aiEnabled) return;
    lastSubmittedRef.current = { text: trimmed, mode: requestMode, context: requestContext };

    const assistantId = `a-${Date.now() + 1}`;
    if (options?.replaceFailedTurn) {
      setMessages((prev) => {
        const cleaned = prev.filter((m, idx) => {
          const isLastEmptyFailure =
            idx === prev.length - 1 && m.role === 'assistant' && !m.content && m.incomplete;
          return !isLastEmptyFailure;
        });
        return [...cleaned, { id: assistantId, role: 'assistant', content: '' }];
      });
    } else {
      const userMsg: AiMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: trimmed,
      };
      setMessages((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', content: '' }]);
      setPrompt('');
    }

    setStreaming(true);
    setStreamError(null);

    const controller = new AbortController();
    abortRef.current = controller;

    let streamFailed = false;
    try {
      await aiApi.streamChat(
        projectId,
        {
          conversationId,
          message: trimmed,
          mode: requestMode,
          context: requestContext,
        },
        {
          signal: controller.signal,
          onMeta: (meta) => {
            if (meta.conversationId) {
              setConversationId(meta.conversationId);
            }
            if (meta.model) {
              setProviderModel(meta.model);
            }
          },
          onDelta: (deltaText) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + deltaText } : m
              )
            );
          },
          onDone: (done) => {
            if (done.model) {
              setProviderModel(done.model);
            }
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      model: done.model ?? providerModel,
                      ...(done.usage
                        ? {
                            inputTokens: done.usage.inputTokens,
                            outputTokens: done.usage.outputTokens,
                          }
                        : {}),
                    }
                  : m
              )
            );
            void qc.invalidateQueries({ queryKey: queryKeys.aiConversations(projectId) });
          },
          onError: (err) => {
            streamFailed = true;
            setStreamError({ code: err.code, message: err.message });
            setMessages((prev) =>
              prev
                .map((m) => (m.id === assistantId ? { ...m, incomplete: true } : m))
                .filter((m) => !(m.id === assistantId && !m.content))
            );
            void qc.invalidateQueries({ queryKey: queryKeys.aiConversations(projectId) });
          },
        }
      );
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'REQUEST_ABORTED') {
        setMessages((prev) =>
          prev
            .map((m) => (m.id === assistantId ? { ...m, incomplete: true } : m))
            .filter((m) => !(m.id === assistantId && !m.content))
        );
        void qc.invalidateQueries({ queryKey: queryKeys.aiConversations(projectId) });
      } else if (!streamFailed) {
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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || streaming || !aiEnabled) return;
    await runChatRequest(trimmed, mode, buildCurrentContext());
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  };

  const hasSelectionChip = Boolean(
    activeSelection && activeFile && activeSelection.fileId === activeFile.id
  );
  const hasErrorChip = Boolean(latestExecution?.stderr || latestExecution?.compileOutput);
  const showContextStrip = Boolean(activeFile || hasSelectionChip || hasErrorChip);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--surface-base)]">
      {/* Header */}
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] bg-[#08080c] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-6 h-6 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-primary)]/35 flex items-center justify-center shrink-0">
            <Sparkles className="w-3.5 h-3.5 text-[#a5b4fc]" />
          </span>
          <div className="min-w-0">
            <span className="block text-[12px] font-semibold text-[var(--text-primary)] truncate leading-tight">
              AI Assistant
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setShowHistory((p) => !p)}
            aria-label="Conversation history"
            title="Conversation history"
            className={`p-1.5 rounded-md border cursor-pointer transition-mechanical ${
              showHistory
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                : 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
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
            className="p-1.5 rounded-md border border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer transition-mechanical"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={inlineSuggestionsEnabled && aiEnabled}
            disabled={!aiEnabled}
            onClick={() => void handleToggleSuggestions()}
            title="Toggle inline ghost code suggestions"
            className={`px-2 py-1 rounded-md border text-[10px] font-mono cursor-pointer transition-mechanical disabled:opacity-50 ${
              inlineSuggestionsEnabled && aiEnabled
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                : 'bg-white/[0.03] border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            Ghost: {inlineSuggestionsEnabled && aiEnabled ? 'On' : 'Off'}
          </button>

          {onClose && (
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close AI Assistant"
              title="Close AI Assistant"
              className="p-1.5 rounded-md border border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer transition-mechanical"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Mode Selector + Context Pills */}
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] bg-[#07070b] space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div
            role="group"
            aria-label="AI interaction mode"
            className="grid grid-cols-4 gap-1 p-0.5 rounded-lg bg-[#040407] border border-[var(--border-hairline)] flex-1 min-w-0"
          >
            {CHAT_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setMode(m.id)}
                className={`px-1.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-mechanical text-center ${
                  mode === m.id
                    ? 'bg-[var(--accent-soft)] text-[#e0e7ff] border border-[var(--accent-primary)]/40 shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-transparent'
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
              className={`px-2 py-1 rounded-md border text-[10px] font-mono shrink-0 cursor-pointer transition-mechanical ${
                aiEnabled
                  ? 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                  : 'bg-[var(--state-warning-bg)] border-[var(--state-warning-border)] text-[#fde047]'
              }`}
              title="Owner toggle: enable or disable AI for the entire project"
            >
              {aiEnabled ? 'Disable AI' : 'Enable AI'}
            </button>
          )}
        </div>

        {showContextStrip && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {activeFile && (
              <button
                type="button"
                aria-pressed={includeFileContext}
                onClick={() => setIncludeFileContext((p) => !p)}
                className={`px-2 py-0.5 rounded-full border font-mono text-[10px] cursor-pointer transition-mechanical ${
                  includeFileContext
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                    : 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                @{activeFile.name}
              </button>
            )}
            {hasSelectionChip && activeSelection && (
              <button
                type="button"
                aria-pressed={includeSelectionContext}
                onClick={() => setIncludeSelectionContext((p) => !p)}
                className={`px-2 py-0.5 rounded-full border font-mono text-[10px] cursor-pointer transition-mechanical ${
                  includeSelectionContext
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                    : 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                @L{activeSelection.startLine}-{activeSelection.endLine}
              </button>
            )}
            {hasErrorChip && (
              <button
                type="button"
                aria-pressed={includeErrorContext}
                onClick={() => setIncludeErrorContext((p) => !p)}
                className={`px-2 py-0.5 rounded-full border font-mono text-[10px] cursor-pointer transition-mechanical ${
                  includeErrorContext
                    ? 'bg-[var(--state-danger-bg)] border-[var(--state-danger-border)] text-[#fca5a5]'
                    : 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                @latest-error
              </button>
            )}
          </div>
        )}
      </div>

      {/* Project AI Disabled Banner */}
      {!aiEnabled && (
        <div className="m-3 rounded-xl bg-[var(--state-warning-bg)] border border-[var(--state-warning-border)] p-3 text-[11px] text-[#fde047] flex items-start gap-2.5 shrink-0">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">AI is turned off for this project</p>
            <p className="mt-0.5 text-[var(--text-secondary)] leading-relaxed">
              The project owner disabled the AI assistant and inline code suggestions.
            </p>
          </div>
        </div>
      )}

      {/* Conversation History Drawer */}
      {showHistory && (
        <div className="border-b border-[var(--border-hairline)] bg-[#06060a] max-h-48 overflow-y-auto p-2.5 space-y-1 shrink-0">
          <p className="px-1.5 text-[10px] font-mono uppercase tracking-wider text-[var(--text-muted)]">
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
                className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-[11px] ${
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

      {/* Conversation Messages */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-3 text-[12px]"
      >
        {messages.length === 0 && aiEnabled && (
          <div className="rounded-xl p-4 bg-gradient-to-b from-[#0d0d16] to-[#08080c] border border-white/[0.08] space-y-3">
            <div className="flex items-start gap-2.5">
              <span className="w-7 h-7 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-primary)]/35 flex items-center justify-center shrink-0 mt-0.5">
                <Sparkles className="w-4 h-4 text-[#a5b4fc]" />
              </span>
              <div className="min-w-0">
                <p className="text-[12px] font-semibold text-[var(--text-primary)]">
                  CodeSangh AI Ready
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {activeFile
                    ? `Ask about ${activeFile.name}, explain logic, fix errors, or generate code snippets.`
                    : 'Ask coding questions, switch modes above, or attach your latest execution error.'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {[
                activeFile ? `What does ${activeFile.name} do?` : 'Help me structure this file',
                'Find bugs or edge cases',
                'Improve readability & error handling',
              ].map((suggestionText) => (
                <button
                  key={suggestionText}
                  type="button"
                  onClick={() => {
                    void runChatRequest(suggestionText, mode, buildCurrentContext());
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white/[0.03] hover:bg-[var(--accent-soft)] border border-[var(--border-hairline)] hover:border-[var(--accent-primary)]/40 text-[11px] text-[var(--text-secondary)] hover:text-[#e0e7ff] text-left cursor-pointer transition-mechanical"
                >
                  {suggestionText}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => {
          const isUser = msg.role === 'user';
          const isWaitingPlaceholder = !isUser && !msg.content && streaming;
          const codeInfo = !isUser ? extractFirstCodeBlockInfo(msg.content) : null;
          const codeBlock = codeInfo?.code ?? null;

          return (
            <div
              key={msg.id}
              className={`rounded-2xl px-3.5 py-2.5 ${
                isUser
                  ? 'ml-6 rounded-br-sm bg-[var(--accent-primary)]/16 border border-[var(--accent-primary)]/30'
                  : 'rounded-bl-sm bg-[#0b0b12] border border-white/[0.08]'
              }`}
            >
              <div className="flex items-center justify-between mb-1.5 gap-2">
                <StatusChip tone={isUser ? 'accent' : 'neutral'}>
                  {isUser ? 'You' : 'CodeSangh AI'}
                </StatusChip>
                <div className="flex items-center gap-1.5 text-[10px] font-mono text-[var(--text-muted)]">
                  {typeof msg.inputTokens === 'number' && typeof msg.outputTokens === 'number' && (
                    <span>
                      {msg.inputTokens}↑/{msg.outputTokens}↓ tok
                    </span>
                  )}
                  {msg.incomplete && (
                    <span className="text-[#fde047]">Incomplete</span>
                  )}
                </div>
              </div>

              {isWaitingPlaceholder ? (
                <div
                  aria-live="polite"
                  className="flex items-center gap-2 py-1 text-[11px] text-[var(--text-secondary)]"
                >
                  <span className="inline-flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-primary)] animate-pulse" />
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-primary)]/70 animate-pulse" />
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-primary)]/40 animate-pulse" />
                  </span>
                  <span>Thinking…</span>
                </div>
              ) : (
                <div
                  className="prose prose-invert max-w-none text-[12px] leading-relaxed text-[var(--text-primary)] [&_p]:my-1.5 [&_ul]:my-1.5 [&_ol]:my-1.5 [&_pre]:mt-2 [&_pre]:mb-1 [&_pre]:p-2.5 [&_pre]:rounded-lg [&_pre]:bg-[#050508] [&_pre]:border [&_pre]:border-white/[0.08] [&_pre]:overflow-x-auto [&_code]:font-mono [&_code]:text-[11px] [&_code]:text-[#c7d2fe]"
                  dangerouslySetInnerHTML={{
                    __html: renderSanitizedAiMarkdown(msg.content || 'No response received.'),
                  }}
                />
              )}

              {codeBlock && !streaming && (
                <div className="mt-2.5 pt-2 border-t border-[var(--border-hairline)] flex flex-wrap items-center gap-1.5">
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
                        ? 'Preview diff and replace active file'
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
                      <span>Apply Diff</span>
                    </GlassButton>
                  </Tooltip>

                  {onInsertCodeAtCursor && (
                    <Tooltip
                      label={
                        permissions.canApplyAiChanges
                          ? 'Insert snippet at editor cursor'
                          : permissions.denialReason('applyAiChanges') ?? 'Read-only mode'
                      }
                    >
                      <GlassButton
                        size="sm"
                        variant="ghost"
                        disabled={!permissions.canApplyAiChanges || !activeFile}
                        onClick={() => {
                          if (activeFile) {
                            onInsertCodeAtCursor(activeFile.id, codeBlock);
                            pushToast(`Inserted snippet into ${activeFile.name}`, 'success');
                          }
                        }}
                      >
                        <TextCursorInput className="w-3 h-3" />
                        <span>Insert</span>
                      </GlassButton>
                    </Tooltip>
                  )}

                  {onCreateFileFromAi && (
                    <Tooltip
                      label={
                        permissions.canManageFiles
                          ? 'Create a new workspace file with this snippet'
                          : permissions.denialReason('manageFiles') ?? 'Read-only mode'
                      }
                    >
                      <GlassButton
                        size="sm"
                        variant="ghost"
                        disabled={!permissions.canManageFiles}
                        onClick={() => {
                          const mapped = LANG_EXT_MAP[codeInfo?.lang || ''] ?? {
                            ext: 'txt',
                            language: 'text' as SupportedLanguage,
                          };
                          setPendingCreateFile({
                            name: `generated.${mapped.ext}`,
                            language: mapped.language,
                            content: codeBlock,
                          });
                        }}
                      >
                        <FilePlus2 className="w-3 h-3" />
                        <span>New File</span>
                      </GlassButton>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {streamError && (
          <div
            role="alert"
            className="rounded-xl bg-[var(--state-danger-bg)] border border-[var(--state-danger-border)] p-3 text-[11px] text-[#fca5a5] space-y-2"
          >
            <div>
              <p className="font-semibold font-mono">{streamError.code}</p>
              <p className="mt-0.5 text-[var(--text-primary)] leading-relaxed">{streamError.message}</p>
            </div>
            {lastSubmittedRef.current && aiEnabled && (
              <GlassButton
                size="sm"
                variant="glass"
                onClick={() => {
                  const last = lastSubmittedRef.current;
                  if (last) {
                    void runChatRequest(last.text, last.mode, last.context, {
                      replaceFailedTurn: true,
                    });
                  }
                }}
              >
                <RotateCw className="w-3 h-3" />
                <span>Retry</span>
              </GlassButton>
            )}
          </div>
        )}
      </div>

      {/* Composer + Provider Footer */}
      <form
        onSubmit={handleSubmit}
        className="p-2.5 border-t border-[var(--border-hairline)] bg-[#08080c] space-y-1.5 shrink-0"
      >
        <div className="rounded-xl bg-[#050508] border border-white/[0.1] focus-within:border-[var(--accent-primary)]/70 transition-mechanical p-2 flex items-end gap-2">
          <textarea
            rows={2}
            value={prompt}
            disabled={!aiEnabled}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            placeholder={
              aiEnabled
                ? `Ask AI (${mode}) about ${activeFile ? activeFile.name : 'your code'}…`
                : 'AI disabled for this project'
            }
            aria-label="Ask AI coding assistant"
            className="flex-1 resize-none bg-transparent text-[12px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none disabled:opacity-50"
          />
          {streaming ? (
            <GlassButton
              type="button"
              size="sm"
              variant="danger"
              aria-label="Stop AI response"
              onClick={() => abortRef.current?.abort()}
              className="shrink-0"
            >
              <Square className="w-3.5 h-3.5" />
            </GlassButton>
          ) : (
            <GlassButton
              type="submit"
              size="sm"
              variant="primary"
              aria-label="Send message"
              disabled={!aiEnabled || !prompt.trim()}
              className="shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
            </GlassButton>
          )}
        </div>

        <div
          title={`Provider: Google Gemini · ${providerModel}`}
          className="px-0.5 flex items-center justify-between gap-2 text-[10px] font-mono text-[var(--text-muted)]"
        >
          <span className="truncate">Provider: Google Gemini · {providerModel}</span>
          <span className="shrink-0">Private history</span>
        </div>
      </form>

      {/* Apply Diff Confirmation Dialog with real Monaco Diff */}
      <Dialog
        open={Boolean(pendingApplyCode)}
        onClose={() => setPendingApplyCode(null)}
        title={`Review Diff for ${activeFile?.name ?? 'file'}`}
        description="Applied via collaborative Yjs/Monaco edits (undoable with Ctrl/Cmd+Z)."
        maxWidthClass="max-w-[900px]"
      >
        {pendingApplyCode !== null && activeFile && (
          <MonacoDiffSurface
            original={activeFile.content}
            modified={pendingApplyCode}
            language={activeFile.language}
            sideBySide={true}
            heightClass="h-[46vh] min-h-[260px]"
            testId="ai-apply-diff-container"
            ariaLabel={`AI diff preview for ${activeFile.name}`}
          />
        )}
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

      {/* Create File From AI Dialog */}
      <Dialog
        open={Boolean(pendingCreateFile)}
        onClose={() => setPendingCreateFile(null)}
        title="Create File from AI Snippet"
        description="Creates a new workspace file populated with the generated code."
        maxWidthClass="max-w-[420px]"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!pendingCreateFile || !onCreateFileFromAi || !pendingCreateFile.name.trim()) return;
            setCreatingFile(true);
            try {
              await onCreateFileFromAi(
                pendingCreateFile.name.trim(),
                pendingCreateFile.language,
                pendingCreateFile.content
              );
              setPendingCreateFile(null);
            } finally {
              setCreatingFile(false);
            }
          }}
          className="space-y-4"
        >
          <FormField id="ai-create-file-name" label="File Name" required>
            <TextInput
              id="ai-create-file-name"
              type="text"
              autoFocus
              value={pendingCreateFile?.name ?? ''}
              onChange={(e) =>
                setPendingCreateFile((prev) =>
                  prev ? { ...prev, name: e.target.value } : prev
                )
              }
              className="font-mono"
            />
          </FormField>
          <div className="flex justify-end gap-2">
            <GlassButton variant="ghost" onClick={() => setPendingCreateFile(null)}>
              Cancel
            </GlassButton>
            <GlassButton type="submit" variant="primary" loading={creatingFile}>
              Create File
            </GlassButton>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
