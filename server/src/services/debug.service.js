import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import prisma from '../db/prisma.js';
import { docker, isDockerRunning } from '../config/docker.js';
import { RUNTIMES } from '../constants/runtimes.js';
import { getLanguageByKey } from '../constants/languages.js';
import { LIMITS } from '../constants/limits.js';
import { findNodeById, getFileBreakpoints } from '../repositories/node.repo.js';
import {
  createDebugSession as createDebugSessionRepo,
  getActiveDebugSession,
  stopDebugSession as stopDebugSessionRepo,
  updateDebugSessionState,
  markInterruptedDebugSessionsFailed,
} from '../repositories/debug.repo.js';
import { markInterruptedEnvBuildsFailed } from '../repositories/environment.repo.js';
import { getProjectEnvironment } from './environment.service.js';
import {
  syncProjectWorkspace,
  ensureIsolatedProjectContainer,
  touchProjectContainerActivity,
} from './containerRunner.service.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { computeNodePath } from '../utils/treeUtils.js';
import ApiError from '../utils/ApiError.js';

export const WHITELISTED_DAP_COMMANDS = new Set([
  'continue',
  'next',
  'stepIn',
  'stepOut',
  'pause',
  'stackTrace',
  'scopes',
  'variables',
  'evaluate',
  'restart',
  'terminate',
]);

/** @type {Map<string, any>} sessionId -> DapRuntime */
export const dapRuntimes = new Map();

/** @type {Map<string, string>} projectId -> active sessionId */
const projectToSession = new Map();

const defaultDeps = {
  docker,
  isDockerRunning,
  getProjectEnvironment,
  syncProjectWorkspace,
  ensureIsolatedProjectContainer,
  yjsManager,
  getMaxDurationMs: () => {
    const parsed = parseInt(process.env.DEBUG_MAX_MS, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : LIMITS.DEBUG_MAX_DURATION_MS;
  },
  getIdleTimeoutMs: () => {
    const parsed = parseInt(process.env.DEBUG_IDLE_MS, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : LIMITS.DEBUG_IDLE_TIMEOUT_MS;
  },
  getRequestTimeoutMs: () => {
    const parsed = parseInt(process.env.DAP_REQUEST_TIMEOUT_MS, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 8000;
  },
};

let activeDeps = { ...defaultDeps };

export function setDebugDependencies(overrides) {
  activeDeps = overrides ? { ...defaultDeps, ...overrides } : { ...defaultDeps };
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function truncateString(val, maxBytes = LIMITS.DEBUG_MAX_VALUE_BYTES) {
  const s = String(val ?? '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  return `${buf.subarray(0, maxBytes).toString('utf8')}… [truncated]`;
}

function appendCappedOutput(existing, incoming) {
  const combined = existing + incoming;
  const buf = Buffer.from(combined, 'utf8');
  if (buf.length <= LIMITS.DEBUG_MAX_OUTPUT_BYTES) return combined;
  return buf.subarray(buf.length - LIMITS.DEBUG_MAX_OUTPUT_BYTES).toString('utf8');
}

/**
 * Encodes a DAP JSON message with Content-Length framing (Blueprint Section 9.5)
 */
export function encodeDapMessage(payload) {
  const body = JSON.stringify(payload);
  const byteLen = Buffer.byteLength(body, 'utf8');
  return Buffer.from(`Content-Length: ${byteLen}\r\n\r\n${body}`, 'utf8');
}

/**
 * Streaming Content-Length DAP frame parser
 */
export class DapMessageParser {
  constructor(onMessage) {
    this.buffer = Buffer.alloc(0);
    this.onMessage = onMessage;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.buffer = Buffer.concat([this.buffer, buf]);

    while (true) {
      let sepIndex = this.buffer.indexOf('\r\n\r\n');
      let sepLength = 4;
      if (sepIndex === -1) {
        sepIndex = this.buffer.indexOf('\n\n');
        sepLength = 2;
      }
      if (sepIndex === -1) break;

      const headerStr = this.buffer.subarray(0, sepIndex).toString('utf8');
      const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!lenMatch) {
        // Discard corrupted header prefix
        this.buffer = this.buffer.subarray(sepIndex + sepLength);
        continue;
      }

      const contentLength = parseInt(lenMatch[1], 10);
      const bodyStart = sepIndex + sepLength;
      if (this.buffer.length < bodyStart + contentLength) break;

      const bodyBuf = this.buffer.subarray(bodyStart, bodyStart + contentLength);
      this.buffer = this.buffer.subarray(bodyStart + contentLength);

      try {
        const msg = JSON.parse(bodyBuf.toString('utf8'));
        this.onMessage(msg);
      } catch {
        // Ignore malformed JSON frame
      }
    }
  }
}

/**
 * Normalizes breakpoints input to structured breakpoint records (Blueprint Section 7.8 & 13.1).
 * Preserves condition, logMessage, enabled, verified.
 */
export function normalizeBreakpoints(rawBreakpoints = [], totalLines = 1000) {
  if (!Array.isArray(rawBreakpoints)) return [];

  return rawBreakpoints
    .slice(0, LIMITS.DEBUG_MAX_BREAKPOINTS_PER_FILE)
    .map((bp) => {
      if (typeof bp === 'number') {
        return {
          line: Math.max(1, Math.min(bp, totalLines)),
          condition: null,
          logMessage: null,
          enabled: true,
          verified: true,
        };
      }
      if (typeof bp === 'object' && bp !== null && typeof bp.line === 'number') {
        return {
          line: Math.max(1, Math.min(bp.line, totalLines)),
          condition: bp.condition || null,
          logMessage: bp.logMessage || null,
          enabled: bp.enabled !== false,
          verified: true,
        };
      }
      return null;
    })
    .filter(Boolean);
}

/**
 * Retained helper for baseline unit compatibility (static extraction when needed).
 */
export function initializeDebugSession({ sourceCode, fileName, breakpoints = [] }) {
  const lines = (sourceCode || '').split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const normalizedBp = normalizeBreakpoints(breakpoints, totalLines);
  const firstBp = normalizedBp.find((b) => b.enabled !== false) || normalizedBp[0];
  const currentLine = firstBp ? firstBp.line : 1;

  const variables = { scope: 'local' };
  lines.forEach((lineText, idx) => {
    if (idx + 1 > currentLine) return;
    const match = lineText.match(/(?:const|let|var|def|\$)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/);
    if (match?.[1]) variables[match[1]] = 'undefined';
  });

  const callStack = [
    { id: 1, name: '<module>', file: fileName, line: currentLine, column: 1 },
  ];

  return {
    breakpoints: normalizedBp,
    currentLine,
    variables,
    callStack,
  };
}

/**
 * Resolves DAP adapter binary + launch configuration inside the isolated container (Blueprint Section 9.5)
 */
export function getDapAdapterPlan({ language, relPath, args = [], stopOnEntry = true }) {
  const argsList = Array.isArray(args) ? args : args ? [String(args)] : [];
  const workspaceProgram = `/workspace/${relPath}`;

  switch (language) {
    case 'javascript':
      return {
        adapterId: 'pwa-node',
        adapterLabel: 'js-debug',
        preCompileCmd: null,
        adapterCmd: ['node', '/opt/devsync/dap/js-debug/src/dapDebugServer.js'],
        launchArgs: {
          type: 'pwa-node',
          request: 'launch',
          name: 'DevSync JS',
          program: workspaceProgram,
          cwd: '/workspace',
          sourceMaps: false,
          stopOnEntry: Boolean(stopOnEntry),
          args: argsList,
          console: 'internalConsole',
        },
      };
    case 'python':
      return {
        adapterId: 'debugpy',
        adapterLabel: 'debugpy',
        preCompileCmd: null,
        adapterCmd: ['python3', '-m', 'debugpy.adapter'],
        launchArgs: {
          type: 'python',
          request: 'launch',
          name: 'DevSync Python',
          program: workspaceProgram,
          cwd: '/workspace',
          justMyCode: true,
          stopOnEntry: Boolean(stopOnEntry),
          redirectOutput: true,
          args: argsList,
          console: 'internalConsole',
        },
      };
    case 'java': {
      const mainClass = path.basename(relPath, path.extname(relPath)) || 'Main';
      return {
        adapterId: 'java',
        adapterLabel: 'jdb-dap',
        preCompileCmd: ['sh', '-c', `mkdir -p /tmp/debug-out && javac -g -d /tmp/debug-out ${shellQuote(relPath)}`],
        adapterCmd: ['python3', '/opt/devsync/dap/java_dap.py'],
        launchArgs: {
          type: 'java',
          request: 'launch',
          name: 'DevSync Java',
          program: workspaceProgram,
          mainClass,
          classPaths: ['/tmp/debug-out'],
          cwd: '/workspace',
          stopOnEntry: Boolean(stopOnEntry),
          args: argsList,
        },
      };
    }
    case 'cpp':
      return {
        adapterId: 'cppdbg',
        adapterLabel: 'GDB DAP',
        preCompileCmd: ['sh', '-c', `g++ -g -O0 ${shellQuote(relPath)} -o /tmp/a.out`],
        adapterCmd: ['gdb', '--interpreter=dap'],
        launchArgs: {
          type: 'cppdbg',
          request: 'launch',
          name: 'DevSync C++',
          program: '/tmp/a.out',
          cwd: '/workspace',
          stopAtEntry: Boolean(stopOnEntry),
          args: argsList,
        },
      };
    default:
      throw new ApiError(
        400,
        'LANGUAGE_NOT_DEBUGGABLE',
        `Language '${language}' does not support debugging`
      );
  }
}

function getDefaultDebugImage(language) {
  const lang = getLanguageByKey(language);
  const rt = lang?.envRuntime ? RUNTIMES[lang.envRuntime] : null;
  if (!rt) return 'node:20-bookworm-slim';
  return rt.image(rt.defaultVersion);
}

function createSingleDockerfileTar(content) {
  const contentBuf = Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  header.write('Dockerfile', 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'utf8');
  header.write('0000000\0', 108, 8, 'utf8');
  header.write('0000000\0', 116, 8, 'utf8');
  header.write(contentBuf.length.toString(8).padStart(11, '0') + ' ', 124, 12, 'utf8');
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + ' ', 136, 12, 'utf8');
  header.fill(32, 148, 156);
  header.write('0', 156, 1, 'utf8');
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  const paddingLen = (512 - (contentBuf.length % 512)) % 512;
  return Buffer.concat([header, contentBuf, Buffer.alloc(paddingLen), Buffer.alloc(1024)]);
}

const JAVA_DAP_PY = `import json, os, re, subprocess, sys, threading, time

write_lock = threading.Lock()
seq_lock = threading.Lock()
out_seq = 1

def next_seq():
    global out_seq
    with seq_lock:
        s = out_seq
        out_seq += 1
        return s

def send_msg(obj):
    if 'seq' not in obj:
        obj['seq'] = next_seq()
    body = json.dumps(obj).encode('utf-8')
    header = f'Content-Length: {len(body)}\\r\\n\\r\\n'.encode('ascii')
    with write_lock:
        sys.stdout.buffer.write(header + body)
        sys.stdout.buffer.flush()

def send_resp(req, success=True, body=None, message=None):
    resp = {'type': 'response', 'request_seq': req['seq'], 'command': req['command'], 'success': success}
    if body is not None:
        resp['body'] = body
    if message is not None:
        resp['message'] = message
    send_msg(resp)

def send_evt(event, body=None):
    evt = {'type': 'event', 'event': event}
    if body is not None:
        evt['body'] = body
    send_msg(evt)

class JdbBridge:
    def __init__(self):
        self.proc = None
        self.launch_args = {}
        self.breakpoints = []
        self.current_line = 1
        self.cmd_lock = threading.Lock()
        self.capture_lock = threading.Lock()
        self.capture_lines = None
        self.capture_event = None
        self.running = False
        self.exited = False

    def send_jdb(self, cmd, wait_prompt=False, timeout=2.0):
        if not self.proc or self.proc.poll() is not None:
            return []
        if wait_prompt:
            ev = threading.Event()
            with self.capture_lock:
                self.capture_lines = []
                self.capture_event = ev
            self.proc.stdin.write(cmd + '\\n')
            self.proc.stdin.flush()
            ev.wait(timeout)
            with self.capture_lock:
                lines = list(self.capture_lines or [])
                self.capture_lines = None
                self.capture_event = None
            return lines
        self.proc.stdin.write(cmd + '\\n')
        self.proc.stdin.flush()
        return []

    def start_jdb(self):
        cp = ':'.join(self.launch_args.get('classPaths') or ['/tmp/debug-out'])
        main_cls = self.launch_args.get('mainClass') or 'Main'
        cwd = self.launch_args.get('cwd') or '/workspace'
        args = [str(a) for a in (self.launch_args.get('args') or [])]
        cmd = ['jdb', '-classpath', cp, main_cls] + args
        self.proc = subprocess.Popen(
            cmd, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, bufsize=1
        )
        threading.Thread(target=self._read_loop, daemon=True).start()
        time.sleep(0.25)
        if self.launch_args.get('stopOnEntry'):
            self.send_jdb(f'stop in {main_cls}.main')
        for bp in self.breakpoints:
            self.send_jdb(f'stop at {main_cls}:{bp["line"]}')
        self.running = True
        self.send_jdb('run')

    def _read_loop(self):
        buf = ''
        while self.proc:
            ch = self.proc.stdout.read(1)
            if not ch:
                break
            buf += ch
            if ch == '\\n':
                line = buf.rstrip('\\r\\n')
                buf = ''
                self._handle_line(line)
            elif buf.endswith('main[1] ') or buf.endswith('> '):
                with self.capture_lock:
                    if self.capture_event:
                        self.capture_event.set()
                buf = ''
        if not self.exited:
            self.exited = True
            send_evt('exited', {'exitCode': 0})
            send_evt('terminated')

    def _handle_line(self, line):
        clean = re.sub(r'^(?:main\\[\\d+\\]|>)\\s*', '', line).strip()
        with self.capture_lock:
            if self.capture_lines is not None and self.capture_event is not None:
                self.capture_lines.append(clean)
                return
        if not clean:
            return
        if 'The application exited' in clean:
            self.exited = True
            send_evt('exited', {'exitCode': 0})
            send_evt('terminated')
            return
        m = re.search(r'(Breakpoint hit|Step completed):.*line=(\\d+)', clean)
        if m:
            self.current_line = int(m.group(2))
            reason = 'breakpoint' if m.group(1) == 'Breakpoint hit' else 'step'
            send_evt('stopped', {'reason': reason, 'threadId': 1, 'allThreadsStopped': True})
            return
        if clean.startswith(('Initializing jdb', 'Set breakpoint', 'Set deferred breakpoint', 'Unable to set', '> ', 'VM Started')):
            return
        send_evt('output', {'category': 'stdout', 'output': clean + '\\n'})

bridge = JdbBridge()

def read_dap_msg():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return None
        if line in (b'\\r\\n', b'\\n'):
            break
        if b':' in line:
            k, v = line.decode('ascii', 'ignore').split(':', 1)
            headers[k.strip().lower()] = v.strip()
    length = int(headers.get('content-length', '0'))
    if length <= 0:
        return None
    payload = sys.stdin.buffer.read(length)
    return json.loads(payload.decode('utf-8'))

while True:
    req = read_dap_msg()
    if not req:
        break
    cmd = req.get('command')
    args = req.get('arguments') or {}
    if cmd == 'initialize':
        send_resp(req, True, {'supportsConfigurationDoneRequest': True})
        send_evt('initialized')
    elif cmd == 'launch':
        bridge.launch_args = args
        send_resp(req, True, {})
    elif cmd == 'setBreakpoints':
        bps = [{'line': int(b['line'])} for b in (args.get('breakpoints') or []) if b.get('line')]
        bridge.breakpoints = bps
        if bridge.proc and bridge.proc.poll() is None:
            main_cls = bridge.launch_args.get('mainClass') or 'Main'
            for bp in bps:
                bridge.send_jdb(f'stop at {main_cls}:{bp["line"]}')
        send_resp(req, True, {'breakpoints': [{'verified': True, 'line': b['line']} for b in bps]})
    elif cmd == 'configurationDone':
        send_resp(req, True, {})
        bridge.start_jdb()
    elif cmd == 'continue':
        send_resp(req, True, {'allThreadsContinued': True})
        bridge.send_jdb('cont')
    elif cmd == 'next':
        send_resp(req, True, {})
        bridge.send_jdb('next')
    elif cmd == 'stepIn':
        send_resp(req, True, {})
        bridge.send_jdb('step')
    elif cmd == 'stepOut':
        send_resp(req, True, {})
        bridge.send_jdb('step up')
    elif cmd == 'stackTrace':
        lines = bridge.send_jdb('where', wait_prompt=True)
        frames = []
        prog = bridge.launch_args.get('program') or '/workspace/Main.java'
        for idx, l in enumerate(lines, start=1):
            fm = re.match(r'^\\[(\\d+)\\]\\s+([^\\s]+)\\s+\\(([^:)]+):(\\d+)\\)', l)
            if fm:
                frames.append({
                    'id': idx,
                    'name': fm.group(2),
                    'source': {'name': fm.group(3), 'path': prog},
                    'line': int(fm.group(4)),
                    'column': 1,
                })
        if not frames:
            frames.append({'id': 1, 'name': 'main', 'source': {'path': prog}, 'line': bridge.current_line, 'column': 1})
        send_resp(req, True, {'stackFrames': frames, 'totalFrames': len(frames)})
    elif cmd == 'scopes':
        send_resp(req, True, {'scopes': [{'name': 'Locals', 'variablesReference': 1, 'expensive': False}]})
    elif cmd == 'variables':
        lines = bridge.send_jdb('locals', wait_prompt=True)
        vars_out = []
        for l in lines:
            if '=' in l and not l.startswith(('Method arguments', 'Local variables', 'No local')):
                k, v = l.split('=', 1)
                vars_out.append({'name': k.strip(), 'value': v.strip(), 'variablesReference': 0})
        send_resp(req, True, {'variables': vars_out})
    elif cmd == 'evaluate':
        expr = (args.get('expression') or '').strip()
        lines = bridge.send_jdb(f'print {expr}', wait_prompt=True)
        out = '\\n'.join(lines).strip()
        if '=' in out:
            out = out.split('=', 1)[1].strip()
        send_resp(req, True, {'result': out or '(no result)', 'variablesReference': 0})
    elif cmd == 'disconnect':
        try:
            bridge.send_jdb('quit')
            if bridge.proc:
                bridge.proc.terminate()
        except Exception:
            pass
        send_resp(req, True, {})
        break
    else:
        send_resp(req, True, {})
`;

const JAVA_DAP_PY_B64 = Buffer.from(JAVA_DAP_PY, 'utf8').toString('base64');

const DEFAULT_DAP_DOCKERFILES = {
  javascript: {
    tag: 'devsync-dap-node:20',
    dockerfile: [
      'FROM node:20-bookworm-slim',
      'RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*',
      'RUN mkdir -p /opt/devsync/dap/js-debug && curl -fsSL https://github.com/microsoft/vscode-js-debug/releases/download/v1.96.0/js-debug-dap-v1.96.0.tar.gz | tar -xz -C /opt/devsync/dap/js-debug --strip-components=1',
      'RUN id -u dev >/dev/null 2>&1 || useradd -m -u 1000 dev',
      'WORKDIR /workspace',
      'USER dev',
    ].join('\n'),
  },
  python: {
    tag: 'devsync-dap-python:3.12',
    dockerfile: [
      'FROM python:3.12-slim',
      'RUN (id -u dev >/dev/null 2>&1 || useradd -m -u 1000 dev || useradd -m dev) && pip install --no-cache-dir debugpy',
      'WORKDIR /workspace',
      'USER dev',
    ].join('\n'),
  },
  java: {
    tag: 'devsync-dap-java:21-jdb',
    dockerfile: [
      'FROM eclipse-temurin:21-jdk',
      'RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*',
      `RUN mkdir -p /opt/devsync/dap && printf '%s' '${JAVA_DAP_PY_B64}' | base64 -d > /opt/devsync/dap/java_dap.py && chmod 755 /opt/devsync/dap/java_dap.py`,
      'RUN id -u dev >/dev/null 2>&1 || useradd -m -u 1000 dev || useradd -m dev',
      'WORKDIR /workspace',
      'USER dev',
    ].join('\n'),
  },
  cpp: {
    tag: 'devsync-dap-cpp:13',
    dockerfile: [
      'FROM gcc:13',
      'RUN (id -u dev >/dev/null 2>&1 || useradd -m -u 1000 dev || useradd -m dev) && apt-get update && apt-get install -y --no-install-recommends gdb && rm -rf /var/lib/apt/lists/*',
      'WORKDIR /workspace',
      'USER dev',
    ].join('\n'),
  },
};

async function imageHasDapAdapter(projectId, imageTag, language) {
  if (
    activeDeps.ensureIsolatedProjectContainer !== defaultDeps.ensureIsolatedProjectContainer ||
    typeof activeDeps.docker?.getContainer !== 'function'
  ) {
    return true;
  }

  const checkCmd =
    language === 'python'
      ? ['python3', '-c', 'import debugpy']
      : language === 'cpp'
        ? ['sh', '-c', 'command -v gdb >/dev/null 2>&1']
        : language === 'javascript'
          ? ['test', '-f', '/opt/devsync/dap/js-debug/src/dapDebugServer.js']
          : language === 'java'
            ? ['test', '-f', '/opt/devsync/dap/java_dap.py']
            : null;
  if (!checkCmd) return true;

  try {
    const container = activeDeps.docker.getContainer(`devsync-${projectId}`);
    const info = await container.inspect();
    if (info?.State?.Running && info?.Config?.Image === imageTag) {
      const exec = await container.exec({
        Cmd: checkCmd,
        AttachStdout: false,
        AttachStderr: false,
        Tty: false,
        User: 'dev',
      });
      const stream = await exec.start({ hijack: false });
      await new Promise((resolve) => {
        stream.on('end', resolve);
        stream.on('close', resolve);
        stream.on('error', resolve);
        stream.resume?.();
      });
      const inspectExec = await exec.inspect();
      return (inspectExec?.ExitCode ?? 1) === 0;
    }
  } catch {
    // Fall through to default debug image if check cannot confirm adapter presence
  }
  return false;
}

async function ensureDefaultDebugImageReady(language, fallbackImage) {
  const spec = DEFAULT_DAP_DOCKERFILES[language];
  if (
    !spec ||
    activeDeps.ensureIsolatedProjectContainer !== defaultDeps.ensureIsolatedProjectContainer ||
    typeof activeDeps.docker?.getImage !== 'function' ||
    typeof activeDeps.docker?.buildImage !== 'function'
  ) {
    return fallbackImage;
  }

  try {
    await activeDeps.docker.getImage(spec.tag).inspect();
    return spec.tag;
  } catch {
    const tarBuf = createSingleDockerfileTar(spec.dockerfile);
    const buildStream = await activeDeps.docker.buildImage(Readable.from(tarBuf), {
      t: spec.tag,
    });
    if (activeDeps.docker.modem?.followProgress) {
      await new Promise((resolve, reject) => {
        activeDeps.docker.modem.followProgress(buildStream, (err, res) => {
          if (err) return reject(err);
          const buildErr = Array.isArray(res)
            ? res.find((item) => item?.error || item?.errorDetail?.message)
            : null;
          if (buildErr) {
            return reject(
              new Error(buildErr.errorDetail?.message || buildErr.error || 'Docker debug image build failed')
            );
          }
          return resolve(res);
        });
      });
    }
    return spec.tag;
  }
}

function emitToDebugRoom(io, sessionId, projectId, event, payload) {
  const emitter = io || global.io;
  if (!emitter) return;
  if (event === 'debug:started') {
    emitter.to(`project:${projectId}`).emit(event, { projectId, ...payload });
  } else if (event === 'debug:ended') {
    emitter.to(`project:${projectId}`).emit(event, { projectId, ...payload });
    emitter.to(`debug:${sessionId}`).emit(event, { projectId, ...payload });
  } else {
    emitter.to(`debug:${sessionId}`).emit(event, { projectId, ...payload });
  }
}

function sendDapRawRequest(runtime, command, args = {}) {
  return new Promise((resolve, reject) => {
    if (runtime.ended) {
      return reject(new ApiError(404, 'NOT_FOUND', 'Debug session has already ended'));
    }

    const seq = ++runtime.seq;
    const timeoutMs = activeDeps.getRequestTimeoutMs();
    const timer = setTimeout(() => {
      runtime.pendingRequests.delete(seq);
      reject(new ApiError(504, 'EXECUTION_FAILED', `DAP request '${command}' timed out.`));
    }, timeoutMs);
    timer.unref?.();

    runtime.pendingRequests.set(seq, { resolve, reject, timer, command });

    try {
      const frame = encodeDapMessage({
        seq,
        type: 'request',
        command,
        arguments: args,
      });
      runtime.stream.write(frame);
    } catch (err) {
      clearTimeout(timer);
      runtime.pendingRequests.delete(seq);
      reject(new ApiError(503, 'DOCKER_UNAVAILABLE', `Failed to write to DAP adapter: ${err.message}`));
    }
  });
}

async function runPreCompileStep(container, preCompileCmd, envList) {
  const exec = await container.exec({
    Cmd: preCompileCmd,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: 'dev',
    WorkingDir: '/workspace',
    Env: envList,
  });
  const stream = await exec.start({ hijack: false });

  let errOut = '';
  const outPass = new PassThrough();
  const errPass = new PassThrough();
  outPass.on('data', (d) => {
    errOut += d.toString('utf8');
  });
  errPass.on('data', (d) => {
    errOut += d.toString('utf8');
  });

  if (activeDeps.docker.modem?.demuxStream) {
    activeDeps.docker.modem.demuxStream(stream, outPass, errPass);
  } else {
    stream.on('data', (d) => {
      errOut += d.toString('utf8');
    });
  }

  await new Promise((resolve) => {
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', resolve);
  });

  let exitCode = 0;
  try {
    const info = await exec.inspect();
    exitCode = info?.ExitCode ?? 0;
  } catch {
    exitCode = 0;
  }

  if (exitCode !== 0) {
    throw new ApiError(
      400,
      'EXECUTION_FAILED',
      `Debug build failed with exit code ${exitCode}: ${errOut.trim() || 'compilation error'}`
    );
  }
}

async function refreshStoppedInspection(runtime, threadId = 1) {
  const stackRes = await sendDapRawRequest(runtime, 'stackTrace', {
    threadId,
    startFrame: 0,
    levels: 20,
  }).catch(() => null);

  const rawFrames = stackRes?.body?.stackFrames || [];
  const callStack = rawFrames.map((f) => ({
    id: f.id,
    name: f.name || '<anonymous>',
    file: f.source?.name || (f.source?.path ? path.basename(f.source.path) : path.basename(runtime.filePath)),
    path: f.source?.path || `/workspace/${runtime.relPath}`,
    line: f.line || runtime.state.currentLine || 1,
    column: f.column || 1,
  }));

  if (callStack[0]?.line) {
    runtime.state.currentLine = callStack[0].line;
  }
  runtime.state.callStack = callStack;

  const variables = {};
  const variableItems = [];
  const seenVarNames = new Set();
  const scopesList = [];
  const topFrameId = callStack[0]?.id;

  if (topFrameId !== undefined) {
    const scopesRes = await sendDapRawRequest(runtime, 'scopes', { frameId: topFrameId }).catch(() => null);
    const scopes = scopesRes?.body?.scopes || [];

    for (const sc of scopes.slice(0, 3)) {
      if (String(sc.name || '').toLowerCase() === 'registers') continue;
      scopesList.push({
        name: sc.name,
        variablesReference: sc.variablesReference,
        expensive: Boolean(sc.expensive),
      });

      if (sc.variablesReference && !sc.expensive) {
        const varsRes = await sendDapRawRequest(runtime, 'variables', {
          variablesReference: sc.variablesReference,
          count: 200,
        }).catch(() => null);
        const items = (varsRes?.body?.variables || []).slice(0, 200);
        for (const v of items) {
          const rawVal = String(v.value ?? '');
          const isSyntheticBucket =
            !rawVal &&
            (v.name === 'special variables' ||
              v.name === 'function variables' ||
              v.name === 'class variables');
          if (isSyntheticBucket) continue;
          if (seenVarNames.has(v.name)) continue;
          seenVarNames.add(v.name);
          const displayVal = rawVal
            ? rawVal
            : v.variablesReference > 0
              ? v.type
                ? `<${v.type}>`
                : '(object)'
              : '';
          const truncated = truncateString(displayVal);
          variables[v.name] = truncated;
          variableItems.push({
            name: v.name,
            value: truncated,
            type: v.type || null,
            variablesReference: v.variablesReference || 0,
            evaluateName: v.evaluateName || null,
          });
        }
      }
    }
  }

  // Re-evaluate shared watch expressions cleanly
  const watchResults = {};
  for (const expr of runtime.state.watchExpressions) {
    const evalRes = await sendDapRawRequest(runtime, 'evaluate', {
      expression: expr,
      frameId: topFrameId,
      context: 'watch',
    }).catch(() => null);
    if (evalRes?.success !== false && evalRes?.body) {
      watchResults[expr] = truncateString(evalRes.body.result ?? '');
    } else if (evalRes?.message) {
      watchResults[expr] = `Error: ${truncateString(evalRes.message)}`;
    }
  }

  runtime.state.scopes = scopesList;
  runtime.state.variables = variables;
  runtime.state.variableItems = variableItems;
  runtime.state.watchResults = watchResults;
  runtime.state.status = 'paused';

  await updateDebugSessionState(runtime.sessionId, runtime.projectId, {
    status: 'paused',
    currentLine: runtime.state.currentLine,
    variables,
    callStack,
  }).catch(() => {});
}

function handleInboundDapMessage(runtime, msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'response') {
    const pending = runtime.pendingRequests.get(msg.request_seq);
    if (pending) {
      clearTimeout(pending.timer);
      runtime.pendingRequests.delete(msg.request_seq);
      pending.resolve(msg);
    }
    return;
  }

  if (msg.type !== 'event') return;

  const { event, body } = msg;
  if (event === 'initialized') {
    runtime.initialized = true;
    runtime.resolveInitialized?.();
    return;
  }

  if (event === 'output') {
    if (String(body?.category || '').toLowerCase() === 'telemetry') {
      return;
    }
    const text = String(body?.output || '');
    runtime.state.outputTail = appendCappedOutput(runtime.state.outputTail, text);
    emitToDebugRoom(null, runtime.sessionId, runtime.projectId, 'debug:event', {
      sessionId: runtime.sessionId,
      event: 'output',
      body: {
        category: body?.category || 'stdout',
        output: text,
      },
    });
    return;
  }

  if (event === 'stopped') {
    const threadId = body?.threadId || 1;
    runtime.state.activeThreadId = threadId;
    const stopTask = runtime.commandQueue.then(async () => {
      if (runtime.ended) return;
      await refreshStoppedInspection(runtime, threadId);
      emitToDebugRoom(null, runtime.sessionId, runtime.projectId, 'debug:event', {
        sessionId: runtime.sessionId,
        event: 'stopped',
        body: {
          reason: body?.reason || 'breakpoint',
          threadId,
          line: runtime.state.currentLine,
          callStack: runtime.state.callStack,
          scopes: runtime.state.scopes,
          variables: runtime.state.variables,
          variableItems: runtime.state.variableItems,
          watchResults: runtime.state.watchResults,
        },
        by: runtime.lastActorName || null,
      });
    });
    runtime.commandQueue = stopTask.catch(() => {});
    return;
  }

  if (event === 'continued') {
    runtime.state.status = 'running';
    runtime.state.currentLine = null;
    runtime.state.callStack = [];
    runtime.state.scopes = [];
    runtime.state.variables = {};
    runtime.state.variableItems = [];
    updateDebugSessionState(runtime.sessionId, runtime.projectId, {
      status: 'running',
      currentLine: null,
      callStack: [],
      variables: {},
    }).catch(() => {});
    emitToDebugRoom(null, runtime.sessionId, runtime.projectId, 'debug:event', {
      sessionId: runtime.sessionId,
      event: 'continued',
      body: body || {},
      by: runtime.lastActorName || null,
    });
    return;
  }

  if (event === 'thread') {
    emitToDebugRoom(null, runtime.sessionId, runtime.projectId, 'debug:event', {
      sessionId: runtime.sessionId,
      event: 'thread',
      body: body || {},
    });
    return;
  }

  if (event === 'terminated' || event === 'exited') {
    const exitCode = body?.exitCode ?? 0;
    void stopDapSession(runtime.sessionId, runtime.projectId, {
      reason: event,
      exitCode,
      failed: false,
    });
  }
}

async function spawnAdapterStream(runtime) {
  const workspaceDir = await activeDeps.syncProjectWorkspace(runtime.projectId);
  const container = await activeDeps.ensureIsolatedProjectContainer(
    runtime.projectId,
    { imageTag: runtime.imageTag, envVars: runtime.envVars },
    workspaceDir
  );
  runtime.container = container;

  if (runtime.plan.preCompileCmd) {
    await runPreCompileStep(container, runtime.plan.preCompileCmd, runtime.envList);
  }

  const exec = await container.exec({
    Cmd: runtime.plan.adapterCmd,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: 'dev',
    WorkingDir: '/workspace',
    Env: runtime.envList,
  });
  const stream = await exec.start({ hijack: true, stdin: true, Tty: false });

  runtime.exec = exec;
  runtime.stream = stream;

  const parser = new DapMessageParser((msg) => handleInboundDapMessage(runtime, msg));
  runtime.parser = parser;

  const stdoutPass = new PassThrough();
  const stderrPass = new PassThrough();
  stdoutPass.on('data', (chunk) => parser.push(chunk));
  stderrPass.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    runtime.state.outputTail = appendCappedOutput(runtime.state.outputTail, text);
    emitToDebugRoom(null, runtime.sessionId, runtime.projectId, 'debug:event', {
      sessionId: runtime.sessionId,
      event: 'output',
      body: { category: 'stderr', output: text },
    });
  });

  if (activeDeps.docker.modem?.demuxStream) {
    activeDeps.docker.modem.demuxStream(stream, stdoutPass, stderrPass);
  } else {
    stream.on('data', (chunk) => parser.push(chunk));
  }

  stream.on('end', () => {
    if (!runtime.ended && !runtime.restarting) {
      void (async () => {
        let exitCode = 0;
        if (typeof exec.inspect === 'function') {
          try {
            const inspectInfo = await exec.inspect();
            exitCode = inspectInfo?.ExitCode ?? 0;
          } catch {
            exitCode = 0;
          }
        }
        const failed = !runtime.configured && exitCode !== 0;
        await stopDapSession(runtime.sessionId, runtime.projectId, {
          reason: failed ? 'adapter_failed' : 'exited',
          exitCode,
          failed,
        });
      })();
    }
  });
}

function resetDebugIdleTimer(runtime) {
  if (runtime.idleTimer) {
    clearTimeout(runtime.idleTimer);
    runtime.idleTimer = null;
  }
  touchProjectContainerActivity(runtime.projectId);
  const idleMs = activeDeps.getIdleTimeoutMs();
  runtime.idleTimer = setTimeout(() => {
    if (!runtime.ended && runtime.participantCount === 0) {
      void stopDapSession(runtime.sessionId, runtime.projectId, {
        reason: 'idle_timeout',
        exitCode: null,
        failed: false,
      });
    }
  }, idleMs);
  runtime.idleTimer.unref?.();
}

/**
 * Starts a real DAP session inside the isolated project container (Blueprint Section 7.8 & 9.5).
 */
export async function startDapSession({
  projectId,
  file,
  startedBy,
  breakpoints = [],
  args = [],
  stdin = '',
  stopOnEntry = undefined,
}) {
  const langConfig = getLanguageByKey(file.language);
  if (!langConfig || !langConfig.debug) {
    throw new ApiError(
      400,
      'LANGUAGE_NOT_DEBUGGABLE',
      `Language '${file.language}' does not support debugging`
    );
  }

  // Enforce 1 active session per project BEFORE launching container process
  const existing = await getActiveDebugSession(projectId);
  if (existing) {
    throw new ApiError(
      409,
      'DEBUG_SESSION_ACTIVE',
      'A debug session is already active for this project',
      [{ field: 'sessionId', activeSessionId: existing.id }]
    );
  }

  const projectEnv = await activeDeps.getProjectEnvironment(projectId);
  if (projectEnv?.configured && projectEnv.status === 'building') {
    throw new ApiError(
      409,
      'ENVIRONMENT_BUILDING',
      'Cannot start debugging while the project environment is building.'
    );
  }

  const dockerAvailable = await activeDeps.isDockerRunning();
  if (!dockerAvailable) {
    throw new ApiError(
      503,
      'DOCKER_UNAVAILABLE',
      'Docker daemon is unavailable. Collaborative DAP debugging requires a running Docker host.'
    );
  }

  // Flush any dirty Yjs buffer to DB so workspace sync writes live code
  if (activeDeps.yjsManager.docs?.has(file.id)) {
    await activeDeps.yjsManager.persistNow(file.id, startedBy.id);
  }

  const relPath = (await computeNodePath(file, findNodeById)).replace(/^\/+/, '');
  const liveContent = activeDeps.yjsManager.getLiveContent(file.id);
  const effectiveSource = liveContent !== null ? liveContent : file.content || '';
  const totalLines = Math.max(1, effectiveSource.split(/\r?\n/).length);

  // Merge stored file breakpoints with any provided on start request
  const storedBps = (await getFileBreakpoints(file.id, projectId)) || [];
  const effectiveBps =
    Array.isArray(breakpoints) && breakpoints.length > 0
      ? normalizeBreakpoints(breakpoints, totalLines)
      : storedBps;

  const hasEnabledBreakpoint = effectiveBps.some((bp) => bp.enabled !== false);
  const resolvedStopOnEntry =
    typeof stopOnEntry === 'boolean' ? stopOnEntry : !hasEnabledBreakpoint;

  const plan = getDapAdapterPlan({
    language: file.language,
    relPath,
    args,
    stopOnEntry: resolvedStopOnEntry,
  });

  const hasCustomImage =
    Boolean(projectEnv?.configured && projectEnv.status === 'ready' && projectEnv.imageTag) &&
    (await imageHasDapAdapter(projectId, projectEnv.imageTag, file.language));

  const imageTag = hasCustomImage
    ? projectEnv.imageTag
    : await ensureDefaultDebugImageReady(file.language, getDefaultDebugImage(file.language));
  const envVars = projectEnv?.configured ? projectEnv.envVars || {} : {};
  const envList = Object.entries(envVars).map(([k, v]) => `${k}=${String(v)}`);

  // Create DB row first (enforces partial unique index `debug_one_active_idx`)
  const dbSession = await createDebugSessionRepo({
    projectId,
    fileId: file.id,
    startedById: startedBy.id,
    language: file.language,
    debugAdapter: langConfig.debugAdapter || plan.adapterLabel,
    breakpoints: effectiveBps,
    currentLine: null,
    variables: {},
    callStack: [],
  });

  const runtime = {
    sessionId: dbSession.id,
    projectId,
    fileId: file.id,
    filePath: `/${relPath}`,
    relPath,
    language: file.language,
    adapter: langConfig.debugAdapter || plan.adapterLabel,
    startedById: startedBy.id,
    startedByName: startedBy.name,
    imageTag,
    envVars,
    envList,
    plan,
    stdin,
    stopOnEntry: resolvedStopOnEntry,
    seq: 0,
    pendingRequests: new Map(),
    commandQueue: Promise.resolve(),
    configured: false,
    configuringPromise: null,
    initialized: false,
    resolveInitialized: null,
    initializedPromise: null,
    ended: false,
    restarting: false,
    participantCount: 0,
    lastActorName: startedBy.name,
    state: {
      status: 'starting',
      currentLine: null,
      activeThreadId: 1,
      callStack: [],
      scopes: [],
      variables: {},
      variableItems: [],
      watchExpressions: [],
      watchResults: {},
      outputTail: '',
      staleCode: false,
    },
    container: null,
    exec: null,
    stream: null,
    parser: null,
    maxTimer: null,
    idleTimer: null,
  };
  runtime.initializedPromise = new Promise((resolve) => {
    runtime.resolveInitialized = resolve;
  });

  dapRuntimes.set(dbSession.id, runtime);
  projectToSession.set(projectId, dbSession.id);

  try {
    await spawnAdapterStream(runtime);
  } catch (err) {
    dapRuntimes.delete(dbSession.id);
    projectToSession.delete(projectId);
    await stopDebugSessionRepo(dbSession.id, projectId, 'start_failed', 'failed').catch(() => {});
    throw err;
  }

  // Max duration cap (30 min) and initial idle timeout (10 min until joined)
  const maxMs = activeDeps.getMaxDurationMs();
  runtime.maxTimer = setTimeout(() => {
    void stopDapSession(runtime.sessionId, runtime.projectId, {
      reason: 'max_duration',
      exitCode: null,
      failed: false,
    });
  }, maxMs);
  runtime.maxTimer.unref?.();
  resetDebugIdleTimer(runtime);

  emitToDebugRoom(null, dbSession.id, projectId, 'debug:started', {
    session: {
      ...dbSession,
      staleCode: false,
      outputTail: '',
    },
  });

  return dbSession;
}

async function applyAllProjectBreakpointsToDap(runtime) {
  const allBps = await prisma.debugBreakpoint.findMany({
    where: { projectId: runtime.projectId },
    orderBy: { line: 'asc' },
  });

  const grouped = new Map();
  for (const bp of allBps) {
    if (!bp.enabled) continue;
    if (!grouped.has(bp.fileId)) grouped.set(bp.fileId, []);
    grouped.get(bp.fileId).push({
      line: bp.line,
      ...(bp.condition ? { condition: bp.condition } : {}),
      ...(bp.logMessage ? { logMessage: bp.logMessage } : {}),
    });
  }

  // Ensure the launched file breakpoints are sent even if only passed inline at session start
  if (!grouped.has(runtime.fileId)) {
    grouped.set(runtime.fileId, []);
  }

  for (const [fid, bps] of grouped.entries()) {
    const node = await findNodeById(fid);
    if (!node) continue;
    const rel = (await computeNodePath(node, findNodeById)).replace(/^\/+/, '');
    await sendDapRawRequest(runtime, 'setBreakpoints', {
      source: { name: node.name, path: `/workspace/${rel}` },
      breakpoints: bps,
    }).catch(() => {});
  }
}

/**
 * Runs DAP initialize -> launch -> initialized -> setBreakpoints -> configurationDone on first join.
 * Matches DAP specification used by debugpy/js-debug/gdb while remaining compatible with direct-response adapters.
 */
export async function ensureDapConfigured(sessionId) {
  const runtime = dapRuntimes.get(sessionId);
  if (!runtime || runtime.ended) return null;
  if (runtime.configured) return runtime;

  if (!runtime.configuringPromise) {
    runtime.configuringPromise = (async () => {
      await sendDapRawRequest(runtime, 'initialize', {
        clientID: 'devsync',
        adapterID: runtime.plan.adapterId,
        pathFormat: 'path',
        linesStartAt1: true,
        columnsStartAt1: true,
        supportsVariableType: true,
      });

      const launchPromise = sendDapRawRequest(runtime, 'launch', runtime.plan.launchArgs);
      await Promise.race([
        runtime.initialized ? Promise.resolve() : runtime.initializedPromise,
        launchPromise,
      ]);

      await applyAllProjectBreakpointsToDap(runtime);
      await sendDapRawRequest(runtime, 'configurationDone', {}).catch(() => {});

      const launchResp = await launchPromise;
      if (launchResp?.success === false) {
        throw new ApiError(502, 'EXECUTION_FAILED', launchResp.message || 'DAP launch failed');
      }

      runtime.configured = true;
      if (runtime.state.status === 'starting') {
        runtime.state.status = 'running';
        await updateDebugSessionState(runtime.sessionId, runtime.projectId, {
          status: 'running',
        }).catch(() => {});
      }
    })().catch((err) => {
      runtime.configuringPromise = null;
      throw err;
    });
  }

  await runtime.configuringPromise;
  return runtime;
}

/**
 * Serializes whitelisted DAP commands per session across collaborative controllers.
 */
export async function sendSerializedDapCommand(sessionId, { command, arguments: args = {}, userName }) {
  if (!WHITELISTED_DAP_COMMANDS.has(command)) {
    throw new ApiError(403, 'FORBIDDEN', `Unsupported debug command: ${command}`);
  }

  const runtime = dapRuntimes.get(sessionId);
  if (!runtime || runtime.ended) {
    throw new ApiError(404, 'NOT_FOUND', 'Live DAP adapter process is not attached to this session.');
  }

  resetDebugIdleTimer(runtime);

  let resultPayload = null;
  const commandTask = runtime.commandQueue.then(async () => {
    if (runtime.ended) {
      throw new ApiError(404, 'NOT_FOUND', 'Debug session has ended.');
    }

    await ensureDapConfigured(sessionId);
    runtime.lastActorName = userName || runtime.startedByName;

    if (command === 'terminate') {
      await stopDapSession(sessionId, runtime.projectId, {
        reason: 'terminated',
        exitCode: 0,
        by: userName,
      });
      resultPayload = { terminated: true };
      return;
    }

    if (command === 'restart') {
      runtime.restarting = true;
      await activeDeps.syncProjectWorkspace(runtime.projectId);
      await sendDapRawRequest(runtime, 'restart', {}).catch(async () => {
        // Adapter without restart capability -> terminate stream cleanly & respawn
        try {
          runtime.stream?.end?.();
          runtime.stream?.destroy?.();
        } catch {
          // Ignore
        }
        runtime.configured = false;
        runtime.configuringPromise = null;
        await spawnAdapterStream(runtime);
        await ensureDapConfigured(sessionId);
      });
      runtime.restarting = false;
      runtime.state.staleCode = false;
      runtime.state.status = 'running';
      await updateDebugSessionState(sessionId, runtime.projectId, {
        status: 'running',
      }).catch(() => {});
      emitToDebugRoom(null, sessionId, runtime.projectId, 'debug:event', {
        sessionId,
        event: 'restarted',
        body: { staleCode: false },
        by: userName,
      });
      resultPayload = { restarted: true, staleCode: false };
      return;
    }

    const threadId = args.threadId || runtime.state.activeThreadId || 1;

    if (command === 'continue' || command === 'next' || command === 'stepIn' || command === 'stepOut' || command === 'pause') {
      const resp = await sendDapRawRequest(runtime, command, { ...args, threadId });
      if (resp?.success === false) {
        throw new ApiError(502, 'EXECUTION_FAILED', resp.message || `DAP '${command}' failed`);
      }
      if (command === 'continue') {
        runtime.state.status = 'running';
        emitToDebugRoom(null, sessionId, runtime.projectId, 'debug:event', {
          sessionId,
          event: 'continued',
          body: { allThreadsContinued: true },
          by: userName,
        });
      }
      resultPayload = resp?.body || { accepted: true, by: userName };
      return;
    }

    if (command === 'stackTrace') {
      const resp = await sendDapRawRequest(runtime, 'stackTrace', {
        threadId,
        startFrame: args.startFrame ?? 0,
        levels: Math.min(50, args.levels ?? 20),
      });
      resultPayload = resp?.body || { stackFrames: runtime.state.callStack };
      return;
    }

    if (command === 'scopes') {
      const frameId = args.frameId ?? runtime.state.callStack[0]?.id ?? 1;
      const resp = await sendDapRawRequest(runtime, 'scopes', { frameId });
      resultPayload = resp?.body || { scopes: runtime.state.scopes };
      return;
    }

    if (command === 'variables') {
      const resp = await sendDapRawRequest(runtime, 'variables', {
        variablesReference: args.variablesReference ?? 1,
        count: Math.min(200, args.count ?? 200),
      });
      const vars = (resp?.body?.variables || []).slice(0, 200).map((v) => ({
        ...v,
        value: truncateString(v.value),
      }));
      resultPayload = { variables: vars };
      return;
    }

    if (command === 'evaluate') {
      const expr = String(args.expression || '').trim();
      if (!expr) {
        throw new ApiError(422, 'VALIDATION_ERROR', 'Evaluation expression is required');
      }
      const watchAction = args.watchAction;
      if (watchAction === 'remove') {
        runtime.state.watchExpressions = runtime.state.watchExpressions.filter((w) => w !== expr);
        delete runtime.state.watchResults[expr];
        emitToDebugRoom(null, sessionId, runtime.projectId, 'debug:event', {
          sessionId,
          event: 'watch-updated',
          body: {
            watchExpressions: runtime.state.watchExpressions,
            watchResults: runtime.state.watchResults,
          },
          by: userName,
        });
        resultPayload = { watchExpressions: runtime.state.watchExpressions };
        return;
      }

      const resp = await sendDapRawRequest(runtime, 'evaluate', {
        expression: expr,
        frameId: args.frameId ?? runtime.state.callStack[0]?.id,
        context: args.context || 'repl',
      });
      if (resp?.success === false) {
        throw new ApiError(400, 'EXECUTION_FAILED', resp.message || 'Evaluation failed');
      }

      const formatted = truncateString(resp?.body?.result ?? '');
      if (watchAction === 'add' || args.context === 'watch') {
        if (!runtime.state.watchExpressions.includes(expr)) {
          runtime.state.watchExpressions.push(expr);
        }
        runtime.state.watchResults[expr] = formatted;
        emitToDebugRoom(null, sessionId, runtime.projectId, 'debug:event', {
          sessionId,
          event: 'watch-updated',
          body: {
            watchExpressions: runtime.state.watchExpressions,
            watchResults: runtime.state.watchResults,
          },
          by: userName,
        });
      }

      resultPayload = {
        result: formatted,
        type: resp?.body?.type || null,
        variablesReference: resp?.body?.variablesReference || 0,
      };
    }
  });
  runtime.commandQueue = commandTask.catch(() => {});

  await commandTask;
  return resultPayload;
}

export async function syncLiveBreakpoints(projectId, fileId, breakpoints = []) {
  const sessionId = projectToSession.get(projectId);
  if (!sessionId) return;
  const runtime = dapRuntimes.get(sessionId);
  if (!runtime || runtime.ended || !runtime.configured) return;

  const node = await findNodeById(fileId);
  if (!node) return;
  const rel = (await computeNodePath(node, findNodeById)).replace(/^\/+/, '');
  const enabledBps = (breakpoints || [])
    .filter((b) => b.enabled !== false)
    .map((b) => ({
      line: b.line,
      ...(b.condition ? { condition: b.condition } : {}),
      ...(b.logMessage ? { logMessage: b.logMessage } : {}),
    }));

  await sendDapRawRequest(runtime, 'setBreakpoints', {
    source: { name: node.name, path: `/workspace/${rel}` },
    breakpoints: enabledBps,
  }).catch(() => {});
}

export function notifyDebugCodeChanged(projectId, fileId) {
  const sessionId = projectToSession.get(projectId);
  if (!sessionId) return;
  const runtime = dapRuntimes.get(sessionId);
  if (!runtime || runtime.ended) return;

  if (!runtime.state.staleCode) {
    runtime.state.staleCode = true;
    emitToDebugRoom(null, sessionId, projectId, 'debug:event', {
      sessionId,
      event: 'stale',
      body: {
        fileId,
        staleCode: true,
        message: 'Code changed since the session started — Restart to debug the new code',
      },
    });
  }
}

export function notifyDebugParticipantJoined(sessionId, count) {
  const runtime = dapRuntimes.get(sessionId);
  if (!runtime || runtime.ended) return;
  runtime.participantCount = count;
  if (runtime.idleTimer) {
    clearTimeout(runtime.idleTimer);
    runtime.idleTimer = null;
  }
}

export function notifyDebugRoomEmpty(sessionId) {
  const runtime = dapRuntimes.get(sessionId);
  if (!runtime || runtime.ended) return;
  runtime.participantCount = 0;
  resetDebugIdleTimer(runtime);
}

export function getDapRuntimeSnapshot(sessionId) {
  const runtime = dapRuntimes.get(sessionId);
  if (!runtime) return null;
  return {
    ...runtime.state,
  };
}

export async function stopDapSession(
  sessionId,
  projectId,
  { reason = 'stopped', exitCode = null, failed = false, by = null } = {}
) {
  const runtime = dapRuntimes.get(sessionId);
  if (runtime) {
    if (runtime.ended) return;
    runtime.ended = true;

    if (runtime.maxTimer) clearTimeout(runtime.maxTimer);
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer);

    for (const pending of runtime.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ApiError(404, 'NOT_FOUND', 'Debug session terminated'));
    }
    runtime.pendingRequests.clear();

    try {
      const disconnectFrame = encodeDapMessage({
        seq: ++runtime.seq,
        type: 'request',
        command: 'disconnect',
        arguments: { terminateDebuggee: true },
      });
      runtime.stream?.write?.(disconnectFrame);
      runtime.stream?.end?.();
      runtime.stream?.destroy?.();
    } catch {
      // Ignore cleanup stream error
    }

    dapRuntimes.delete(sessionId);
    if (projectToSession.get(projectId) === sessionId) {
      projectToSession.delete(projectId);
    }
  }

  await stopDebugSessionRepo(sessionId, projectId, reason, failed ? 'failed' : 'ended').catch(() => {});
  emitToDebugRoom(null, sessionId, projectId, 'debug:ended', {
    sessionId,
    reason,
    ...(exitCode !== null ? { exitCode } : {}),
    ...(by ? { by } : {}),
  });
}

export async function stopProjectDebugRuntimes(projectId, reason = 'deleted') {
  const sessionId = projectToSession.get(projectId);
  if (sessionId) {
    await stopDapSession(sessionId, projectId, { reason });
  }
}

/**
 * Boot-time recovery (Blueprint Section 8.6):
 * Mark interrupted debug sessions and in-flight environment builds as failed so owners/editors can restart cleanly.
 */
export async function recoverInterruptedRuntimeState() {
  await Promise.all([
    markInterruptedDebugSessionsFailed().catch(() => {}),
    markInterruptedEnvBuildsFailed().catch(() => {}),
  ]);
}

export async function shutdownAllDebugRuntimes() {
  const entries = Array.from(dapRuntimes.entries());
  await Promise.all(
    entries.map(([sid, runtime]) =>
      stopDapSession(sid, runtime.projectId, { reason: 'server_shutdown' }).catch(() => {})
    )
  );
}
