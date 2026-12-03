import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Bug,
  Check,
  Container,
  FolderTree,
  GitBranch,
  Loader2,
  LogOut,
  PanelBottomClose,
  PanelBottomOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Share2,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { nodesApi } from '../api/nodes.api';
import { ApiClientError } from '../api/errors';
import type { ApiExecutionFallback, ApiExecutionRecord } from '../api/types';
import { featureFlags } from '../config/features';
import { useBreakpointsQuery, useDebugMutations } from '../hooks/useDebugAndGit';
import { useDebugSession } from '../hooks/useDebugSession';
import { useGitRepoQuery, useGitStatusQuery } from '../hooks/useDebugAndGit';
import { queryKeys } from '../lib/queryClient';
import { useRunFileMutation } from '../hooks/useExecutions';
import { usePermissions } from '../hooks/usePermissions';
import { useFileDetailQuery, useLanguagesQuery, useNodeMutations, useProjectTreeQuery } from '../hooks/useProjectNodes';
import { useLeaveProjectMutation, useProjectDetailsQuery, useProjectsQuery, useRenameProjectMutation } from '../hooks/useProjects';
import { useRealtimeWorkspace } from '../hooks/useRealtimeWorkspace';
import { getCollaboratorColor } from '../realtime/yjsManager';
import {
  isStaleFileHydration,
  resolveCurrentDocumentContent,
  resolveSaveCompletion,
  shouldAcceptSaveFailure,
} from '../realtime/documentCoordinator';
import { getInitials, useAuth } from '../state/authStore';
import { useUiStore } from '../state/uiStore';
import type { FileNode, Project, SupportedLanguage } from '../types/devsync';
import { getNodeBreadcrumb, getNodePath, getSortedChildren } from '../utils/fileTree';
import { extractHtmlAssetRefs } from '../utils/htmlPreview';
import { resolveTopBarDebugState, type DebugUnsafeChoiceReason } from '../utils/debugControl';
import { detectPlatform, matchWorkspaceShortcut } from '../utils/shortcuts';
import { BrandLogo } from './BrandMark';
import { AccountSettingsDialog } from './AccountSettingsDialog';
import { CollaboratorsDialog } from './CollaboratorsDialog';
import { CommandPalette } from './CommandPalette';
import { ExecutionPanel, type WorkspaceBottomTab } from './ExecutionPanel';
import { FileExplorer } from './FileExplorer';
import { MonacoCodeEditor, type FileSaveState, type MonacoModelBindingContext, type OpenEditorFile } from './MonacoCodeEditor';
import { ProjectErrorState } from './ProjectErrorState';
import { Dialog, GlassButton, GlassPanel, RoleChip, Skeleton, StatusChip, Tooltip } from './ui';
import { AiAssistantPanel } from './workspace/AiAssistantPanel';
import { DebugConsolePanel } from './workspace/DebugConsolePanel';
import { DebugPanel } from './workspace/DebugPanel';
import { DebugStartChoiceDialog, TopBarDebugButton } from './workspace/TopBarDebugControl';
import { EnvironmentPanel } from './workspace/EnvironmentPanel';
import { GitPanel } from './workspace/GitPanel';
import { VoiceControl } from './workspace/VoiceControl';
import { XtermTerminalPanel } from './workspace/XtermTerminalPanel';

type SideRailPanel = 'explorer' | 'git' | 'debug' | 'env';

const AI_PANEL_DEFAULT_WIDTH = 360;
const AI_PANEL_MIN_WIDTH = 280;
const AI_PANEL_MAX_WIDTH = 640;
const MIN_EDITOR_WIDTH = 360;
const AI_DRAWER_BREAKPOINT = 1024;
const AI_RESIZE_STEP_PX = 24;

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])';
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true'
  );
}

export function WorkspacePage() {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, logout } = useAuth();
  const { pushToast, commandPaletteOpen, setCommandPaletteOpen } = useUiStore();

  const initialDeepLinkRef = useRef({
    fileId: searchParams.get('file'),
    panel: searchParams.get('panel') || location.hash.replace('#', ''),
    tab:
      searchParams.get('tab') ||
      (location.hash === '#history'
        ? 'history'
        : location.hash === '#terminal'
          ? 'terminal'
          : location.hash === '#debug-console'
            ? 'debug-console'
            : ''),
    ai: searchParams.get('ai'),
    voice: searchParams.get('voice'),
  });

  const qc = useQueryClient();
  const projectQuery = useProjectDetailsQuery(projectId);
  const treeQuery = useProjectTreeQuery(projectId);
  const languagesQuery = useLanguagesQuery();
  const dashboardQuery = useProjectsQuery('');
  const renameProjectMutation = useRenameProjectMutation();
  const leaveProjectMutation = useLeaveProjectMutation();
  const nodeMutations = useNodeMutations(projectId);
  const runFileMutation = useRunFileMutation(projectId);

  const [activeSidePanel, setActiveSidePanel] = useState<SideRailPanel>(() => {
    const p = initialDeepLinkRef.current.panel;
    if (p === 'git' && featureFlags.git) return 'git';
    if (p === 'debug' && featureFlags.debug) return 'debug';
    if (p === 'env' && featureFlags.environment) return 'env';
    return 'explorer';
  });
  const [mountedSidePanels, setMountedSidePanels] = useState<Record<SideRailPanel, boolean>>(() => {
    const p = initialDeepLinkRef.current.panel;
    return {
      explorer: true,
      git: p === 'git' && featureFlags.git,
      debug: p === 'debug' && featureFlags.debug,
      env: p === 'env' && featureFlags.environment,
    };
  });
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280
  );
  const prevViewportWidthRef = useRef<number>(viewportWidth);
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    const p = initialDeepLinkRef.current.panel;
    const wantsExplicitLeftPanel =
      p === 'explorer' ||
      (p === 'git' && featureFlags.git) ||
      (p === 'debug' && featureFlags.debug) ||
      (p === 'env' && featureFlags.environment);
    if (wantsExplicitLeftPanel) return true;
    return typeof window !== 'undefined' ? window.innerWidth >= AI_DRAWER_BREAKPOINT : true;
  });
  const [aiPanelOpen, setAiPanelOpen] = useState<boolean>(() =>
    Boolean(
      featureFlags.aiAssistant &&
      (initialDeepLinkRef.current.panel === 'ai' ||
        initialDeepLinkRef.current.ai === '1' ||
        initialDeepLinkRef.current.ai === 'true')
    )
  );
  const [aiPanelMounted, setAiPanelMounted] = useState<boolean>(() =>
    Boolean(
      featureFlags.aiAssistant &&
      (initialDeepLinkRef.current.panel === 'ai' ||
        initialDeepLinkRef.current.ai === '1' ||
        initialDeepLinkRef.current.ai === 'true')
    )
  );
  const [aiPanelWidth, setAiPanelWidth] = useState<number>(AI_PANEL_DEFAULT_WIDTH);
  const aiToggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const aiCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const aiPanelRef = useRef<HTMLElement | null>(null);
  const aiPanelHadFocusRef = useRef(false);
  const prevAiOpenRef = useRef(aiPanelOpen);
  const lastHandledDeepPanelRef = useRef<string | null>(initialDeepLinkRef.current.panel || null);
  const lastHandledDeepTabRef = useRef<string | null>(initialDeepLinkRef.current.tab || null);
  const [voiceHighlighted, setVoiceHighlighted] = useState<boolean>(() =>
    Boolean(
      featureFlags.voice &&
        (initialDeepLinkRef.current.panel === 'voice' ||
          initialDeepLinkRef.current.voice === '1' ||
          initialDeepLinkRef.current.voice === 'true')
    )
  );
  const [voiceFocusTrigger, setVoiceFocusTrigger] = useState<number>(() =>
    Boolean(
      featureFlags.voice &&
        (initialDeepLinkRef.current.panel === 'voice' ||
          initialDeepLinkRef.current.voice === '1' ||
          initialDeepLinkRef.current.voice === 'true')
    )
      ? 1
      : 0
  );
  const openAiFocusTargetRef = useRef<'drawer' | 'shortcut' | null>(
    aiPanelOpen ? 'drawer' : null
  );
  const [bottomTab, setBottomTab] = useState<WorkspaceBottomTab>(() => {
    const t = initialDeepLinkRef.current.tab;
    if (t === 'history' || t === 'terminal') return t;
    if (t === 'debug-console' && featureFlags.debug) return 'debug-console';
    return 'output';
  });
  const [bottomPanelVisible, setBottomPanelVisible] = useState(true);
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loadedContents, setLoadedContents] = useState<Record<string, string>>({});
  const [saveStates, setSaveStates] = useState<Record<string, FileSaveState>>({});
  const [yjsManagedDocIds, setYjsManagedDocIds] = useState<string[]>([]);
  const [stdin, setStdin] = useState('');
  const [latestExecution, setLatestExecution] = useState<ApiExecutionRecord | null>(null);
  const [latestFallback, setLatestFallback] = useState<ApiExecutionFallback | null>(null);
  const [remoteRunner, setRemoteRunner] = useState<{ userName: string; fileName: string } | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [onlineRosterOpen, setOnlineRosterOpen] = useState(false);
  const onlineRosterRef = useRef<HTMLDivElement | null>(null);
  const [accessRevoked, setAccessRevoked] = useState(false);
  const [inlineSuggestionsEnabled, setInlineSuggestionsEnabled] = useState(() =>
    Boolean((user?.preferences as { aiSuggestions?: boolean } | undefined)?.aiSuggestions ?? true)
  );

  useEffect(() => {
    setInlineSuggestionsEnabled(
      Boolean((user?.preferences as { aiSuggestions?: boolean } | undefined)?.aiSuggestions ?? true)
    );
  }, [user?.preferences]);

  const isCompactViewport = viewportWidth < AI_DRAWER_BREAKPOINT;
  const leftChromeWidth =
    44 + (sidebarOpen ? (activeSidePanel === 'explorer' ? 252 : 272) : 0);
  const maxAiPanelWidth = isCompactViewport
    ? AI_PANEL_MAX_WIDTH
    : Math.max(
      AI_PANEL_MIN_WIDTH,
      Math.min(AI_PANEL_MAX_WIDTH, viewportWidth - leftChromeWidth - MIN_EDITOR_WIDTH)
    );
  const effectiveAiWidth = Math.min(
    Math.max(aiPanelWidth, AI_PANEL_MIN_WIDTH),
    maxAiPanelWidth
  );

  const openLeftPanel = useCallback(
    (panel?: SideRailPanel) => {
      if (panel) {
        setMountedSidePanels((prev) => (prev[panel] ? prev : { ...prev, [panel]: true }));
        setActiveSidePanel(panel);
      }
      if (isCompactViewport) {
        setAiPanelOpen(false);
      }
      setSidebarOpen(true);
    },
    [isCompactViewport]
  );

  const toggleLeftPanel = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      if (next && isCompactViewport) {
        setAiPanelOpen(false);
      }
      return next;
    });
  }, [isCompactViewport]);

  const toggleLeftTool = useCallback(
    (panel: SideRailPanel) => {
      const isCurrentActive = sidebarOpen && activeSidePanel === panel;
      if (isCurrentActive) {
        setSidebarOpen(false);
      } else {
        openLeftPanel(panel);
      }
    },
    [activeSidePanel, openLeftPanel, sidebarOpen]
  );

  const openAiPanel = useCallback(
    (focusSource: 'drawer' | 'shortcut' | null = null) => {
      if (!featureFlags.aiAssistant) return;
      openAiFocusTargetRef.current = focusSource;
      if (isCompactViewport) {
        setSidebarOpen(false);
      }
      setAiPanelMounted(true);
      setAiPanelOpen(true);
    },
    [isCompactViewport]
  );

  const closeAiPanel = useCallback(() => {
    setAiPanelOpen(false);
    const hasAiParam =
      searchParams.get('panel') === 'ai' ||
      searchParams.get('ai') === '1' ||
      searchParams.get('ai') === 'true';
    if (hasAiParam) {
      const next = new URLSearchParams(searchParams);
      if (next.get('panel') === 'ai') {
        next.delete('panel');
      }
      if (next.get('ai') === '1' || next.get('ai') === 'true') {
        next.delete('ai');
      }
      setSearchParams(next, { replace: true });
    } else if (location.hash === '#ai') {
      navigate(
        {
          pathname: location.pathname,
          search: searchParams.toString() ? `?${searchParams.toString()}` : '',
          hash: '',
        },
        { replace: true }
      );
    }
  }, [location.hash, location.pathname, navigate, searchParams, setSearchParams]);

  const toggleAiPanel = useCallback(() => {
    if (aiPanelOpen) {
      closeAiPanel();
    } else {
      openAiPanel(isCompactViewport ? 'drawer' : null);
    }
  }, [aiPanelOpen, closeAiPanel, isCompactViewport, openAiPanel]);

  const startAiResize = useCallback(
    (startX: number) => {
      const startWidth = effectiveAiWidth;
      const onMove = (ev: MouseEvent) => {
        const delta = startX - ev.clientX;
        const clamped = Math.max(
          AI_PANEL_MIN_WIDTH,
          Math.min(maxAiPanelWidth, startWidth + delta)
        );
        setAiPanelWidth(clamped);
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [effectiveAiWidth, maxAiPanelWidth]
  );

  const handleAiResizeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setAiPanelWidth((prev) =>
          Math.min(maxAiPanelWidth, Math.max(AI_PANEL_MIN_WIDTH, prev + AI_RESIZE_STEP_PX))
        );
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setAiPanelWidth((prev) =>
          Math.max(AI_PANEL_MIN_WIDTH, Math.min(maxAiPanelWidth, prev - AI_RESIZE_STEP_PX))
        );
      } else if (e.key === 'Home') {
        e.preventDefault();
        setAiPanelWidth(AI_PANEL_MIN_WIDTH);
      } else if (e.key === 'End') {
        e.preventDefault();
        setAiPanelWidth(maxAiPanelWidth);
      }
    },
    [maxAiPanelWidth]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => {
      const nextWidth = window.innerWidth;
      const prevWidth = prevViewportWidthRef.current;
      prevViewportWidthRef.current = nextWidth;
      setViewportWidth(nextWidth);
      if (prevWidth >= AI_DRAWER_BREAKPOINT && nextWidth < AI_DRAWER_BREAKPOINT) {
        setSidebarOpen(false);
        setAiPanelOpen(false);
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (!isCompactViewport || !sidebarOpen) return;
    const handleLeftDrawerEsc = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setSidebarOpen(false);
      }
    };
    document.addEventListener('keydown', handleLeftDrawerEsc);
    return () => document.removeEventListener('keydown', handleLeftDrawerEsc);
  }, [isCompactViewport, sidebarOpen]);

  useEffect(() => {
    const handleFocusIn = (e: FocusEvent) => {
      const panelEl = aiPanelRef.current;
      if (!panelEl) return;
      aiPanelHadFocusRef.current = panelEl.contains(e.target as Node);
    };
    document.addEventListener('focusin', handleFocusIn);
    return () => document.removeEventListener('focusin', handleFocusIn);
  }, []);

  useEffect(() => {
    if (projectQuery.isLoading) return;
    const wasOpen = prevAiOpenRef.current;
    prevAiOpenRef.current = aiPanelOpen;

    if (aiPanelOpen && (!wasOpen || openAiFocusTargetRef.current !== null)) {
      const mode = openAiFocusTargetRef.current;
      openAiFocusTargetRef.current = null;
      if (isCompactViewport || mode === 'drawer') {
        aiCloseButtonRef.current?.focus();
      } else if (mode === 'shortcut') {
        const promptEl = aiPanelRef.current?.querySelector<HTMLInputElement>(
          'input[aria-label="Ask AI coding assistant"]'
        );
        if (promptEl && !promptEl.disabled) {
          promptEl.focus();
        } else {
          aiCloseButtonRef.current?.focus();
        }
      }
      return;
    }

    if (wasOpen && !aiPanelOpen) {
      if (isCompactViewport || aiPanelHadFocusRef.current) {
        aiPanelHadFocusRef.current = false;
        aiToggleButtonRef.current?.focus();
      }
    }
  }, [aiPanelOpen, isCompactViewport, projectQuery.isLoading]);

  useEffect(() => {
    if (!isCompactViewport || !aiPanelOpen) return;
    const handleDrawerKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAiPanel();
        return;
      }
      if (e.key === 'Tab' && aiPanelRef.current) {
        const focusables = getFocusableElements(aiPanelRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !aiPanelRef.current.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', handleDrawerKeyDown);
    return () => document.removeEventListener('keydown', handleDrawerKeyDown);
  }, [aiPanelOpen, closeAiPanel, isCompactViewport]);

  const [explorerFocused, setExplorerFocused] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [createFileTrigger, setCreateFileTrigger] = useState(0);
  const [createFolderTrigger, setCreateFolderTrigger] = useState(0);
  const [renameTrigger, setRenameTrigger] = useState(0);
  const [deleteTrigger, setDeleteTrigger] = useState(0);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [editorSelection, setEditorSelection] = useState<{
    fileId: string;
    startLine: number;
    endLine: number;
    text: string;
  } | null>(null);
  const editorActionsRef = useRef<{
    applyContent: (fileId: string, nextContent: string) => boolean;
    insertAtCursor: (fileId: string, text: string) => boolean;
    undo: (fileId: string) => boolean;
    getCurrentLine: () => number | null;
    revealLine: (fileId: string, lineNumber: number) => boolean;
  } | null>(null);
  const breakpointDebounceRef = useRef<Record<string, number>>({});
  useEffect(() => {
    const timers = breakpointDebounceRef.current;
    return () => {
      for (const id of Object.values(timers)) {
        window.clearTimeout(id);
      }
    };
  }, []);
  const [compactViewportNoticeDismissed] = useState(false);
  void compactViewportNoticeDismissed;

  const saveTimersRef = useRef<Record<string, number>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const loadedContentsRef = useRef(loadedContents);
  loadedContentsRef.current = loadedContents;
  const saveStatesRef = useRef(saveStates);
  saveStatesRef.current = saveStates;
  const docRevRef = useRef<Record<string, number>>({});
  const savedRevRef = useRef<Record<string, number>>({});
  const saveSeqRef = useRef<Record<string, number>>({});
  const clientSessionIdRef = useRef(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `sess-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );

  const activeFileDetailQuery = useFileDetailQuery(projectId, activeFileId);
  const breakpointsQuery = useBreakpointsQuery(projectId, activeFileId, featureFlags.debug);
  const debugMutations = useDebugMutations(projectId);
  const [debugChoiceReason, setDebugChoiceReason] = useState<DebugUnsafeChoiceReason>(null);

  useEffect(() => {
    setOpenTabIds([]);
    setActiveFileId(null);
    setDrafts({});
    setLoadedContents({});
    setSaveStates({});
    setYjsManagedDocIds([]);
    setLatestExecution(null);
    setLatestFallback(null);
    setRemoteRunner(null);
    setStdin('');
    setSelectedNodeId(null);
    setEditingTitle(false);
    docRevRef.current = {};
    savedRevRef.current = {};
    saveSeqRef.current = {};
    Object.values(saveTimersRef.current).forEach((id) => window.clearTimeout(id));
    saveTimersRef.current = {};
  }, [projectId]);

  const treeNodes = useMemo<FileNode[]>(() => {
    if (!treeQuery.data?.nodes) return [];
    return treeQuery.data.nodes.map((n) => ({
      id: n.id,
      parentId: n.parentId,
      type: n.type,
      name: n.name,
      language: (n.language as SupportedLanguage | undefined) ?? undefined,
      content: drafts[n.id] ?? loadedContents[n.id],
      updatedAt: n.updatedAt ?? new Date().toISOString(),
    }));
  }, [treeQuery.data?.nodes, drafts, loadedContents]);

  useEffect(() => {
    if (openTabIds.length === 0 && treeNodes.length > 0 && !activeFileId) {
      const deepFileId = searchParams.get('file');
      const requestedFile = deepFileId
        ? treeNodes.find((n) => n.id === deepFileId && n.type === 'file')
        : null;
      const sortedRoot = getSortedChildren(treeNodes, null);
      const firstFile =
        requestedFile ??
        sortedRoot.find((n) => n.type === 'file') ??
        treeNodes.find((n) => n.type === 'file');
      if (firstFile) {
        setOpenTabIds([firstFile.id]);
        setActiveFileId(firstFile.id);
      }
    }
  }, [treeNodes, openTabIds.length, activeFileId, searchParams]);

  // Respond cleanly to URL deep-link hash/query changes (#history, ?file=..., ?panel=..., ?ai=1)
  useEffect(() => {
    const deepFile = searchParams.get('file');
    if (deepFile && treeNodes.some((n) => n.id === deepFile && n.type === 'file')) {
      setOpenTabIds((prev) => (prev.includes(deepFile) ? prev : [...prev, deepFile]));
      setActiveFileId((prev) => (prev === deepFile ? prev : deepFile));
    }
    const deepAiFlag = searchParams.get('ai');
    const deepVoiceFlag = searchParams.get('voice');
    const deepPanel = searchParams.get('panel') || (location.hash ? location.hash.replace('#', '') : '');
    const deepKey = `${deepPanel}|${deepAiFlag || ''}|${deepVoiceFlag || ''}`;
    if (deepKey !== lastHandledDeepPanelRef.current) {
      lastHandledDeepPanelRef.current = deepKey;
      const wantsAiPanel =
        (deepPanel === 'ai' || deepAiFlag === '1' || deepAiFlag === 'true') &&
        featureFlags.aiAssistant;
      const wantsVoiceFocus =
        (deepPanel === 'voice' || deepVoiceFlag === '1' || deepVoiceFlag === 'true') &&
        featureFlags.voice;
      if (
        deepPanel === 'explorer' ||
        (deepPanel === 'git' && featureFlags.git) ||
        (deepPanel === 'debug' && featureFlags.debug) ||
        (deepPanel === 'env' && featureFlags.environment)
      ) {
        setMountedSidePanels((prev) => (prev[deepPanel] ? prev : { ...prev, [deepPanel]: true }));
        setActiveSidePanel(deepPanel);
        if (!isCompactViewport || !wantsAiPanel) {
          setSidebarOpen(true);
        }
      }
      if (wantsAiPanel) {
        openAiPanel(isCompactViewport ? 'drawer' : null);
      }
      if (wantsVoiceFocus) {
        setVoiceHighlighted(true);
        setVoiceFocusTrigger((n) => n + 1);
      }
    }
    const deepTab =
      searchParams.get('tab') ||
      (location.hash === '#history'
        ? 'history'
        : location.hash === '#terminal'
          ? 'terminal'
          : location.hash === '#debug-console'
            ? 'debug-console'
            : '');
    if (deepTab !== lastHandledDeepTabRef.current) {
      lastHandledDeepTabRef.current = deepTab || null;
      if (deepTab === 'history') {
        setBottomPanelVisible(true);
        setBottomTab('history');
      } else if (deepTab === 'terminal') {
        setBottomPanelVisible(true);
        setBottomTab('terminal');
      } else if (deepTab === 'debug-console' && featureFlags.debug) {
        setBottomPanelVisible(true);
        setBottomTab('debug-console');
      }
    }
  }, [isCompactViewport, location.hash, openAiPanel, searchParams, treeNodes]);

  // Sync active file into ?file= deep link without spamming history stack
  useEffect(() => {
    if (!activeFileId) return;
    if (searchParams.get('file') === activeFileId) return;
    const next = new URLSearchParams(searchParams);
    next.set('file', activeFileId);
    setSearchParams(next, { replace: true });
  }, [activeFileId, searchParams, setSearchParams]);

  useEffect(() => {
    if (!treeQuery.data?.nodes) return;
    const validIds = new Set(treeQuery.data.nodes.map((n) => n.id));
    setOpenTabIds((prev) => {
      const filtered = prev.filter((id) => validIds.has(id));
      if (filtered.length !== prev.length) {
        if (activeFileId && !validIds.has(activeFileId)) {
          setActiveFileId(filtered[0] ?? null);
        }
        return filtered;
      }
      return prev;
    });
  }, [treeQuery.data?.nodes, activeFileId]);

  const role = projectQuery.data?.myRole ?? 'viewer';
  const perms = usePermissions(role);
  const permsRef = useRef(perms);
  permsRef.current = perms;
  const projectName = projectQuery.data?.project.name ?? '';
  const languages = languagesQuery.data?.languages ?? [];

  const gitRepoQuery = useGitRepoQuery(projectId, Boolean(projectQuery.data) && !accessRevoked);
  const gitInitialized = Boolean(gitRepoQuery.data?.initialized);
  const gitStatusQuery = useGitStatusQuery(projectId, gitInitialized);
  const gitInitializedRef = useRef(gitInitialized);
  gitInitializedRef.current = gitInitialized;

  const realtime = useRealtimeWorkspace({
    projectId,
    activeFileId,
    enabled: Boolean(projectQuery.data) && !accessRevoked,
    canEditCode: perms.canEditCode,
    onRoleChanged: (nextRole) => {
      pushToast(`Workspace role updated to ${nextRole}`, 'info');
    },
    onAccessRevoked: () => {
      setAccessRevoked(true);
    },
    onFileDeleted: (deletedFileId) => {
      const timer = saveTimersRef.current[deletedFileId];
      if (timer) {
        window.clearTimeout(timer);
        delete saveTimersRef.current[deletedFileId];
      }
      setYjsManagedDocIds((prev) => prev.filter((id) => id !== deletedFileId));
      setDrafts((prev) => {
        if (!(deletedFileId in prev)) return prev;
        const next = { ...prev };
        delete next[deletedFileId];
        return next;
      });
      setLoadedContents((prev) => {
        if (!(deletedFileId in prev)) return prev;
        const next = { ...prev };
        delete next[deletedFileId];
        return next;
      });
      setSaveStates((prev) => {
        if (!(deletedFileId in prev)) return prev;
        const next = { ...prev };
        delete next[deletedFileId];
        return next;
      });
      setOpenTabIds((prev) => {
        const next = prev.filter((id) => id !== deletedFileId);
        if (activeFileId === deletedFileId) {
          setActiveFileId(next[0] ?? null);
        }
        return next;
      });
      pushToast('An open file was deleted', 'info');
    },
    onYjsContentChange: (fid, content, origin) => {
      if (origin === 'sync') {
        const currentRev = docRevRef.current[fid] ?? 0;
        const savedRev = savedRevRef.current[fid] ?? 0;
        if (currentRev === savedRev) {
          setLoadedContents((prev) => ({ ...prev, [fid]: content }));
          setDrafts((prev) => ({ ...prev, [fid]: content }));
          setSaveStates((prev) => ({ ...prev, [fid]: 'saved' }));
        } else {
          docRevRef.current[fid] = currentRev + 1;
          setDrafts((prev) => ({ ...prev, [fid]: content }));
          setSaveStates((prev) => ({ ...prev, [fid]: 'dirty' }));
        }
        return;
      }

      if (origin === 'remote') {
        docRevRef.current[fid] = (docRevRef.current[fid] ?? 0) + 1;
        setDrafts((prev) => ({ ...prev, [fid]: content }));
        setSaveStates((prev) => ({
          ...prev,
          [fid]: prev[fid] === 'error' ? 'saving' : prev[fid] ?? 'saving',
        }));
        return;
      }

      // Local edit (typing or AI apply) inside Y.Doc
      docRevRef.current[fid] = (docRevRef.current[fid] ?? 0) + 1;
      setDrafts((prev) => ({ ...prev, [fid]: content }));
      setSaveStates((prev) => ({ ...prev, [fid]: 'dirty' }));
      if (navigator.onLine === false) {
        realtime.recordOfflineEdit();
      }
    },
    onFileSaved: ({ fileId: fid }) => {
      const liveText = realtime.yjsManager.getContent(fid);
      if (liveText !== null) {
        setLoadedContents((prev) => ({ ...prev, [fid]: liveText }));
        qc.setQueryData(queryKeys.file(projectId, fid), (old: unknown) => {
          if (!old || typeof old !== 'object' || !('file' in old)) return old;
          const prev = old as { file: Record<string, unknown> };
          return {
            file: {
              ...prev.file,
              content: liveText,
              updatedAt: new Date().toISOString(),
            },
          };
        });
      }
      savedRevRef.current[fid] = docRevRef.current[fid] ?? 0;
      setSaveStates((prev) => ({ ...prev, [fid]: 'saved' }));
      void qc.invalidateQueries({ queryKey: queryKeys.file(projectId, fid) });
      realtime.clearOfflineEdits();
      if (gitInitializedRef.current) {
        void qc.invalidateQueries({ queryKey: queryKeys.gitStatus(projectId) });
      }
    },
    onProjectRenamed: (nextName) => {
      pushToast(`Project renamed to "${nextName}"`, 'info');
    },
    onProjectDeleted: () => {
      pushToast('This project was deleted', 'info');
      navigate('/dashboard', { replace: true });
    },
    onExecutionStarted: (payload) => {
      if (payload.userId !== user?.id) {
        const who = payload.userName || 'Collaborator';
        const what = payload.fileName || 'a file';
        setRemoteRunner({ userName: who, fileName: what });
        pushToast(`${who} is running ${what}…`, 'info');
      }
    },
    onExecutionFinished: (payload) => {
      setRemoteRunner(null);
      if (payload?.execution) {
        setLatestExecution(payload.execution);
        setLatestFallback(payload.fallback ?? null);
      }
    },
  });

  useEffect(() => {
    const file = activeFileDetailQuery.data?.file;
    if (!file) return;
    const isStale = isStaleFileHydration({
      hasActiveYjsDoc: Boolean(realtime.yjsManager.getDocIfLoaded(file.id)),
      saveState: saveStatesRef.current[file.id],
      hasLocalDraft: draftsRef.current[file.id] !== undefined,
    });
    if (isStale) return;
    setLoadedContents((prev) => ({
      ...prev,
      [file.id]: file.content,
    }));
  }, [activeFileDetailQuery.data?.file, realtime.yjsManager]);

  const activeDebugFileMeta = useMemo(() => {
    if (!activeFileId) return null;
    const node = treeNodes.find((n) => n.id === activeFileId && n.type === 'file');
    if (!node) return null;
    return {
      id: node.id,
      name: node.name,
      language: node.language ?? 'text',
    };
  }, [activeFileId, treeNodes]);

  const debugSession = useDebugSession({
    projectId,
    activeFile: activeDebugFileMeta,
    breakpoints: breakpointsQuery.data?.breakpoints ?? [],
    permissions: perms,
    socket: realtime.socketRef.current,
    socketConnected: realtime.connectionState === 'connected',
    connectionState: realtime.connectionState,
    enabled: Boolean(projectQuery.data) && !accessRevoked && featureFlags.debug,
  });

  const yjsManagedFileIds = useMemo(() => {
    const set = new Set<string>(yjsManagedDocIds);
    if (activeFileId && realtime.syncedFileIds.has(activeFileId)) {
      set.add(activeFileId);
    }
    return set;
  }, [yjsManagedDocIds, realtime.syncedFileIds, activeFileId]);

  const onlineParticipants = useMemo(() => {
    if (realtime.participants.length > 0) return realtime.participants;
    if (realtime.connectionState === 'connected' && user) {
      return [
        {
          userId: user.id,
          name: user.name,
          email: user.email,
          avatarColor: user.avatarColor,
          role,
          activeFileId,
        },
      ];
    }
    return [];
  }, [activeFileId, realtime.connectionState, realtime.participants, role, user]);

  useEffect(() => {
    if (!onlineRosterOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (onlineRosterRef.current && !onlineRosterRef.current.contains(e.target as Node)) {
        setOnlineRosterOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOnlineRosterOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onlineRosterOpen]);

  const activeFileSynced = Boolean(activeFileId && realtime.syncedFileIds.has(activeFileId));
  const onlineUserIds = onlineParticipants.map((participant) => participant.userId);
  const fileUserIds = activeFileId
    ? onlineParticipants
        .filter((participant) => participant.activeFileId === activeFileId)
        .map((participant) => participant.userId)
    : [];
  const collaboratorsInFile = activeFileId
    ? onlineParticipants
        .filter((participant) => participant.userId !== user?.id && participant.activeFileId === activeFileId)
        .map((participant) => ({
          userId: participant.userId,
          name: participant.name,
          color: getCollaboratorColor(participant.userId, fileUserIds),
        }))
    : [];

  const handleModelAttached = useCallback(
    ({ editor, model, fileId }: MonacoModelBindingContext) => {
      const hasDoc = Boolean(realtime.yjsManager.getDocIfLoaded(fileId));
      const readyForLiveAttach = activeFileSynced || hasDoc;
      if (!readyForLiveAttach || !user) {
        return;
      }
      realtime.yjsManager.getOrCreateDoc(
        fileId,
        { id: user.id, name: user.name },
        (fid, update) => {
          const socket = realtime.socketRef.current;
          if (socket?.connected && permsRef.current.canEditCode) {
            socket.emit('yjs:update', { projectId, fileId: fid, update: Array.from(update) });
          } else if (!socket?.connected && permsRef.current.canEditCode) {
            realtime.recordOfflineEdit();
          }
        },
        (fid, awarenessUpdate) => {
          const socket = realtime.socketRef.current;
          if (socket?.connected) {
            socket.emit('awareness:update', {
              projectId,
              fileId: fid,
              update: Array.from(awarenessUpdate),
            });
          }
        }
      );
      setYjsManagedDocIds((prev) => (prev.includes(fileId) ? prev : [...prev, fileId]));
      return realtime.yjsManager.attachMonaco(fileId, editor, model);
    },
    [
      activeFileSynced,
      projectId,
      realtime.yjsManager,
      realtime.recordOfflineEdit,
      realtime.socketRef,
      user?.id,
      user?.name,
    ]
  );

  const openFile = useCallback((fileId: string) => {
    setOpenTabIds((prev) => (prev.includes(fileId) ? prev : [...prev, fileId]));
    setActiveFileId(fileId);
  }, []);

  const closeTab = useCallback(
    (fileId: string, options?: { discard?: boolean }) => {
      const timer = saveTimersRef.current[fileId];
      if (timer) {
        window.clearTimeout(timer);
        delete saveTimersRef.current[fileId];
      }
      realtime.yjsManager.destroyFile(fileId);
      setYjsManagedDocIds((prev) => prev.filter((id) => id !== fileId));

      const shouldClearCachedFile =
        Boolean(options?.discard) || saveStatesRef.current[fileId] !== 'dirty';

      if (shouldClearCachedFile) {
        delete docRevRef.current[fileId];
        delete savedRevRef.current[fileId];
        setDrafts((prev) => {
          if (!(fileId in prev)) return prev;
          const next = { ...prev };
          delete next[fileId];
          return next;
        });
        setLoadedContents((prev) => {
          if (!(fileId in prev)) return prev;
          const next = { ...prev };
          delete next[fileId];
          return next;
        });
        setSaveStates((prev) => {
          if (!(fileId in prev)) return prev;
          const next = { ...prev };
          delete next[fileId];
          return next;
        });
        qc.removeQueries({ queryKey: queryKeys.file(projectId, fileId) });
      }

      setOpenTabIds((prev) => {
        const idx = prev.indexOf(fileId);
        const next = prev.filter((id) => id !== fileId);
        if (activeFileId === fileId) {
          setActiveFileId(next[Math.max(0, idx - 1)] ?? null);
        }
        return next;
      });
    },
    [activeFileId, realtime.yjsManager]
  );

  const saveFileNow = useCallback(
    async (fileId: string): Promise<boolean> => {
      if (!perms.canEditCode) return false;
      const content = resolveCurrentDocumentContent({
        fileId,
        yjsContent: realtime.yjsManager.getContent(fileId),
        drafts: draftsRef.current,
        loadedContents: loadedContentsRef.current,
      });

      const timer = saveTimersRef.current[fileId];
      if (timer) {
        window.clearTimeout(timer);
        delete saveTimersRef.current[fileId];
      }

      const seq = (saveSeqRef.current[fileId] ?? 0) + 1;
      saveSeqRef.current[fileId] = seq;
      const snapshotDocRev = docRevRef.current[fileId] ?? 0;

      setSaveStates((prev) => ({ ...prev, [fileId]: 'saving' }));
      try {
        await nodeMutations.updateContent.mutateAsync({
          fileId,
          content,
          clientSeq: seq,
          clientSessionId: clientSessionIdRef.current,
        });
        const completion = resolveSaveCompletion({
          saveSeq: seq,
          latestSaveSeq: saveSeqRef.current[fileId] ?? seq,
          snapshotDocRev,
          currentDocRev: docRevRef.current[fileId] ?? snapshotDocRev,
        });
        if (!completion.accept) return true;

        setLoadedContents((prev) => ({ ...prev, [fileId]: content }));
        if (completion.nextSaveState === 'saved') {
          savedRevRef.current[fileId] = snapshotDocRev;
          realtime.clearOfflineEdits();
        }
        setSaveStates((prev) => ({ ...prev, [fileId]: completion.nextSaveState! }));
        if (gitInitializedRef.current) {
          void qc.invalidateQueries({ queryKey: queryKeys.gitStatus(projectId) });
        }
        return true;
      } catch (err) {
        if (!shouldAcceptSaveFailure({ saveSeq: seq, latestSaveSeq: saveSeqRef.current[fileId] ?? seq })) {
          return false;
        }
        setSaveStates((prev) => ({ ...prev, [fileId]: 'error' }));
        if (!navigator.onLine) {
          realtime.recordOfflineEdit();
        }
        const msg = err instanceof ApiClientError ? err.userMessage : 'Could not save file.';
        pushToast('Save failed', 'error', msg);
        return false;
      }
    },
    [nodeMutations.updateContent, perms.canEditCode, projectId, pushToast, qc, realtime]
  );

  const handleContentEdit = useCallback(
    (fileId: string, nextContent: string) => {
      if (!perms.canEditCode) return;
      docRevRef.current[fileId] = (docRevRef.current[fileId] ?? 0) + 1;
      setDrafts((prev) => ({ ...prev, [fileId]: nextContent }));
      setSaveStates((prev) => ({ ...prev, [fileId]: 'dirty' }));
      if (!navigator.onLine) {
        realtime.recordOfflineEdit();
      }

      const existing = saveTimersRef.current[fileId];
      if (existing) window.clearTimeout(existing);

      saveTimersRef.current[fileId] = window.setTimeout(() => {
        void saveFileNow(fileId);
      }, 900);
    },
    [perms.canEditCode, realtime, saveFileNow]
  );

  const activeNode = useMemo(
    () => treeNodes.find((n) => n.id === activeFileId && n.type === 'file') ?? null,
    [treeNodes, activeFileId]
  );

  const activeLanguageMode = useMemo(() => {
    if (!activeNode?.language) return 'none';
    const reg = languages.find((l) => l.key === activeNode.language);
    if (reg) return reg.mode;
    if (activeNode.language === 'html') return 'preview';
    if (activeNode.language === 'css' || activeNode.language === 'text') return 'none';
    return 'run';
  }, [activeNode?.language, languages]);

  const activeLanguageDebuggable = useMemo(() => {
    if (!activeNode?.language) return false;
    const reg = languages.find((l) => l.key === activeNode.language);
    if (reg && typeof reg.debug === 'boolean') return reg.debug;
    return activeLanguageMode === 'run';
  }, [activeLanguageMode, activeNode?.language, languages]);

  const topBarDebugState = useMemo(
    () =>
      resolveTopBarDebugState({
        featureEnabled: featureFlags.debug,
        canDebug: perms.canDebug,
        permissionDenialReason: perms.denialReason('debug'),
        activeFile: activeDebugFileMeta,
        activeLanguageDebuggable,
        activeFileSaveState: activeFileId ? saveStates[activeFileId] : undefined,
        debugSession,
      }),
    [
      activeDebugFileMeta,
      activeFileId,
      activeLanguageDebuggable,
      debugSession,
      perms,
      saveStates,
    ]
  );

  const handleDebugControlAction = useCallback(() => {
    if (!featureFlags.debug) return;
    if (topBarDebugState.hasActiveSession) {
      openLeftPanel('debug');
      return;
    }
    if (!perms.canDebug) {
      pushToast('Debug restricted', 'error', perms.denialReason('debug'));
      return;
    }
    if (!activeDebugFileMeta) {
      pushToast('No file selected', 'info', 'Open a debuggable file first.');
      return;
    }
    if (!activeLanguageDebuggable) {
      pushToast(
        'Not debuggable',
        'info',
        `${activeDebugFileMeta.name} (${activeDebugFileMeta.language}) cannot be debugged directly.`
      );
      return;
    }
    openLeftPanel('debug');
    if (topBarDebugState.unsafeChoiceReason) {
      setDebugChoiceReason(topBarDebugState.unsafeChoiceReason);
      return;
    }
    void debugSession.handleStart();
  }, [
    activeDebugFileMeta,
    activeLanguageDebuggable,
    debugSession,
    openLeftPanel,
    perms,
    pushToast,
    topBarDebugState.hasActiveSession,
    topBarDebugState.unsafeChoiceReason,
  ]);

  const handleRunActiveFile = useCallback(async () => {
    if (!perms.canRunCode) {
      pushToast('Execution blocked', 'error', perms.denialReason('runCode'));
      return;
    }
    if (!activeNode) {
      pushToast('No file selected', 'info', 'Open a file first to run it.');
      return;
    }
    if (activeLanguageMode === 'preview') {
      pushToast('HTML Preview active', 'info', 'HTML files render live in the preview pane.');
      return;
    }
    if (activeLanguageMode === 'none') {
      pushToast(
        'Not executable directly',
        'info',
        `${activeNode.name} (${activeNode.language}) is a non-executable asset.`
      );
      return;
    }

    setBottomPanelVisible(true);
    setBottomTab('output');
    const content = resolveCurrentDocumentContent({
      fileId: activeNode.id,
      yjsContent: realtime.yjsManager.getContent(activeNode.id),
      drafts: draftsRef.current,
      loadedContents,
    });

    try {
      const res = await runFileMutation.mutateAsync({
        fileId: activeNode.id,
        stdin,
        content,
      });
      setRemoteRunner(null);
      setLatestExecution(res.execution);
      setLatestFallback(res.fallback ?? null);
      pushToast(
        res.execution.status === 'success'
          ? `Executed ${activeNode.name}`
          : `Execution finished (${res.execution.status})`,
        res.execution.status === 'success' ? 'success' : 'error'
      );
    } catch (err) {
      setLatestFallback(null);
      const msg = err instanceof ApiClientError ? err.userMessage : 'Execution failed.';
      pushToast('Execution failed', 'error', msg);
    }
  }, [
    activeLanguageMode,
    activeNode,
    loadedContents,
    perms,
    pushToast,
    realtime.yjsManager,
    runFileMutation,
    stdin,
  ]);

  const activeBreakpointLines = useMemo(
    () => (breakpointsQuery.data?.breakpoints ?? []).map((b) => b.line),
    [breakpointsQuery.data?.breakpoints]
  );

  const handleToggleBreakpoint = useCallback(
    async (fileId: string, line: number) => {
      if (!perms.canDebug) {
        pushToast('Breakpoint blocked', 'info', perms.denialReason('debug'));
        return;
      }
      const current = breakpointsQuery.data?.breakpoints ?? [];
      const exists = current.some((bp) => bp.line === line);
      const next = exists
        ? current.filter((bp) => bp.line !== line)
        : [
            ...current,
            { line, condition: null, logMessage: null, enabled: true, verified: true },
          ].sort((a, b) => a.line - b.line);

      if (breakpointDebounceRef.current[fileId]) {
        window.clearTimeout(breakpointDebounceRef.current[fileId]);
      }

      breakpointDebounceRef.current[fileId] = window.setTimeout(() => {
        delete breakpointDebounceRef.current[fileId];
        void debugMutations.replaceBreakpoints
          .mutateAsync({
            fileId,
            breakpoints: next,
          })
          .catch((err) => {
            const msg =
              err instanceof ApiClientError ? err.userMessage : 'Could not update breakpoints.';
            pushToast('Breakpoint error', 'error', msg);
          });
      }, 300);
    },
    [breakpointsQuery.data?.breakpoints, debugMutations.replaceBreakpoints, perms, pushToast]
  );

  const handleFocusDebugLine = useCallback(
    (fileName: string, line: number) => {
      const targetNode = treeNodes.find((n) => n.type === 'file' && n.name === fileName);
      const targetId = targetNode?.id ?? activeFileId;
      if (!targetId) return;
      if (targetId !== activeFileId) {
        openFile(targetId);
      }
      window.setTimeout(() => {
        editorActionsRef.current?.revealLine(targetId, line);
      }, 40);
    },
    [activeFileId, treeNodes, openFile]
  );

  const handleUpdateBreakpoints = useCallback(
    async (fileId: string, nextBreakpoints: Array<{ line: number; condition?: string | null; logMessage?: string | null; enabled?: boolean }>) => {
      if (!perms.canDebug) return;
      try {
        await debugMutations.replaceBreakpoints.mutateAsync({
          fileId,
          breakpoints: nextBreakpoints,
        });
      } catch (err) {
        const msg =
          err instanceof ApiClientError ? err.userMessage : 'Could not update breakpoints.';
        pushToast('Breakpoint error', 'error', msg);
      }
    },
    [debugMutations.replaceBreakpoints, perms, pushToast]
  );

  useEffect(() => {
    const platform = detectPlatform();
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inTextInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT';
      const inMonaco =
        typeof target?.closest === 'function' ? Boolean(target.closest('.monaco-editor')) : false;

      const action = matchWorkspaceShortcut(e, platform, {
        inExplorer: explorerFocused,
        inTextInput: inTextInput && !inMonaco,
      });

      if (!action) return;

      switch (action) {
        case 'command-palette':
          e.preventDefault();
          setCommandPaletteOpen((prev) => !prev);
          break;
        case 'save-file':
          e.preventDefault();
          if (activeFileId && perms.canEditCode) {
            void saveFileNow(activeFileId);
          }
          break;
        case 'toggle-sidebar':
          e.preventDefault();
          toggleLeftPanel();
          break;
        case 'toggle-terminal':
          e.preventDefault();
          setBottomPanelVisible((prev) => !prev || bottomTab !== 'terminal');
          setBottomTab('terminal');
          break;
        case 'new-file':
          if (perms.canManageFiles) {
            e.preventDefault();
            setCreateFileTrigger((n) => n + 1);
          }
          break;
        case 'new-folder':
          if (perms.canManageFiles) {
            e.preventDefault();
            setCreateFolderTrigger((n) => n + 1);
          }
          break;
        case 'rename-node':
          if (perms.canManageFiles) {
            e.preventDefault();
            setRenameTrigger((n) => n + 1);
          }
          break;
        case 'delete-node':
          if (perms.canManageFiles) {
            e.preventDefault();
            setDeleteTrigger((n) => n + 1);
          }
          break;
        case 'run-file':
          e.preventDefault();
          void handleRunActiveFile();
          break;
        case 'panel-explorer':
          e.preventDefault();
          openLeftPanel('explorer');
          break;
        case 'panel-git':
          if (featureFlags.git) {
            e.preventDefault();
            openLeftPanel('git');
          }
          break;
        case 'panel-debug':
          if (featureFlags.debug) {
            e.preventDefault();
            openLeftPanel('debug');
          }
          break;
        case 'panel-ai':
          if (featureFlags.aiAssistant) {
            e.preventDefault();
            if (aiPanelOpen) {
              closeAiPanel();
            } else {
              openAiPanel(isCompactViewport ? 'drawer' : 'shortcut');
            }
          }
          break;
        case 'toggle-history':
          e.preventDefault();
          setBottomPanelVisible((prev) => !prev || bottomTab !== 'history');
          setBottomTab('history');
          break;
        case 'toggle-debug-console':
          if (featureFlags.debug) {
            e.preventDefault();
            setBottomPanelVisible((prev) => !prev || bottomTab !== 'debug-console');
            setBottomTab('debug-console');
          }
          break;
        case 'debug-toggle-breakpoint': {
          e.preventDefault();
          const line = editorActionsRef.current?.getCurrentLine();
          if (activeFileId && line) {
            void handleToggleBreakpoint(activeFileId, line);
          }
          break;
        }
        case 'debug-continue':
        case 'debug-stop':
        case 'debug-step-over':
        case 'debug-step-into':
        case 'debug-step-out': {
          e.preventDefault();
          if (!featureFlags.debug || !perms.canDebug) break;
          if (action === 'debug-continue' && !topBarDebugState.hasActiveSession) {
            handleDebugControlAction();
            break;
          }
          if (!topBarDebugState.hasActiveSession) break;
          if (action === 'debug-stop') {
            void debugSession.handleStop();
            break;
          }
          const cmd =
            action === 'debug-continue'
              ? 'continue'
              : action === 'debug-step-over'
                ? 'next'
                : action === 'debug-step-into'
                  ? 'stepIn'
                  : 'stepOut';
          const label =
            action === 'debug-continue'
              ? 'Continue'
              : action === 'debug-step-over'
                ? 'Step Over'
                : action === 'debug-step-into'
                  ? 'Step Into'
                  : 'Step Out';
          debugSession.handleDapCommand(label, cmd);
          break;
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeFileId,
    aiPanelOpen,
    bottomTab,
    closeAiPanel,
    debugSession,
    explorerFocused,
    handleDebugControlAction,
    handleRunActiveFile,
    handleToggleBreakpoint,
    isCompactViewport,
    openAiPanel,
    openLeftPanel,
    perms.canDebug,
    perms.canEditCode,
    perms.canManageFiles,
    saveFileNow,
    setCommandPaletteOpen,
    toggleLeftPanel,
    topBarDebugState.hasActiveSession,
  ]);

  const treePathToNodeId = useMemo(() => {
    const map: Record<string, string> = {};
    for (const node of treeNodes) {
      if (node.type === 'file') {
        map[getNodePath(treeNodes, node.id)] = node.id;
      }
    }
    return map;
  }, [treeNodes]);

  const previewAssetFiles = useMemo(() => {
    const out: Record<string, string | undefined> = {};
    for (const [nodePath, fid] of Object.entries(treePathToNodeId)) {
      const content = resolveCurrentDocumentContent({
        fileId: fid,
        yjsContent: realtime.yjsManager.getContent(fid),
        drafts,
        loadedContents,
      });
      if (drafts[fid] !== undefined || loadedContents[fid] !== undefined || realtime.yjsManager.getContent(fid) !== null) {
        out[nodePath] = content;
      }
    }
    return out;
  }, [drafts, loadedContents, realtime.yjsManager, treePathToNodeId]);

  useEffect(() => {
    if (!projectId || !activeNode || activeNode.language !== 'html') return;
    const htmlText = resolveCurrentDocumentContent({
      fileId: activeNode.id,
      yjsContent: realtime.yjsManager.getContent(activeNode.id),
      drafts: draftsRef.current,
      loadedContents: loadedContentsRef.current,
    });
    const activePath = getNodePath(treeNodes, activeNode.id);
    const refs = extractHtmlAssetRefs(htmlText, activePath);
    let cancelled = false;
    for (const refPath of refs) {
      const targetId = treePathToNodeId[refPath];
      if (!targetId) continue;
      if (
        draftsRef.current[targetId] !== undefined ||
        loadedContentsRef.current[targetId] !== undefined
      ) {
        continue;
      }
      void nodesApi
        .getFile(projectId, targetId)
        .then((res) => {
          if (!cancelled && res?.file) {
            setLoadedContents((prev) =>
              prev[targetId] !== undefined ? prev : { ...prev, [targetId]: res.file.content }
            );
          }
        })
        .catch(() => { });
    }
    return () => {
      cancelled = true;
    };
  }, [activeNode, projectId, realtime.yjsManager, treeNodes, treePathToNodeId]);

  if (projectQuery.isLoading) {
    return (
      <div className="min-h-screen bg-[var(--surface-canvas)] flex items-center justify-center p-6">
        <GlassPanel className="w-full max-w-[400px] p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <BrandLogo size={20} />
            <span className="text-[14px] font-semibold text-[var(--text-primary)]">
              Loading workspace…
            </span>
          </div>
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </GlassPanel>
      </div>
    );
  }

  if (accessRevoked) {
    return (
      <ProjectErrorState
        error={
          new ApiClientError({
            status: 403,
            code: 'FORBIDDEN',
            message: 'Your access to this workspace was revoked by the project owner.',
          })
        }
        titleOverride="Workspace access revoked"
      />
    );
  }

  if (projectQuery.isError || !projectQuery.data) {
    return (
      <ProjectErrorState
        error={projectQuery.error}
        onRetry={() => void projectQuery.refetch()}
      />
    );
  }

  const openEditorFiles: OpenEditorFile[] = openTabIds
    .map((id): OpenEditorFile | null => {
      const node = treeNodes.find((n) => n.id === id && n.type === 'file');
      if (!node) return null;
      const isCurrent = id === activeFileId;
      const hasContent = drafts[id] !== undefined || loadedContents[id] !== undefined;
      const loadErr =
        isCurrent && activeFileDetailQuery.error instanceof ApiClientError
          ? activeFileDetailQuery.error.userMessage
          : null;

      return {
        id: node.id,
        name: node.name,
        path: getNodePath(treeNodes, node.id),
        language: node.language ?? 'text',
        content: resolveCurrentDocumentContent({
          fileId: id,
          yjsContent: realtime.yjsManager.getContent(id),
          drafts,
          loadedContents,
        }),
        isLoading: isCurrent && !hasContent && activeFileDetailQuery.isLoading,
        loadError: loadErr,
      };
    })
    .filter((f): f is OpenEditorFile => Boolean(f));

  const activeEditorFile =
    openEditorFiles.find((f) => f.id === activeFileId) ?? null;

  const breadcrumb = activeFileId ? getNodeBreadcrumb(treeNodes, activeFileId) : [];

  const commitProjectRename = async () => {
    setEditingTitle(false);
    if (!perms.canRenameProject) return;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === projectName) return;
    try {
      await renameProjectMutation.mutateAsync({ projectId, name: trimmed });
      pushToast(`Renamed project to "${trimmed}"`, 'success');
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.userMessage : 'Rename failed.';
      pushToast('Rename failed', 'error', msg);
    }
  };

  const runTooltip = !perms.canRunCode
    ? perms.denialReason('runCode') ?? 'Disabled for Viewer'
    : !activeEditorFile
      ? 'Open a file to execute'
      : activeLanguageMode === 'none'
        ? 'CSS and plain text files cannot be executed directly'
        : activeLanguageMode === 'preview'
          ? 'HTML files render in live preview'
          : 'Run active file (⌘↵ / Ctrl+Enter)';

  const runDisabled =
    !perms.canRunCode ||
    !activeEditorFile ||
    activeLanguageMode === 'none' ||
    runFileMutation.isPending;

  const railItems: Array<{
    id: SideRailPanel;
    label: string;
    icon: typeof FolderTree;
    enabled: boolean;
  }> = [
      { id: 'explorer', label: 'Explorer', icon: FolderTree, enabled: true },
      { id: 'git', label: 'Source Control', icon: GitBranch, enabled: featureFlags.git },
      { id: 'debug', label: 'Debug', icon: Bug, enabled: featureFlags.debug },
      { id: 'env', label: 'Environment', icon: Container, enabled: featureFlags.environment },
    ];

  const paletteProjects: Project[] = [
    ...(dashboardQuery.data?.owned ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      ownerId: projectQuery.data.owner.id,
      ownerName: projectQuery.data.owner.name,
      currentUserRole: 'owner' as const,
      updatedAt: p.updatedAt,
      lastOpenedAt: p.updatedAt,
      nodes: p.id === projectId ? treeNodes : [],
      collaborators: [],
      executions: [],
    })),
    ...(dashboardQuery.data?.shared ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      ownerId: p.owner.id,
      ownerName: p.owner.name,
      currentUserRole: p.role,
      updatedAt: p.updatedAt,
      lastOpenedAt: p.updatedAt,
      nodes: p.id === projectId ? treeNodes : [],
      collaborators: [],
      executions: [],
    })),
  ];

  const activePaletteProject: Project = {
    id: projectId,
    name: projectName,
    ownerId: projectQuery.data.owner?.id ?? '',
    ownerName: projectQuery.data.owner?.name ?? 'Owner',
    currentUserRole: role,
    updatedAt: new Date().toISOString(),
    lastOpenedAt: new Date().toISOString(),
    nodes: treeNodes,
    collaborators: [],
    executions: [],
  };

  return (
    <div className="h-screen w-screen overflow-hidden bg-[var(--surface-canvas)] text-[var(--text-primary)] flex flex-col">
      {/* Minimum-width notice on narrower screens (< 768px) */}
      <div
        inert={isCompactViewport && aiPanelOpen ? true : undefined}
        className="md:hidden px-3 py-2 bg-[var(--state-warning-bg)] border-b border-[var(--state-warning-border)] text-[11px] text-[#fde047] flex items-center justify-between gap-2 shrink-0"
      >
        <span>IDE layout works best at 768px+ viewport width.</span>
        <button
          type="button"
          onClick={() => navigate('/dashboard')}
          className="underline font-medium shrink-0 cursor-pointer"
        >
          Dashboard
        </button>
      </div>

      {/* Top Workspace Bar */}
      <header
        inert={isCompactViewport && aiPanelOpen ? true : undefined}
        className="h-12 px-3 glass-toolbar border-b flex items-center justify-between gap-3 shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => navigate('/dashboard')}
            aria-label="Back to Dashboard"
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] transition-mechanical whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">Dashboard</span>
          </button>

          <button
            type="button"
            onClick={toggleLeftPanel}
            aria-label={sidebarOpen ? 'Hide side panel' : 'Show side panel'}
            aria-pressed={sidebarOpen}
            aria-expanded={sidebarOpen}
            aria-controls="workspace-left-panel"
            title="Toggle Side Panel (⌘B / Ctrl+B)"
            className={`p-1.5 rounded-md border transition-mechanical cursor-pointer ${sidebarOpen
              ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
              : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
              }`}
          >
            {sidebarOpen ? (
              <PanelLeftClose className="w-3.5 h-3.5" strokeWidth={1.5} />
            ) : (
              <PanelLeftOpen className="w-3.5 h-3.5" strokeWidth={1.5} />
            )}
          </button>

          <span className="text-white/[0.12]" aria-hidden="true">
            /
          </span>

          {editingTitle && perms.canRenameProject ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                autoFocus
                aria-label="Edit project name"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitProjectRename()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void commitProjectRename();
                  if (e.key === 'Escape') {
                    setTitleDraft(projectName);
                    setEditingTitle(false);
                  }
                }}
                className="w-40 rounded bg-[var(--surface-elevated)] border border-[var(--accent-primary)] px-2 py-0.5 text-[13px] font-medium text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void commitProjectRename()}
                aria-label="Save project name"
                className="p-1 text-[var(--state-success)] cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" strokeWidth={1.75} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!perms.canRenameProject}
              onClick={() => {
                if (!perms.canRenameProject) return;
                setTitleDraft(projectName);
                setEditingTitle(true);
              }}
              title={
                perms.canRenameProject
                  ? 'Click to rename project'
                  : perms.denialReason('renameProject')
              }
              className={`group inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)] truncate max-w-[160px] ${perms.canRenameProject ? 'hover:text-white cursor-pointer' : 'cursor-default'
                }`}
            >
              <span className="truncate">{projectName}</span>
              {perms.canRenameProject && (
                <Pencil
                  className="w-3 h-3 text-[var(--text-muted)] opacity-0 group-hover:opacity-100 transition-mechanical shrink-0"
                  strokeWidth={1.5}
                />
              )}
            </button>
          )}

          {breadcrumb.length > 0 && (
            <nav
              aria-label="File path breadcrumb"
              className="hidden lg:flex items-center gap-1.5 text-[12px] font-mono text-[var(--text-muted)] min-w-0 truncate"
            >
              {breadcrumb.map((part) => (
                <span key={part.id} className="inline-flex items-center gap-1.5 truncate">
                  <span aria-hidden="true">/</span>
                  <span
                    className={
                      part.id === activeFileId
                        ? 'text-[var(--text-secondary)] truncate'
                        : 'text-[var(--text-muted)] truncate'
                    }
                  >
                    {part.name}
                  </span>
                </span>
              ))}
            </nav>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {onlineParticipants.length > 0 && (
            <div ref={onlineRosterRef} className="relative flex items-center mr-0.5">
              <button
                type="button"
                onClick={() => setOnlineRosterOpen((prev) => !prev)}
                aria-label={`${onlineParticipants.length} collaborators online`}
                aria-expanded={onlineRosterOpen}
                title={onlineParticipants.map((p) => `${p.name} (${p.role})`).join(', ')}
                className="flex items-center -space-x-1.5 rounded-full p-0.5 hover:bg-white/[0.06] transition-mechanical cursor-pointer"
              >
                {onlineParticipants.slice(0, isCompactViewport ? 3 : 5).map((p) => (
                  <div
                    key={p.userId}
                    className="relative w-6 h-6 rounded-full bg-[var(--surface-hover)] border border-white/[0.16] flex items-center justify-center text-[10px] font-mono font-semibold text-[var(--text-primary)]"
                    style={{
                      borderColor: getCollaboratorColor(
                        p.userId,
                        p.activeFileId === activeFileId ? fileUserIds : onlineUserIds
                      ),
                    }}
                  >
                    {getInitials(p.name)}
                    <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-[var(--state-success)] ring-1 ring-[var(--surface-canvas)]" />
                  </div>
                ))}
                {onlineParticipants.length > (isCompactViewport ? 3 : 5) && (
                  <span className="w-6 h-6 rounded-full bg-[var(--surface-elevated)] border border-white/[0.16] flex items-center justify-center text-[10px] font-mono text-[var(--text-secondary)]">
                    +{onlineParticipants.length - (isCompactViewport ? 3 : 5)}
                  </span>
                )}
              </button>

              {onlineRosterOpen && (
                <div
                  role="dialog"
                  aria-label="Online project collaborators"
                  className="absolute right-0 top-9 z-50 w-64 rounded-lg glass-surface-elevated border border-[var(--border-glass-strong)] p-2 shadow-[var(--shadow-elevated)]"
                >
                  <div className="px-2 py-1 border-b border-[var(--border-hairline)] flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                    <span>Online in project</span>
                    <span className="font-mono text-[10px] text-[var(--state-success)]">
                      {onlineParticipants.length} online
                    </span>
                  </div>
                  <ul className="mt-1.5 max-h-56 overflow-y-auto space-y-1">
                    {onlineParticipants.map((p) => {
                      const activeFileName = p.activeFileId
                        ? treeNodes.find((n) => n.id === p.activeFileId)?.name
                        : undefined;
                      const dotColor = getCollaboratorColor(
                        p.userId,
                        p.activeFileId === activeFileId ? fileUserIds : onlineUserIds
                      );
                      return (
                        <li
                          key={p.userId}
                          className="px-2 py-1.5 rounded-md bg-white/[0.02] flex items-center justify-between gap-2 text-[11px]"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-5 h-5 rounded-full bg-[var(--surface-hover)] border flex items-center justify-center text-[9px] font-mono text-[var(--text-primary)] shrink-0"
                              style={{ borderColor: dotColor }}
                            >
                              {getInitials(p.name)}
                            </span>
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[var(--text-primary)]">
                                {p.name}
                                {p.userId === user?.id ? ' (You)' : ''}
                              </div>
                              {activeFileName && (
                                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  Editing {activeFileName}
                                </div>
                              )}
                            </div>
                          </div>
                          <RoleChip role={p.role} />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}

          <StatusChip
            tone={
              realtime.connectionState === 'connected'
                ? 'success'
                : realtime.connectionState === 'reconnecting' ||
                  realtime.connectionState === 'connecting'
                  ? 'warning'
                  : realtime.connectionState === 'offline'
                    ? 'danger'
                    : 'neutral'
            }
          >
            {realtime.connectionState === 'connected' ? (
              <>
                <Wifi className="w-3 h-3" strokeWidth={1.75} />
                <span className="sm:hidden">Live · {onlineParticipants.length}</span>
                <span className="hidden sm:inline">Live · {onlineParticipants.length} online</span>
              </>
            ) : realtime.connectionState === 'offline' ? (
              <>
                <WifiOff className="w-3 h-3" strokeWidth={1.75} />
                <span>Offline</span>
              </>
            ) : realtime.connectionState === 'reconnecting' ||
              realtime.connectionState === 'connecting' ? (
              <>
                <RefreshCw className="w-3 h-3 animate-spin" strokeWidth={1.75} />
                <span>
                  {realtime.connectionState === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
                </span>
              </>
            ) : (
              <span className="hidden sm:inline">Disconnected</span>
            )}
          </StatusChip>

          {featureFlags.voice && (
            <VoiceControl
              projectId={projectId}
              socket={realtime.socketRef.current}
              socketConnected={realtime.connectionState === 'connected'}
              highlighted={voiceHighlighted}
              focusTrigger={voiceFocusTrigger}
              onDismissHighlight={() => setVoiceHighlighted(false)}
            />
          )}

          <RoleChip role={role} />

          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            aria-label="Open Command Palette"
            title="Command Palette (⌘K)"
            className="hidden xl:inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-[var(--surface-base)] hover:bg-[var(--surface-hover)] border border-[var(--border-hairline)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-mechanical cursor-pointer"
          >
            <Search className="w-3.5 h-3.5" strokeWidth={1.5} />
            <kbd className="font-mono text-[10px]">⌘K</kbd>
          </button>

          <Tooltip
            label={bottomPanelVisible ? 'Hide bottom panel (⌘J)' : 'Show bottom panel (⌘J)'}
            side="bottom"
          >
            <button
              type="button"
              onClick={() => setBottomPanelVisible((prev) => !prev)}
              aria-label={bottomPanelVisible ? 'Hide bottom panel' : 'Show bottom panel'}
              aria-pressed={bottomPanelVisible}
              aria-expanded={bottomPanelVisible}
              aria-controls="workspace-bottom-panel"
              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[12px] font-medium transition-mechanical cursor-pointer shrink-0 ${bottomPanelVisible
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                : 'bg-[var(--surface-base)] hover:bg-[var(--surface-hover)] border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
            >
              {bottomPanelVisible ? (
                <PanelBottomClose className="w-3.5 h-3.5" strokeWidth={1.5} />
              ) : (
                <PanelBottomOpen className="w-3.5 h-3.5" strokeWidth={1.5} />
              )}
              <span className="hidden xl:inline">Panel</span>
            </button>
          </Tooltip>

          {featureFlags.aiAssistant && (
            <Tooltip
              label={aiPanelOpen ? 'Close AI Assistant (⌘⇧A)' : 'Open AI Assistant (⌘⇧A)'}
              side="bottom"
            >
              <button
                ref={aiToggleButtonRef}
                type="button"
                onClick={toggleAiPanel}
                aria-label={aiPanelOpen ? 'Hide AI Assistant' : 'Open AI Assistant'}
                aria-pressed={aiPanelOpen}
                aria-expanded={aiPanelOpen}
                aria-controls="workspace-ai-panel"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[12px] font-medium transition-mechanical cursor-pointer shrink-0 ${aiPanelOpen
                  ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/40 text-[#c7d2fe]'
                  : 'bg-[var(--surface-base)] hover:bg-[var(--surface-hover)] border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
              >
                <Sparkles className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span className="hidden sm:inline">AI</span>
              </button>
            </Tooltip>
          )}

          <Tooltip label={runTooltip} side="bottom">
            <GlassButton
              variant="primary"
              size="sm"
              disabled={runDisabled}
              loading={runFileMutation.isPending}
              onClick={() => void handleRunActiveFile()}
            >
              {runFileMutation.isPending ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
                  <span>Running…</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>{activeLanguageMode === 'preview' ? 'Preview' : 'Run'}</span>
                </>
              )}
            </GlassButton>
          </Tooltip>

          <TopBarDebugButton state={topBarDebugState} onClick={handleDebugControlAction} />

          {perms.canShareProject ? (
            <GlassButton variant="glass" size="sm" onClick={() => setShareOpen(true)}>
              <Share2 className="w-3.5 h-3.5 text-[var(--text-secondary)]" strokeWidth={1.5} />
              <span>Share</span>
            </GlassButton>
          ) : (
            <GlassButton
              variant="ghost"
              size="sm"
              onClick={() => setLeaveConfirmOpen(true)}
              className="text-[var(--text-secondary)] hover:text-[#fca5a5]"
            >
              <LogOut className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span className="hidden sm:inline">Leave</span>
            </GlassButton>
          )}

          {user && (
            <button
              type="button"
              onClick={() => setAccountSettingsOpen(true)}
              aria-label="Account settings"
              title={`Account settings (${user.name})`}
              className="w-7 h-7 rounded-full border border-white/[0.16] flex items-center justify-center text-[10px] font-mono font-semibold text-white hover:ring-2 hover:ring-[var(--accent-primary)] transition-mechanical cursor-pointer shrink-0"
              style={{ backgroundColor: user.avatarColor || 'var(--surface-hover)' }}
            >
              {getInitials(user.name)}
            </button>
          )}
        </div>
      </header>

      {/* Main IDE Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        <div
          inert={isCompactViewport && aiPanelOpen ? true : undefined}
          className="flex-1 min-w-0 min-h-0 flex overflow-hidden"
        >
          {/* Activity Rail */}
          <nav
            aria-label="Workspace tools"
            className="w-11 shrink-0 bg-[var(--surface-canvas)] border-r border-[var(--border-hairline)] py-2.5 flex flex-col items-center gap-1.5"
          >
            {railItems
              .filter((item) => item.enabled)
              .map((item) => {
                const Icon = item.icon;
                const isActive = sidebarOpen && activeSidePanel === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-label={item.label}
                    aria-pressed={isActive}
                    aria-expanded={isActive}
                    aria-controls="workspace-left-panel"
                    title={item.label}
                    onClick={() => toggleLeftTool(item.id)}
                    className={`w-8 h-8 rounded-lg flex items-center justify-center transition-mechanical cursor-pointer ${isActive
                      ? 'bg-[var(--accent-soft)] text-[#c7d2fe] border border-[var(--accent-primary)]/40'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                      }`}
                  >
                    <Icon className="w-4 h-4" strokeWidth={1.5} />
                  </button>
                );
              })}
          </nav>

          {/* Compact Left Panel Backdrop */}
          {isCompactViewport && sidebarOpen && (
            <div
              aria-hidden="true"
              onClick={() => setSidebarOpen(false)}
              className="absolute inset-0 left-11 z-30 bg-black/50"
            />
          )}

          {/* Active Side Panel (keeps visited panels mounted to preserve debug/git/env/explorer state) */}
          <div
            id="workspace-left-panel"
            role={isCompactViewport && sidebarOpen ? 'dialog' : undefined}
            aria-modal={isCompactViewport && sidebarOpen ? true : undefined}
            aria-label="Workspace tool panel"
            aria-hidden={!sidebarOpen}
            className={
              !sidebarOpen
                ? 'hidden'
                : isCompactViewport
                  ? 'absolute inset-y-0 left-11 z-40 max-w-[calc(100vw-3rem)] bg-[var(--surface-base)] border-r border-[var(--border-glass-strong)] shadow-[var(--shadow-elevated)] flex overflow-hidden'
                  : 'shrink-0 flex overflow-hidden'
            }
          >
            <div
              className={activeSidePanel === 'explorer' ? 'flex min-h-0 overflow-hidden' : 'hidden'}
              aria-hidden={activeSidePanel !== 'explorer'}
            >
              <FileExplorer
                nodes={treeNodes}
                languages={languages}
                activeFileId={activeFileId}
                canManageFiles={perms.canManageFiles}
                isLoading={treeQuery.isLoading}
                gitStatusMap={gitStatusQuery.data?.fileStatuses}
                onSelectFile={openFile}
                onCreateFolder={async (name, parentId) => {
                  try {
                    const res = await nodeMutations.createFolder.mutateAsync({ name, parentId });
                    realtime.markLocalTreeMutation('node:created', res.node.id);
                    pushToast(`Created folder "${name.trim()}"`, 'success');
                    return {};
                  } catch (err) {
                    return {
                      error:
                        err instanceof ApiClientError
                          ? err.userMessage
                          : 'Could not create folder.',
                    };
                  }
                }}
                onCreateFile={async (name, language, parentId) => {
                  try {
                    const res = await nodeMutations.createFile.mutateAsync({
                      name,
                      language,
                      parentId,
                    });
                    realtime.markLocalTreeMutation('node:created', res.node.id);
                    openFile(res.node.id);
                    pushToast(`Created ${res.node.name}`, 'success');
                    return { createdId: res.node.id };
                  } catch (err) {
                    return {
                      error:
                        err instanceof ApiClientError ? err.userMessage : 'Could not create file.',
                    };
                  }
                }}
                onRenameNode={async (nodeId, nextName) => {
                  try {
                    await nodeMutations.renameNode.mutateAsync({ nodeId, name: nextName });
                    realtime.markLocalTreeMutation('node:renamed', nodeId);
                    pushToast(`Renamed to "${nextName.trim()}"`, 'success');
                    return {};
                  } catch (err) {
                    return {
                      error:
                        err instanceof ApiClientError ? err.userMessage : 'Could not rename item.',
                    };
                  }
                }}
                onMoveNode={async (nodeId, parentId) => {
                  try {
                    await nodeMutations.moveNode.mutateAsync({ nodeId, parentId });
                    realtime.markLocalTreeMutation('node:moved', nodeId);
                    pushToast('Moved item', 'success');
                    return {};
                  } catch (err) {
                    const msg =
                      err instanceof ApiClientError ? err.userMessage : 'Could not move item.';
                    pushToast('Move failed', 'error', msg);
                    return { error: msg };
                  }
                }}
                onChangeFileLanguage={async (fileId, language) => {
                  try {
                    await nodeMutations.changeLanguage.mutateAsync({ fileId, language });
                    realtime.markLocalTreeMutation('file:language', fileId);
                    pushToast('Updated file language', 'success');
                    return {};
                  } catch (err) {
                    const msg =
                      err instanceof ApiClientError
                        ? err.userMessage
                        : 'Could not change language.';
                    pushToast('Language update failed', 'error', msg);
                    return { error: msg };
                  }
                }}
                onDeleteNode={async (nodeId) => {
                  try {
                    const res = await nodeMutations.deleteNode.mutateAsync(nodeId);
                    realtime.markLocalTreeMutation('node:deleted', nodeId);
                    for (const deletedId of res.deletedIds) {
                      closeTab(deletedId, { discard: true });
                    }
                    pushToast('Deleted item', 'info');
                  } catch (err) {
                    const msg =
                      err instanceof ApiClientError ? err.userMessage : 'Could not delete item.';
                    pushToast('Delete failed', 'error', msg);
                  }
                }}
                externalCreateFileTrigger={createFileTrigger}
                externalCreateFolderTrigger={createFolderTrigger}
                onExplorerFocusChange={setExplorerFocused}
                selectedNodeId={selectedNodeId}
                onSelectNodeChange={setSelectedNodeId}
                externalRenameTrigger={renameTrigger}
                externalDeleteTrigger={deleteTrigger}
              />
            </div>

            {featureFlags.git && mountedSidePanels.git && (
              <aside
                aria-label="Source Control panel"
                aria-hidden={activeSidePanel !== 'git'}
                className={
                  activeSidePanel === 'git'
                    ? 'w-[272px] shrink-0 border-r border-[var(--border-hairline)] flex flex-col overflow-hidden'
                    : 'hidden'
                }
              >
                <GitPanel projectId={projectId} permissions={perms} />
              </aside>
            )}

            {featureFlags.debug && mountedSidePanels.debug && (
              <aside
                aria-label="Debugger panel"
                aria-hidden={activeSidePanel !== 'debug'}
                className={
                  activeSidePanel === 'debug'
                    ? 'w-[272px] shrink-0 border-r border-[var(--border-hairline)] flex flex-col overflow-hidden'
                    : 'hidden'
                }
              >
                <DebugPanel
                  projectId={projectId}
                  activeFile={
                    activeEditorFile
                      ? {
                        id: activeEditorFile.id,
                        name: activeEditorFile.name,
                        language: activeEditorFile.language,
                      }
                      : null
                  }
                  breakpoints={breakpointsQuery.data?.breakpoints ?? []}
                  onToggleBreakpoint={(line) => {
                    if (activeFileId) void handleToggleBreakpoint(activeFileId, line);
                  }}
                  onUpdateBreakpoints={(next) => {
                    if (activeFileId) return handleUpdateBreakpoints(activeFileId, next);
                  }}
                  onFocusLine={handleFocusDebugLine}
                  permissions={perms}
                  socket={realtime.socketRef.current}
                  socketConnected={realtime.connectionState === 'connected'}
                  connectionState={realtime.connectionState}
                  debugSession={debugSession}
                />
              </aside>
            )}

            {featureFlags.environment && mountedSidePanels.env && (
              <aside
                aria-label="Environment panel"
                aria-hidden={activeSidePanel !== 'env'}
                className={
                  activeSidePanel === 'env'
                    ? 'w-[272px] shrink-0 border-r border-[var(--border-hairline)] flex flex-col overflow-hidden'
                    : 'hidden'
                }
              >
                <EnvironmentPanel projectId={projectId} nodes={treeNodes} permissions={perms} />
              </aside>
            )}
          </div>

        {/* Editor + Bottom Execution & Xterm Panel */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          <MonacoCodeEditor
            projectId={projectId}
            aiProjectEnabled={projectQuery.data?.settings?.aiEnabled ?? true}
            suggestionDelayMs={
              Number(
                (user?.preferences as { suggestionDelayMs?: number } | undefined)?.suggestionDelayMs
              ) || 400
            }
            openFiles={openEditorFiles}
            activeFile={activeEditorFile}
            languages={languages}
            canEditCode={perms.canEditCode}
            saveStates={saveStates}
            onSelectTab={setActiveFileId}
            onCloseTab={closeTab}
            onChangeContent={handleContentEdit}
            onSaveFile={async (fileId) => {
              await saveFileNow(fileId);
            }}
            onModelAttached={handleModelAttached}
            onSelectionChange={setEditorSelection}
            onRegisterEditorActions={(acts) => {
              editorActionsRef.current = acts;
            }}
            previewAssetFiles={previewAssetFiles}
            onGutterMouseDown={(fileId, line) => void handleToggleBreakpoint(fileId, line)}
            breakpoints={breakpointsQuery.data?.breakpoints ?? activeBreakpointLines}
            activeDebugLine={
              debugSession.session?.fileId === activeFileId
                ? (debugSession.displayedLine ?? debugSession.session?.currentLine ?? null)
                : null
            }
            yjsManagedFileIds={yjsManagedFileIds}
            liveConnected={realtime.connectionState === 'connected' && (!activeFileId || activeFileSynced)}
            collaboratorsInFile={collaboratorsInFile}
            lastRemoteEditor={realtime.lastRemoteEdit?.fileId === activeFileId ? realtime.lastRemoteEdit.userName : null}
            inlineSuggestionsEnabled={inlineSuggestionsEnabled}
            onChangeLanguage={(fileId, language) => {
              void nodeMutations.changeLanguage
                .mutateAsync({ fileId, language })
                .then(() => pushToast('Updated file language', 'success'))
                .catch((err) => {
                  const msg =
                    err instanceof ApiClientError
                      ? err.userMessage
                      : 'Could not update language.';
                  pushToast('Language update failed', 'error', msg);
                });
            }}
          />

          <div className={bottomPanelVisible ? 'contents' : 'hidden'} aria-hidden={!bottomPanelVisible}>
            <ExecutionPanel
              id="workspace-bottom-panel"
                projectId={projectId}
                nodes={treeNodes}
                activeFile={
                  activeEditorFile
                    ? {
                      id: activeEditorFile.id,
                      name: activeEditorFile.name,
                      language: activeEditorFile.language,
                    }
                    : null
                }
                permissions={perms}
                activeTab={bottomTab}
                onTabChange={(nextTab) => {
                  setBottomTab(nextTab);
                  setBottomPanelVisible(true);
                }}
                collapsed={!bottomPanelVisible}
                onCollapsedChange={(nextCollapsed) => setBottomPanelVisible(!nextCollapsed)}
                latestExecution={latestExecution}
                latestFallback={latestFallback}
                remoteRunner={remoteRunner}
                isRunning={runFileMutation.isPending}
                stdin={stdin}
                onStdinChange={setStdin}
                onOpenFile={openFile}
                showDebugConsole={featureFlags.debug}
                debugActive={Boolean(
                  debugSession.session &&
                  debugSession.consolePhase !== 'ended' &&
                  debugSession.consolePhase !== 'no-session'
                )}
                debugConsoleSlot={
                  <DebugConsolePanel
                    debugSession={debugSession}
                    permissions={perms}
                    activeFileName={activeEditorFile?.name ?? null}
                    onOpenDebugPanel={() => openLeftPanel('debug')}
                    featureEnabled={featureFlags.debug}
                  />
                }
                terminalSlot={
                  <XtermTerminalPanel
                    projectId={projectId}
                    projectName={projectName}
                    permissions={perms}
                    socket={realtime.socketRef.current}
                    socketConnected={realtime.connectionState === 'connected'}
                    isVisible={bottomPanelVisible && bottomTab === 'terminal'}
                  />
                }
              />
            </div>
          </div>
        </div>

        {/* Compact AI Drawer Backdrop */}
        {featureFlags.aiAssistant && isCompactViewport && aiPanelOpen && (
          <div
            aria-hidden="true"
            onClick={closeAiPanel}
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-[2px]"
          />
        )}

        {/* Right-Side AI Assistant Panel / Compact Drawer (Single Instance) */}
        {featureFlags.aiAssistant && aiPanelMounted && (
          <aside
            ref={aiPanelRef}
            id="workspace-ai-panel"
            role={isCompactViewport && aiPanelOpen ? 'dialog' : undefined}
            aria-modal={isCompactViewport && aiPanelOpen ? true : undefined}
            aria-label="AI Assistant panel"
            aria-hidden={!aiPanelOpen}
            onFocusCapture={() => {
              aiPanelHadFocusRef.current = true;
            }}
            style={
              !aiPanelOpen
                ? undefined
                : isCompactViewport
                  ? { width: 'min(380px, calc(100vw - 24px))' }
                  : { width: `${effectiveAiWidth}px` }
            }
            className={
              !aiPanelOpen
                ? 'hidden'
                : isCompactViewport
                  ? 'fixed inset-y-0 right-0 z-50 max-w-full bg-[var(--surface-base)] border-l border-[var(--border-glass-strong)] shadow-[var(--shadow-elevated)] flex flex-row overflow-hidden'
                  : 'shrink-0 border-l border-[var(--border-hairline)] bg-[var(--surface-base)] flex flex-row relative overflow-hidden'
            }
          >
            {!isCompactViewport && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize AI Assistant panel"
                aria-valuemin={AI_PANEL_MIN_WIDTH}
                aria-valuemax={maxAiPanelWidth}
                aria-valuenow={effectiveAiWidth}
                tabIndex={0}
                onMouseDown={(e) => {
                  e.preventDefault();
                  startAiResize(e.clientX);
                }}
                onKeyDown={handleAiResizeKeyDown}
                className="w-1.5 -ml-0.5 shrink-0 cursor-col-resize hover:bg-[var(--accent-primary)]/60 focus-visible:bg-[var(--accent-primary)] transition-mechanical z-10"
              />
            )}
            <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
              <AiAssistantPanel
                projectId={projectId}
                aiEnabled={projectQuery.data?.settings?.aiEnabled ?? true}
                activeFile={
                  activeEditorFile
                    ? {
                      id: activeEditorFile.id,
                      name: activeEditorFile.name,
                      language: activeEditorFile.language,
                      content: activeEditorFile.content,
                    }
                    : null
                }
                activeSelection={editorSelection}
                latestExecution={latestExecution}
                permissions={perms}
                inlineSuggestionsEnabled={inlineSuggestionsEnabled}
                onToggleInlineSuggestions={setInlineSuggestionsEnabled}
                onClose={closeAiPanel}
                closeButtonRef={aiCloseButtonRef}
                onApplyCodeToActiveFile={(fileId, nextContent) => {
                  const appliedViaMonaco = editorActionsRef.current?.applyContent(fileId, nextContent);
                  if (!appliedViaMonaco) {
                    if (realtime.yjsManager.getDocIfLoaded(fileId)) {
                      realtime.yjsManager.replaceContent(fileId, nextContent, 'ai-apply');
                    } else {
                      handleContentEdit(fileId, nextContent);
                    }
                  }
                  void saveFileNow(fileId);
                }}
                onInsertCodeAtCursor={(fileId, text) => {
                  const insertedViaMonaco = editorActionsRef.current?.insertAtCursor(fileId, text);
                  if (!insertedViaMonaco) {
                    const base = draftsRef.current[fileId] ?? loadedContentsRef.current[fileId] ?? '';
                    const combined = base ? `${base}\n${text}` : text;
                    if (realtime.yjsManager.getDocIfLoaded(fileId)) {
                      realtime.yjsManager.replaceContent(fileId, combined, 'ai-insert');
                    } else {
                      handleContentEdit(fileId, combined);
                    }
                  }
                  void saveFileNow(fileId);
                }}
                onCreateFileFromAi={async (name, language, content) => {
                  try {
                    const created = await nodeMutations.createFile.mutateAsync({
                      name,
                      language,
                      parentId: null,
                    });
                    realtime.markLocalTreeMutation('node:created', created.node.id);
                    await nodeMutations.updateContent.mutateAsync({
                      fileId: created.node.id,
                      content,
                    });
                    setLoadedContents((prev) => ({ ...prev, [created.node.id]: content }));
                    openFile(created.node.id);
                    pushToast(`Created ${created.node.name}`, 'success');
                  } catch (err) {
                    const msg =
                      err instanceof ApiClientError ? err.userMessage : 'Could not create file.';
                    pushToast('File creation failed', 'error', msg);
                  }
                }}
              />
            </div>
          </aside>
        )}
      </div>

      {perms.canShareProject && (
        <CollaboratorsDialog
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          projectId={projectId}
          projectName={projectName}
          canManageCollaborators={perms.canManageCollaborators}
        />
      )}

      <DebugStartChoiceDialog
        reason={debugChoiceReason}
        fileName={activeEditorFile?.name ?? null}
        onClose={() => setDebugChoiceReason(null)}
        onReconnect={() => {
          realtime.reconnectNow();
          setDebugChoiceReason(null);
        }}
        onStartAnyway={() => {
          setDebugChoiceReason(null);
          void debugSession.handleStart();
        }}
        onSaveAndStart={() => {
          const targetId = activeEditorFile?.id;
          if (!targetId) {
            setDebugChoiceReason(null);
            return;
          }
          void saveFileNow(targetId).then((saved) => {
            if (saved) {
              setDebugChoiceReason(null);
              void debugSession.handleStart();
            }
          });
        }}
      />

      <Dialog
        open={leaveConfirmOpen}
        onClose={() => setLeaveConfirmOpen(false)}
        title={`Leave “${projectName}”?`}
        description="You will lose access to this shared workspace until the owner invites you again."
        maxWidthClass="max-w-[400px]"
      >
        <div className="flex items-center justify-end gap-2 pt-3">
          <GlassButton variant="ghost" autoFocus onClick={() => setLeaveConfirmOpen(false)}>
            Cancel
          </GlassButton>
          <GlassButton
            variant="danger"
            loading={leaveProjectMutation.isPending}
            onClick={() => {
              void leaveProjectMutation
                .mutateAsync(projectId)
                .then(() => {
                  pushToast(`Left "${projectName}"`, 'info');
                  navigate('/dashboard', { replace: true });
                })
                .catch((err) => {
                  const msg =
                    err instanceof ApiClientError ? err.userMessage : 'Could not leave project.';
                  pushToast('Leave failed', 'error', msg);
                });
            }}
          >
            Leave Project
          </GlassButton>
        </div>
      </Dialog>

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        projects={paletteProjects}
        activeProject={activePaletteProject}
        canManageFiles={perms.canManageFiles}
        canRunCode={perms.canRunCode}
        onOpenProject={(targetProjectId) => navigate(`/project/${targetProjectId}`)}
        onSelectFile={openFile}
        onRunCode={() => void handleRunActiveFile()}
        onNewFile={() => setCreateFileTrigger((n) => n + 1)}
        onNewFolder={() => setCreateFolderTrigger((n) => n + 1)}
        onOpenShare={perms.canShareProject ? () => setShareOpen(true) : undefined}
        onBackToDashboard={() => navigate('/dashboard')}
      />

      <AccountSettingsDialog
        open={accountSettingsOpen}
        onClose={() => setAccountSettingsOpen(false)}
        onSignOut={() => {
          void logout().then((res) => {
            if (res.serverRevoked) {
              pushToast('Signed out', 'info');
            } else {
              pushToast(
                'Signed out locally',
                'error',
                res.error || 'Server session revocation failed; retry when online.'
              );
            }
            navigate('/', { replace: true });
          });
        }}
      />
    </div>
  );
}
