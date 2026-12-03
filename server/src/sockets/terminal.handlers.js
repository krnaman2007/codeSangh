import prisma from '../db/prisma.js';
import env from '../config/env.js';
import { docker, isDockerRunning } from '../config/docker.js';
import { getProjectEnvironment } from '../services/environment.service.js';
import { executeFilePipeline } from '../services/execution.service.js';
import {
  syncProjectWorkspace,
  syncWorkspaceToDb,
  ensureIsolatedProjectContainer,
  touchProjectContainerActivity,
} from '../services/containerRunner.service.js';
import { yjsManager } from './yjsManager.js';
import { getLanguageByKey } from '../constants/languages.js';
import { LIMITS } from '../constants/limits.js';
import {
  SOCKET_EVENTS,
  SOCKET_SCHEMAS,
  createSocketThrottle,
  isUuid,
  validateSocketPayload,
} from './contracts.js';

/**
 * Per-socket terminal sessions:
 * Map<socketId, {
 *   socket, socketId, projectId, projectSlug, userId, userName,
 *   mode: 'virtual' | 'container',
 *   cwd: string,
 *   cols: number,
 *   rows: number,
 *   history: string[],
 *   exec?: any,
 *   stream?: any,
 *   idleTimer?: NodeJS.Timeout | null,
 *   syncTimer?: NodeJS.Timeout | null,
 * }>
 */
const sessions = new Map();

const virtualCommandThrottle = createSocketThrottle(
  LIMITS.TERMINAL_VIRTUAL_RATE_LIMIT,
  LIMITS.TERMINAL_VIRTUAL_RATE_WINDOW_MS
);
const ptyInputThrottle = createSocketThrottle(150, 1000);

const defaultDeps = {
  docker,
  isDockerRunning,
  getProjectEnvironment,
  executeFilePipeline,
  syncProjectWorkspace,
  syncWorkspaceToDb,
  ensureIsolatedProjectContainer,
  yjsManager,
  getIdleTimeoutMs: () => {
    const override = parseInt(process.env.TERMINAL_IDLE_MS, 10);
    return Number.isFinite(override) && override > 0
      ? override
      : (env.ENV_IDLE_MINUTES || 10) * 60 * 1000;
  },
};

let activeDeps = { ...defaultDeps };

export function setTerminalDependencies(overrides) {
  activeDeps = overrides ? { ...defaultDeps, ...overrides } : { ...defaultDeps };
}

function makeSlug(name) {
  return (
    String(name || 'workspace')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace'
  );
}

function formatPrompt(slug, cwd) {
  const loc = cwd === '/' ? '~' : cwd;
  return `devsync:${slug}:${loc} $ `;
}

function parseShellCommand(rawLine) {
  const tokens = [];
  let current = '';
  let inQuote = null;
  let hasToken = false;

  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < rawLine.length) {
        const next = rawLine[i + 1];
        if (next === 'n') current += '\n';
        else if (next === 't') current += '\t';
        else current += next;
        i += 1;
        hasToken = true;
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
        hasToken = true;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function normalizeVirtualPath(cwd, targetArg) {
  if (!targetArg || targetArg === '.') return cwd || '/';
  if (targetArg === '~') return '/';

  const baseSegments = targetArg.startsWith('/')
    ? []
    : (cwd || '/').split('/').filter(Boolean);

  for (const part of String(targetArg).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      baseSegments.pop();
    } else {
      baseSegments.push(part);
    }
  }

  return baseSegments.length === 0 ? '/' : `/${baseSegments.join('/')}`;
}

async function buildProjectTreeIndex(projectId) {
  const nodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: {
      id: true,
      projectId: true,
      parentId: true,
      type: true,
      name: true,
      language: true,
      content: true,
      size: true,
    },
  });

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const pathById = new Map();
  const nodeByPath = new Map();
  const childrenByParent = new Map();

  function getPath(node) {
    if (pathById.has(node.id)) return pathById.get(node.id);
    const parent = node.parentId ? byId.get(node.parentId) : null;
    const p = parent ? `${getPath(parent)}/${node.name}` : `/${node.name}`;
    pathById.set(node.id, p);
    return p;
  }

  for (const node of nodes) {
    const p = getPath(node);
    nodeByPath.set(p, node);
    const key = node.parentId || 'root';
    if (!childrenByParent.has(key)) childrenByParent.set(key, []);
    childrenByParent.get(key).push(node);
  }

  for (const list of childrenByParent.values()) {
    list.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  return { nodes, byId, pathById, nodeByPath, childrenByParent };
}

function renderTreeLines(childrenByParent, parentId, prefix = '') {
  const children = childrenByParent.get(parentId || 'root') || [];
  const lines = [];
  children.forEach((child, idx) => {
    const isLast = idx === children.length - 1;
    const branch = isLast ? '└── ' : '├── ';
    const suffix = child.type === 'folder' ? '/' : '';
    lines.push(`${prefix}${branch}${child.name}${suffix}`);
    if (child.type === 'folder') {
      const nextPrefix = `${prefix}${isLast ? '    ' : '│   '}`;
      lines.push(...renderTreeLines(childrenByParent, child.id, nextPrefix));
    }
  });
  return lines;
}

function countProjectPtySessions(projectId) {
  let count = 0;
  for (const s of sessions.values()) {
    if (s.projectId === projectId && s.mode === 'container') {
      count += 1;
    }
  }
  return count;
}

function clearSessionTimers(session) {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  if (session.syncTimer) {
    clearTimeout(session.syncTimer);
    session.syncTimer = null;
  }
}

function resetPtyIdleTimer(session) {
  if (session.mode !== 'container') return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  touchProjectContainerActivity(session.projectId);
  const idleMs = activeDeps.getIdleTimeoutMs();
  session.idleTimer = setTimeout(() => {
    const current = sessions.get(session.socketId);
    if (!current || current !== session) return;
    closeTerminalSessionForSocket(session.socketId);
    session.socket?.emit?.(SOCKET_EVENTS.TERMINAL_CLOSED, {
      projectId: session.projectId,
      code: 0,
      reason: 'IDLE_TIMEOUT',
    });
  }, idleMs);
  session.idleTimer.unref?.();
}

function schedulePtySyncBack(session) {
  if (session.mode !== 'container') return;
  if (session.syncTimer) clearTimeout(session.syncTimer);
  session.syncTimer = setTimeout(() => {
    activeDeps.syncWorkspaceToDb(session.projectId, session.userId).catch(() => {});
  }, 400);
  session.syncTimer.unref?.();
}

export function closeTerminalSessionForSocket(socketId, filterProjectId = null) {
  const session = sessions.get(socketId);
  if (!session) return null;
  if (filterProjectId && session.projectId !== filterProjectId) return null;

  clearSessionTimers(session);
  sessions.delete(socketId);

  if (session.mode === 'container') {
    try {
      session.stream?.end?.();
      session.stream?.destroy?.();
    } catch {
      // Ignore stream close errors
    }
    activeDeps.syncWorkspaceToDb(session.projectId, session.userId).catch(() => {});
  }

  return session;
}

export function clearTerminalThrottle(socketId) {
  virtualCommandThrottle.clear(socketId);
  ptyInputThrottle.clear(socketId);
}

export function hasActiveTerminalSession(socketId, projectId = null) {
  const session = sessions.get(socketId);
  if (!session) return false;
  return projectId ? session.projectId === projectId : true;
}

export function getTerminalSessionState(socketId) {
  const session = sessions.get(socketId);
  if (!session) return null;
  return {
    projectId: session.projectId,
    mode: session.mode,
    cwd: session.cwd,
    cols: session.cols,
    rows: session.rows,
    history: [...session.history],
  };
}

const CONTAINER_RUN_SCRIPT = `#!/bin/sh
set -e
target=""
stdin_val=""
has_stdin=0
while [ $# -gt 0 ]; do
  case "$1" in
    --stdin)
      stdin_val="$2"
      has_stdin=1
      shift 2
      ;;
    --stdin=*)
      stdin_val="\${1#--stdin=}"
      has_stdin=1
      shift
      ;;
    *)
      if [ -z "$target" ]; then
        target="$1"
      fi
      shift
      ;;
  esac
done
if [ -z "$target" ]; then
  echo "Usage: run <file> [--stdin \\"input\\"]" >&2
  exit 1
fi
if [ ! -f "$target" ]; then
  echo "run: $target: File not found" >&2
  exit 1
fi
exec_with_stdin() {
  if [ "$has_stdin" -eq 1 ]; then
    printf '%s' "$stdin_val" | "$@"
  else
    "$@"
  fi
}
case "$target" in
  *.py)
    if command -v python3 >/dev/null 2>&1; then exec_with_stdin python3 "$target"; else exec_with_stdin python "$target"; fi
    ;;
  *.js)
    exec_with_stdin node "$target"
    ;;
  *.cpp|*.cc|*.cxx)
    out="/tmp/.devsync-run-$$"
    g++ "$target" -o "$out" && exec_with_stdin "$out"
    rc=$?
    rm -f "$out"
    exit $rc
    ;;
  *.java)
    dir=$(dirname "$target")
    cls=$(basename "$target" .java)
    javac -d /tmp "$target" && exec_with_stdin java -cp "/tmp:$dir" "$cls"
    ;;
  *)
    echo "run: unsupported file type: $target" >&2
    exit 1
    ;;
esac
`;

async function ensureContainerRunHelper(container, user = 'dev') {
  try {
    const encoded = Buffer.from(CONTAINER_RUN_SCRIPT, 'utf8').toString('base64');
    const setupExec = await container.exec({
      Cmd: [
        '/bin/sh',
        '-c',
        `mkdir -p /tmp/.devsync-bin && printf '%s' '${encoded}' | base64 -d > /tmp/.devsync-bin/run && chmod 755 /tmp/.devsync-bin/run`,
      ],
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
      User: user,
    });
    await setupExec.start({});
  } catch {
    // Non-fatal: container shell still works with native commands
  }
}

async function runVirtualFile(session, targetArg, stdin, promptBefore, cmdLabel = 'run') {
  if (!targetArg) {
    return {
      text: `Usage: ${cmdLabel} <file> [--stdin "input"]`,
      isError: true,
      clear: false,
      prompt: promptBefore,
    };
  }

  const targetPath = normalizeVirtualPath(session.cwd, targetArg);
  const tree = await buildProjectTreeIndex(session.projectId);
  const node = tree.nodeByPath.get(targetPath);
  if (!node || node.type !== 'file') {
    return {
      text: `${cmdLabel}: ${targetArg}: File not found`,
      isError: true,
      clear: false,
      prompt: promptBefore,
    };
  }

  try {
    const { execution, langConfig } = await activeDeps.executeFilePipeline({
      projectId: session.projectId,
      fileId: node.id,
      userId: session.userId,
      userName: session.userName,
      stdin,
      fileNode: node,
    });

    const parts = [
      `[${langConfig.label} · ${execution.backend}] Running ${targetPath}...`,
    ];
    if (execution.stdout) parts.push(execution.stdout.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, ''));
    if (execution.compileOutput) {
      parts.push(`\x1b[33m${execution.compileOutput.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, '')}\x1b[0m`);
    }
    if (execution.stderr) {
      parts.push(`\x1b[31m${execution.stderr.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, '')}\x1b[0m`);
    }
    const timeSec =
      execution.time !== null && execution.time !== undefined
        ? ` (${Number(execution.time).toFixed(2)}s)`
        : '';
    const exitCode = execution.exitCode ?? (execution.status === 'success' ? 0 : 1);
    if (execution.status === 'success') {
      parts.push(`\x1b[32m✓ exited with code ${exitCode}${timeSec}\x1b[0m`);
    } else {
      parts.push(
        `\x1b[31m✗ ${execution.statusDescription || execution.status} (code ${exitCode})${timeSec}\x1b[0m`
      );
    }

    return {
      text: parts.join('\r\n'),
      isError: execution.status !== 'success',
      clear: false,
      prompt: promptBefore,
      execution,
    };
  } catch (err) {
    const code = err?.code || 'EXECUTION_FAILED';
    const msg = err?.message || 'Execution failed';
    return {
      text: `\x1b[31m[${code}] ${msg}\x1b[0m`,
      isError: true,
      clear: false,
      prompt: promptBefore,
    };
  }
}

function parseRunArgs(args) {
  let targetArg = null;
  let stdin = '';
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--stdin' && i + 1 < args.length) {
      stdin = args[i + 1];
      i += 1;
    } else if (a.startsWith('--stdin=')) {
      stdin = a.slice('--stdin='.length);
    } else if ((a === '-o' || a === '--output') && i + 1 < args.length) {
      i += 1;
    } else if (a.startsWith('-')) {
      continue;
    } else if (!targetArg) {
      targetArg = a;
    }
  }
  return { targetArg, stdin };
}

async function executeVirtualCommand(session, rawLine, role) {
  const trimmed = rawLine.trim();
  const promptBefore = formatPrompt(session.projectSlug, session.cwd);

  if (!trimmed) {
    return { text: '', isError: false, clear: false, prompt: promptBefore };
  }

  session.history.push(trimmed);
  if (session.history.length > 100) {
    session.history.shift();
  }

  const tokens = parseShellCommand(trimmed);
  const cmd = (tokens[0] || '').toLowerCase();
  const args = tokens.slice(1);

  switch (cmd) {
    case 'clear':
      return { text: '', isError: false, clear: true, prompt: promptBefore };

    case 'help':
      return {
        text: [
          'DevSync Virtual Shell commands:',
          '  help                         List available commands',
          '  ls [path]                    List directory contents (folders end with /)',
          '  cd [path]                    Change working directory',
          '  pwd                          Print current working directory',
          '  cat <file>                   Print live file contents',
          '  tree [path]                  Display folder tree',
          '  run <file> [--stdin "text"]  Execute a file (.py, .js, .java, .cpp)',
          '  python / python3 <file>      Execute a Python file',
          '  node <file>                  Execute a JavaScript file',
          '  java <file>                  Execute a Java file',
          '  g++ <file>                   Compile and run a C++ file',
          '  echo <text...>               Print arguments to output',
          '  history                      Show session command history',
          '  whoami                       Show current user & role',
          '  clear                        Clear terminal output',
        ].join('\r\n'),
        isError: false,
        clear: false,
        prompt: promptBefore,
      };

    case 'pwd':
      return { text: session.cwd, isError: false, clear: false, prompt: promptBefore };

    case 'whoami':
      return {
        text: `${session.userName} (${role})`,
        isError: false,
        clear: false,
        prompt: promptBefore,
      };

    case 'echo':
      return { text: args.join(' '), isError: false, clear: false, prompt: promptBefore };

    case 'history':
      return {
        text:
          session.history.length > 0
            ? session.history.map((item, idx) => `  ${idx + 1}  ${item}`).join('\r\n')
            : '(no commands recorded yet)',
        isError: false,
        clear: false,
        prompt: promptBefore,
      };

    case 'cd': {
      const target = args[0] || '/';
      const nextPath = normalizeVirtualPath(session.cwd, target);
      if (nextPath === '/') {
        session.cwd = '/';
        return {
          text: '',
          isError: false,
          clear: false,
          prompt: formatPrompt(session.projectSlug, session.cwd),
        };
      }
      const tree = await buildProjectTreeIndex(session.projectId);
      const node = tree.nodeByPath.get(nextPath);
      if (!node) {
        return {
          text: `cd: ${target}: No such file or directory`,
          isError: true,
          clear: false,
          prompt: promptBefore,
        };
      }
      if (node.type !== 'folder') {
        return {
          text: `cd: ${target}: Not a directory`,
          isError: true,
          clear: false,
          prompt: promptBefore,
        };
      }
      session.cwd = nextPath;
      return {
        text: '',
        isError: false,
        clear: false,
        prompt: formatPrompt(session.projectSlug, session.cwd),
      };
    }

    case 'ls': {
      const targetPath = normalizeVirtualPath(session.cwd, args[0]);
      const tree = await buildProjectTreeIndex(session.projectId);
      let children;
      if (targetPath === '/') {
        children = tree.childrenByParent.get('root') || [];
      } else {
        const node = tree.nodeByPath.get(targetPath);
        if (!node) {
          return {
            text: `ls: ${args[0]}: No such file or directory`,
            isError: true,
            clear: false,
            prompt: promptBefore,
          };
        }
        if (node.type === 'file') {
          const lang = getLanguageByKey(node.language)?.label || node.language;
          return {
            text: `${node.name}  [${lang}]`,
            isError: false,
            clear: false,
            prompt: promptBefore,
          };
        }
        children = tree.childrenByParent.get(node.id) || [];
      }

      if (children.length === 0) {
        return { text: '(empty directory)', isError: false, clear: false, prompt: promptBefore };
      }
      const listing = children.map((child) => {
        if (child.type === 'folder') return `${child.name}/`;
        const label = getLanguageByKey(child.language)?.label || child.language;
        return `${child.name}  [${label}]`;
      });
      return { text: listing.join('\r\n'), isError: false, clear: false, prompt: promptBefore };
    }

    case 'tree': {
      const targetPath = normalizeVirtualPath(session.cwd, args[0]);
      const tree = await buildProjectTreeIndex(session.projectId);
      let rootNodeId = null;
      if (targetPath !== '/') {
        const targetNode = tree.nodeByPath.get(targetPath);
        if (!targetNode) {
          return {
            text: `tree: ${args[0]}: No such directory`,
            isError: true,
            clear: false,
            prompt: promptBefore,
          };
        }
        if (targetNode.type !== 'folder') {
          return {
            text: `tree: ${args[0]}: Not a directory`,
            isError: true,
            clear: false,
            prompt: promptBefore,
          };
        }
        rootNodeId = targetNode.id;
      }
      const lines = renderTreeLines(tree.childrenByParent, rootNodeId);
      const output = [targetPath, ...(lines.length ? lines : ['(empty)'])].join('\r\n');
      return { text: output, isError: false, clear: false, prompt: promptBefore };
    }

    case 'cat': {
      const targetArg = args[0];
      if (!targetArg) {
        return { text: 'Usage: cat <file>', isError: true, clear: false, prompt: promptBefore };
      }
      const targetPath = normalizeVirtualPath(session.cwd, targetArg);
      const tree = await buildProjectTreeIndex(session.projectId);
      const node = tree.nodeByPath.get(targetPath);
      if (!node) {
        return {
          text: `cat: ${targetArg}: No such file`,
          isError: true,
          clear: false,
          prompt: promptBefore,
        };
      }
      if (node.type !== 'file') {
        return {
          text: `cat: ${targetArg}: Is a directory`,
          isError: true,
          clear: false,
          prompt: promptBefore,
        };
      }
      const live = activeDeps.yjsManager.getLiveContent(node.id);
      const content = live !== null ? live : node.content || '';
      return {
        text: content.replace(/\r?\n/g, '\r\n'),
        isError: false,
        clear: false,
        prompt: promptBefore,
      };
    }

    case 'run': {
      const { targetArg, stdin } = parseRunArgs(args);
      return runVirtualFile(session, targetArg, stdin, promptBefore, 'run');
    }

    case 'python':
    case 'python3':
    case 'node':
    case 'java':
    case 'g++': {
      const { targetArg, stdin } = parseRunArgs(args);
      const resolvedArg =
        cmd === 'java' && targetArg && !targetArg.includes('.')
          ? `${targetArg}.java`
          : targetArg;
      return runVirtualFile(session, resolvedArg, stdin, promptBefore, cmd);
    }

    default:
      return {
        text: `command not found: ${cmd} (type "help" for available commands)`,
        isError: true,
        clear: false,
        prompt: promptBefore,
      };
  }
}

export function registerTerminalHandlers(socket, resolveSocketRole) {
  socket.on(SOCKET_EVENTS.TERMINAL_OPEN, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.TERMINAL_OPEN], payload);
    if (!validated.ok) return ack?.(validated);

    const { projectId, cols, rows, mode: requestedMode } = validated.data;
    const role = await resolveSocketRole(socket, projectId);
    if (!role) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'Project not found' });
    }
    if (!['owner', 'editor'].includes(role)) {
      return ack?.({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Interactive terminal sessions require Editor or Owner access.',
      });
    }

    const project = isUuid(projectId)
      ? await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } })
      : null;
    const projectSlug = makeSlug(project?.name || 'workspace');

    const wantContainerOnly = requestedMode === 'container' || requestedMode === 'pty';
    const wantVirtualOnly = requestedMode === 'virtual';

    const projectEnv = wantVirtualOnly ? { configured: false } : await activeDeps.getProjectEnvironment(projectId);
    const envReady = Boolean(projectEnv?.configured && projectEnv.status === 'ready' && projectEnv.imageTag);

    if (wantContainerOnly && !envReady) {
      return ack?.({
        ok: false,
        code: 'ENV_NOT_READY',
        message:
          'Shared environment is not built and ready. Configure and build an environment first to attach a container shell.',
      });
    }

    const tryContainer = !wantVirtualOnly && envReady;
    if (tryContainer) {
      const dockerAvailable = await activeDeps.isDockerRunning();
      if (!dockerAvailable) {
        if (wantContainerOnly) {
          return ack?.({
            ok: false,
            code: 'DOCKER_UNAVAILABLE',
            message: 'Docker daemon is unavailable. Container PTY terminal cannot start; keeping virtual shell.',
          });
        }
      } else {
        const currentPtyCount = countProjectPtySessions(projectId);
        const existingSameProject = sessions.get(socket.id);
        const alreadyOwnsPty =
          existingSameProject &&
          existingSameProject.projectId === projectId &&
          existingSameProject.mode === 'container';

        if (!alreadyOwnsPty && currentPtyCount >= LIMITS.TERMINAL_MAX_PTY_PER_PROJECT) {
          if (wantContainerOnly) {
            return ack?.({
              ok: false,
              code: 'LIMIT_EXCEEDED',
              message: `Maximum ${LIMITS.TERMINAL_MAX_PTY_PER_PROJECT} concurrent container terminal sessions reached for this project.`,
            });
          }
        } else {
          try {
            closeTerminalSessionForSocket(socket.id);
            const workspaceDir = await activeDeps.syncProjectWorkspace(projectId);
            const container = await activeDeps.ensureIsolatedProjectContainer(
              projectId,
              projectEnv,
              workspaceDir
            );
            await ensureContainerRunHelper(container, projectEnv.containerUser || 'dev');

            const containerEnvEntries = Object.entries(projectEnv.envVars || {}).map(
              ([k, v]) => `${k}=${v}`
            );
            containerEnvEntries.push(
              'PATH=/tmp/.devsync-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
              `PS1=${projectSlug}:\\w $ `
            );

            const exec = await container.exec({
              Cmd: [
                '/bin/sh',
                '-c',
                'if command -v bash >/dev/null 2>&1; then exec bash --norc --noprofile; else exec /bin/sh; fi',
              ],
              AttachStdin: true,
              AttachStdout: true,
              AttachStderr: true,
              Tty: true,
              User: projectEnv.containerUser || 'dev',
              WorkingDir: '/workspace',
              Env: containerEnvEntries,
            });

            const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
            await exec.resize({ h: rows, w: cols }).catch(() => {});

            const ptySession = {
              socket,
              socketId: socket.id,
              projectId,
              projectSlug,
              userId: socket.data.user.id,
              userName: socket.data.user.name,
              mode: 'container',
              cwd: '/workspace',
              cols,
              rows,
              history: [],
              exec,
              stream,
              idleTimer: null,
              syncTimer: null,
            };

            sessions.set(socket.id, ptySession);
            resetPtyIdleTimer(ptySession);

            stream.on('data', (chunk) => {
              resetPtyIdleTimer(ptySession);
              schedulePtySyncBack(ptySession);
              socket.emit(SOCKET_EVENTS.TERMINAL_OUTPUT, {
                projectId,
                mode: 'container',
                data: chunk.toString('utf8'),
              });
            });

            stream.on('end', () => {
              const active = sessions.get(socket.id);
              if (active === ptySession) {
                closeTerminalSessionForSocket(socket.id);
                socket.emit(SOCKET_EVENTS.TERMINAL_CLOSED, {
                  projectId,
                  code: 0,
                  reason: 'EOF',
                });
              }
            });

            const readyPayload = {
              projectId,
              mode: 'container',
              cwd: '/workspace',
              prompt: '/workspace $ ',
            };
            socket.emit(SOCKET_EVENTS.TERMINAL_READY, readyPayload);
            return ack?.({ ok: true, ...readyPayload });
          } catch (err) {
            if (wantContainerOnly) {
              return ack?.({
                ok: false,
                code: 'DOCKER_UNAVAILABLE',
                message: `Failed to attach container PTY: ${err.message}`,
              });
            }
          }
        }
      }
    }

    // Virtual shell fallback / default mode
    const prev = sessions.get(socket.id);
    const preservedCwd = prev && prev.projectId === projectId && prev.mode === 'virtual' ? prev.cwd : '/';
    const preservedHistory = prev && prev.projectId === projectId && prev.mode === 'virtual' ? prev.history : [];
    if (prev && prev.mode === 'container') {
      closeTerminalSessionForSocket(socket.id);
    }

    const virtualSession = {
      socket,
      socketId: socket.id,
      projectId,
      projectSlug,
      userId: socket.data.user.id,
      userName: socket.data.user.name,
      mode: 'virtual',
      cwd: preservedCwd,
      cols,
      rows,
      history: preservedHistory,
      exec: null,
      stream: null,
      idleTimer: null,
      syncTimer: null,
    };

    sessions.set(socket.id, virtualSession);
    const prompt = formatPrompt(projectSlug, virtualSession.cwd);
    const readyPayload = {
      projectId,
      mode: 'virtual',
      cwd: virtualSession.cwd,
      prompt,
    };
    socket.emit(SOCKET_EVENTS.TERMINAL_READY, readyPayload);
    return ack?.({ ok: true, ...readyPayload });
  });

  socket.on(SOCKET_EVENTS.TERMINAL_INPUT, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.TERMINAL_INPUT], payload);
    if (!validated.ok) return ack?.(validated);

    const session = sessions.get(socket.id);
    if (!session) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'No active terminal session' });
    }

    const role = socket.data.roles?.[session.projectId] ?? (await resolveSocketRole(socket, session.projectId));
    if (!role || !['owner', 'editor'].includes(role)) {
      closeTerminalSessionForSocket(socket.id);
      socket.emit(SOCKET_EVENTS.TERMINAL_CLOSED, {
        projectId: session.projectId,
        code: 0,
        reason: 'FORBIDDEN',
      });
      return ack?.({
        ok: false,
        code: 'FORBIDDEN',
        message: 'Terminal input requires Editor or Owner access.',
      });
    }

    if (session.mode === 'container') {
      if (!ptyInputThrottle.allow(socket.id)) {
        return ack?.({
          ok: false,
          code: 'RATE_LIMITED',
          message: 'Terminal input rate limit exceeded.',
        });
      }
      resetPtyIdleTimer(session);
      session.stream.write(validated.data.data);
      return ack?.({ ok: true, mode: 'container' });
    }

    // Virtual shell mode
    if (!virtualCommandThrottle.allow(socket.id)) {
      return ack?.({
        ok: false,
        code: 'RATE_LIMITED',
        message: `Virtual terminal rate limit exceeded (max ${LIMITS.TERMINAL_VIRTUAL_RATE_LIMIT} commands / 10s).`,
      });
    }

    const raw = validated.data.data;
    if (raw === '\u0003') {
      const prompt = formatPrompt(session.projectSlug, session.cwd);
      socket.emit(SOCKET_EVENTS.TERMINAL_OUTPUT, {
        projectId: session.projectId,
        mode: 'virtual',
        data: `^C\r\n${prompt}`,
        cwd: session.cwd,
        prompt,
      });
      return ack?.({ ok: true, mode: 'virtual', cwd: session.cwd, prompt });
    }

    const cleanLine = raw.replace(/\r?\n$/, '');
    if (cleanLine.length > LIMITS.TERMINAL_VIRTUAL_LINE_MAX_CHARS) {
      return ack?.({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: `Command exceeds ${LIMITS.TERMINAL_VIRTUAL_LINE_MAX_CHARS} character limit.`,
      });
    }

    const result = await executeVirtualCommand(session, cleanLine, role);
    if (result.clear) {
      socket.emit(SOCKET_EVENTS.TERMINAL_OUTPUT, {
        projectId: session.projectId,
        mode: 'virtual',
        clear: true,
        data: result.prompt,
        cwd: session.cwd,
        prompt: result.prompt,
      });
      return ack?.({ ok: true, mode: 'virtual', clear: true, cwd: session.cwd, prompt: result.prompt });
    }

    const outBody = result.text ? `${result.text}\r\n` : '';
    const formattedOut =
      result.isError && result.text && !result.text.includes('\x1b[')
        ? `\x1b[31m${result.text}\x1b[0m\r\n`
        : outBody;

    socket.emit(SOCKET_EVENTS.TERMINAL_OUTPUT, {
      projectId: session.projectId,
      mode: 'virtual',
      data: `${formattedOut}${result.prompt}`,
      cwd: session.cwd,
      prompt: result.prompt,
      isError: result.isError,
    });

    return ack?.({
      ok: true,
      mode: 'virtual',
      cwd: session.cwd,
      prompt: result.prompt,
      isError: result.isError,
      ...(result.execution ? { executionId: result.execution.id } : {}),
    });
  });

  socket.on(SOCKET_EVENTS.TERMINAL_RESIZE, async (payload = {}, ack) => {
    const validated = validateSocketPayload(SOCKET_SCHEMAS[SOCKET_EVENTS.TERMINAL_RESIZE], payload);
    if (!validated.ok) return ack?.(validated);

    const session = sessions.get(socket.id);
    if (!session) {
      return ack?.({ ok: false, code: 'NOT_FOUND', message: 'No active terminal session' });
    }

    session.cols = validated.data.cols;
    session.rows = validated.data.rows;

    if (session.mode === 'container' && session.exec) {
      resetPtyIdleTimer(session);
      await session.exec.resize({ h: validated.data.rows, w: validated.data.cols }).catch(() => {});
    }
    return ack?.({ ok: true, cols: session.cols, rows: session.rows, mode: session.mode });
  });

  socket.on(SOCKET_EVENTS.TERMINAL_CLOSE, (_payload = {}, ack) => {
    const existing = closeTerminalSessionForSocket(socket.id);
    if (existing) {
      socket.emit(SOCKET_EVENTS.TERMINAL_CLOSED, {
        projectId: existing.projectId,
        code: 0,
        reason: 'CLOSED',
      });
    }
    return ack?.({ ok: true });
  });
}
