export type PlatformKind = 'mac' | 'windows' | 'linux';

export type ShortcutAction =
  | 'command-palette'
  | 'save-file'
  | 'toggle-sidebar'
  | 'toggle-terminal'
  | 'toggle-debug-console'
  | 'toggle-history'
  | 'panel-explorer'
  | 'panel-git'
  | 'panel-debug'
  | 'panel-ai'
  | 'run-file'
  | 'new-file'
  | 'new-folder'
  | 'rename-node'
  | 'delete-node'
  | 'debug-continue'
  | 'debug-stop'
  | 'debug-toggle-breakpoint'
  | 'debug-step-over'
  | 'debug-step-into'
  | 'debug-step-out';

export interface ShortcutEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface ShortcutBinding {
  action: ShortcutAction;
  label: string;
  keyDisplay: Record<PlatformKind, string>;
}

export const WORKSPACE_SHORTCUTS: ShortcutBinding[] = [
  {
    action: 'command-palette',
    label: 'Command Palette',
    keyDisplay: { mac: '⌘K', windows: 'Ctrl+K', linux: 'Ctrl+K' },
  },
  {
    action: 'save-file',
    label: 'Save File',
    keyDisplay: { mac: '⌘S', windows: 'Ctrl+S', linux: 'Ctrl+S' },
  },
  {
    action: 'toggle-sidebar',
    label: 'Toggle Explorer',
    keyDisplay: { mac: '⌘B', windows: 'Ctrl+B', linux: 'Ctrl+B' },
  },
  {
    action: 'toggle-terminal',
    label: 'Toggle Terminal',
    keyDisplay: { mac: '⌃` / ⌘J', windows: 'Ctrl+` / Ctrl+J', linux: 'Ctrl+` / Ctrl+J' },
  },
  {
    action: 'run-file',
    label: 'Run Active File',
    keyDisplay: { mac: '⌘↵', windows: 'Ctrl+Enter', linux: 'Ctrl+Enter' },
  },
  {
    action: 'new-file',
    label: 'New File',
    keyDisplay: { mac: '⌥N', windows: 'Alt+N', linux: 'Alt+N' },
  },
  {
    action: 'new-folder',
    label: 'New Folder',
    keyDisplay: { mac: '⌥⇧N', windows: 'Alt+Shift+N', linux: 'Alt+Shift+N' },
  },
  {
    action: 'rename-node',
    label: 'Rename Selected (Explorer)',
    keyDisplay: { mac: 'F2', windows: 'F2', linux: 'F2' },
  },
  {
    action: 'delete-node',
    label: 'Delete Selected (Explorer)',
    keyDisplay: { mac: '⌘⌫ / Del', windows: 'Delete', linux: 'Delete' },
  },
  {
    action: 'toggle-history',
    label: 'Toggle Execution History',
    keyDisplay: { mac: '⌘⇧H', windows: 'Ctrl+Shift+H', linux: 'Ctrl+Shift+H' },
  },
  {
    action: 'toggle-debug-console',
    label: 'Toggle Debug Console',
    keyDisplay: { mac: '⌘⇧Y', windows: 'Ctrl+Shift+Y', linux: 'Ctrl+Shift+Y' },
  },
  {
    action: 'panel-explorer',
    label: 'Show Explorer',
    keyDisplay: { mac: '⌘⇧E', windows: 'Ctrl+Shift+E', linux: 'Ctrl+Shift+E' },
  },
  {
    action: 'panel-git',
    label: 'Show Source Control',
    keyDisplay: { mac: '⌘⇧G', windows: 'Ctrl+Shift+G', linux: 'Ctrl+Shift+G' },
  },
  {
    action: 'panel-debug',
    label: 'Show Debugger',
    keyDisplay: { mac: '⌘⇧D', windows: 'Ctrl+Shift+D', linux: 'Ctrl+Shift+D' },
  },
  {
    action: 'panel-ai',
    label: 'Show AI Assistant',
    keyDisplay: { mac: '⌘⇧A', windows: 'Ctrl+Shift+A', linux: 'Ctrl+Shift+A' },
  },
  {
    action: 'debug-continue',
    label: 'Start / Continue Debug',
    keyDisplay: { mac: 'F5', windows: 'F5', linux: 'F5' },
  },
  {
    action: 'debug-stop',
    label: 'Stop Debug Session',
    keyDisplay: { mac: '⇧F5', windows: 'Shift+F5', linux: 'Shift+F5' },
  },
  {
    action: 'debug-toggle-breakpoint',
    label: 'Toggle Breakpoint',
    keyDisplay: { mac: 'F9', windows: 'F9', linux: 'F9' },
  },
  {
    action: 'debug-step-over',
    label: 'Debug Step Over',
    keyDisplay: { mac: 'F10', windows: 'F10', linux: 'F10' },
  },
  {
    action: 'debug-step-into',
    label: 'Debug Step Into',
    keyDisplay: { mac: 'F11', windows: 'F11', linux: 'F11' },
  },
  {
    action: 'debug-step-out',
    label: 'Debug Step Out',
    keyDisplay: { mac: '⇧F11', windows: 'Shift+F11', linux: 'Shift+F11' },
  },
];

export function detectPlatform(userAgent?: string): PlatformKind {
  const ua = (
    userAgent ??
    (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : '')
  ).toLowerCase();
  if (ua.includes('mac') || ua.includes('darwin')) return 'mac';
  if (ua.includes('win')) return 'windows';
  return 'linux';
}

export function isPrimaryModifier(e: ShortcutEventLike, platform: PlatformKind): boolean {
  if (platform === 'mac') {
    return e.metaKey && !e.ctrlKey;
  }
  return e.ctrlKey && !e.metaKey;
}

/**
 * Matches global workspace keyboard shortcuts with strict platform modifier rules
 * so browser-reserved shortcuts (e.g. Cmd/Ctrl+N, Cmd/Ctrl+W, Cmd/Ctrl+R) never collide.
 */
export function matchWorkspaceShortcut(
  e: ShortcutEventLike,
  platform: PlatformKind,
  context: { inExplorer?: boolean; inTextInput?: boolean } = {}
): ShortcutAction | null {
  const key = e.key.toLowerCase();
  const primary = isPrimaryModifier(e, platform);

  if (primary && !e.altKey && !e.shiftKey && key === 'k') {
    return 'command-palette';
  }
  if (primary && !e.altKey && !e.shiftKey && key === 's') {
    return 'save-file';
  }
  if (primary && !e.altKey && !e.shiftKey && key === 'b') {
    return 'toggle-sidebar';
  }
  if (primary && !e.altKey && !e.shiftKey && key === 'j') {
    return 'toggle-terminal';
  }
  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (key === '`' || e.code === 'Backquote')) {
    return 'toggle-terminal';
  }
  if (primary && !e.altKey && !e.shiftKey && key === 'enter') {
    return 'run-file';
  }
  if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && key === 'n') {
    return context.inTextInput ? null : 'new-file';
  }
  if (e.altKey && !e.metaKey && !e.ctrlKey && e.shiftKey && key === 'n') {
    return context.inTextInput ? null : 'new-folder';
  }
  if (primary && !e.altKey && e.shiftKey) {
    if (key === 'e') return 'panel-explorer';
    if (key === 'g') return 'panel-git';
    if (key === 'd') return 'panel-debug';
    if (key === 'a') return 'panel-ai';
    if (key === 'h') return 'toggle-history';
    if (key === 'y') return 'toggle-debug-console';
  }

  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key === 'F5') return e.shiftKey ? 'debug-stop' : 'debug-continue';
    if (e.key === 'F9' && !e.shiftKey) return 'debug-toggle-breakpoint';
    if (e.key === 'F10' && !e.shiftKey) return 'debug-step-over';
    if (e.key === 'F11') return e.shiftKey ? 'debug-step-out' : 'debug-step-into';
  }

  if (context.inExplorer && !context.inTextInput) {
    if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'F2') {
      return 'rename-node';
    }
    if (
      e.key === 'Delete' ||
      (platform === 'mac' && e.metaKey && e.key === 'Backspace')
    ) {
      return 'delete-node';
    }
  }

  return null;
}
