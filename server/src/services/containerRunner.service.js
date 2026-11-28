import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import prisma from '../db/prisma.js';
import env from '../config/env.js';
import { LIMITS } from '../constants/limits.js';
import { docker, isDockerRunning } from '../config/docker.js';
import { findNodeById } from '../repositories/node.repo.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { yjsManager } from '../sockets/yjsManager.js';
import ApiError from '../utils/ApiError.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_BASE_DIR = path.resolve(__dirname, '../../', env.WORKSPACE_DIR || 'storage/workspaces');
const MAX_OUTPUT_BYTES = 100 * 1024;

function getExecTimeoutMs() {
  const parsed = parseInt(process.env.ENV_EXEC_TIMEOUT_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 15_000;
}

const defaultDeps = {
  docker,
  isDockerRunning,
  yjsManager,
  findNodeById,
};

let activeDeps = { ...defaultDeps };

export function setContainerRunnerDependencies(overrides) {
  activeDeps = overrides ? { ...defaultDeps, ...overrides } : { ...defaultDeps };
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function capStreamChunk(existingBuf, chunk) {
  const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (existingBuf.length >= MAX_OUTPUT_BYTES) return existingBuf;
  const remaining = MAX_OUTPUT_BYTES - existingBuf.length;
  return Buffer.concat([existingBuf, incoming.subarray(0, remaining)]);
}

function buildContainerCommand(language, relPath, customRunCommand = null) {
  const quoted = shellQuote(relPath);
  if (customRunCommand && customRunCommand.trim()) {
    return customRunCommand.replace(/\{file\}/g, quoted);
  }
  switch (language) {
    case 'javascript':
      return `node ${quoted}`;
    case 'python':
      return `python3 ${quoted} || python ${quoted}`;
    case 'java':
      return `mkdir -p /tmp/out && javac -g -d /tmp/out ${quoted} && java -cp /tmp/out Main`;
    case 'cpp':
      return `g++ -g -O0 ${quoted} -o /tmp/a.out && /tmp/a.out`;
    default:
      throw new ApiError(
        400,
        'LANGUAGE_NOT_RUNNABLE',
        `Language '${language}' does not support execution`
      );
  }
}

async function syncProjectWorkspace(projectId, overrideFileRelPath, overrideContent) {
  const workspaceDir = path.join(WORKSPACE_BASE_DIR, projectId);
  await fs.promises.mkdir(workspaceDir, { recursive: true });

  const nodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: { id: true, name: true, type: true, content: true, parentId: true },
  });

  for (const node of nodes) {
    const relPath = await computeNodePath(node, activeDeps.findNodeById);
    const cleanRel = relPath.replace(/^\/+/, '');
    if (!cleanRel) continue;
    const absPath = path.join(workspaceDir, cleanRel);
    if (node.type === 'folder') {
      await fs.promises.mkdir(absPath, { recursive: true });
    } else {
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
      const live = activeDeps.yjsManager.getLiveContent(node.id);
      const effectiveContent = live !== null ? live : node.content || '';
      await fs.promises.writeFile(absPath, effectiveContent, 'utf8');
    }
  }

  if (overrideFileRelPath && overrideContent !== undefined) {
    const target = path.join(workspaceDir, overrideFileRelPath);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, overrideContent, 'utf8');
  }

  return workspaceDir;
}

async function ensureIsolatedProjectContainer(projectId, projectEnv, workspaceDir) {
  const containerName = `devsync-${projectId}`;
  let container;
  try {
    container = activeDeps.docker.getContainer(containerName);
    const info = await container.inspect();
    if (!info.State?.Running) {
      await container.start();
    }
    return container;
  } catch {
    container = await activeDeps.docker.createContainer({
      name: containerName,
      Image: projectEnv.imageTag,
      Cmd: ['sleep', 'infinity'],
      WorkingDir: '/workspace',
      Tty: false,
      User: 'dev',
      HostConfig: {
        NetworkMode: 'none',
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        NanoCpus: (env.ENV_CONTAINER_CPUS || 1) * 1e9,
        Memory: (env.ENV_CONTAINER_MEMORY_MB || 512) * 1024 * 1024,
        PidsLimit: env.ENV_CONTAINER_PIDS || 256,
        Binds: [`${workspaceDir}:/workspace`],
        Tmpfs: { '/tmp': 'rw,exec,nosuid,size=64m' },
      },
    });
    await container.start();
    return container;
  }
}

/**
 * Executes a runnable file inside the project's isolated Docker container (Blueprint Section 9.4).
 */
export async function runInProjectContainer({
  projectId,
  file,
  filePath,
  projectEnv,
  sourceCode,
  stdin = '',
}) {
  const dockerUp = await activeDeps.isDockerRunning();
  if (!dockerUp) {
    throw new ApiError(
      503,
      'DOCKER_UNAVAILABLE',
      'Project container runtime (Docker) is unavailable or unreachable.'
    );
  }

  const cleanRel = String(filePath || file.name).replace(/^\/+/, '');
  const workspaceDir = await syncProjectWorkspace(projectId, cleanRel, sourceCode);

  let container;
  try {
    container = await ensureIsolatedProjectContainer(projectId, projectEnv, workspaceDir);
  } catch (err) {
    throw new ApiError(
      503,
      'DOCKER_UNAVAILABLE',
      `Failed to prepare isolated project container: ${err?.message || 'Docker error'}`
    );
  }

  const cmdString = buildContainerCommand(file.language, cleanRel, projectEnv.runCommand);
  const envList = Object.entries(projectEnv.envVars || {}).map(([k, v]) => `${k}=${String(v)}`);

  const startMs = Date.now();
  const timeoutMs = getExecTimeoutMs();

  let execInstance;
  let stream;
  try {
    execInstance = await container.exec({
      Cmd: ['/bin/sh', '-c', cmdString],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      User: 'dev',
      WorkingDir: '/workspace',
      Env: envList,
    });

    stream = await execInstance.start({ hijack: true, stdin: true });
  } catch (err) {
    throw new ApiError(
      503,
      'DOCKER_UNAVAILABLE',
      `Failed to start container execution: ${err?.message || 'Docker exec error'}`
    );
  }

  let stdoutBuf = Buffer.alloc(0);
  let stderrBuf = Buffer.alloc(0);
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  stdoutStream.on('data', (c) => {
    stdoutBuf = capStreamChunk(stdoutBuf, c);
  });
  stderrStream.on('data', (c) => {
    stderrBuf = capStreamChunk(stderrBuf, c);
  });

  if (activeDeps.docker.modem?.demuxStream) {
    activeDeps.docker.modem.demuxStream(stream, stdoutStream, stderrStream);
  } else {
    stream.on('data', (c) => {
      stdoutBuf = capStreamChunk(stdoutBuf, c);
    });
  }

  if (stdin) {
    stream.write(stdin);
  }
  if (typeof stream.end === 'function') {
    stream.end();
  }

  let timedOut = false;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        stream.destroy?.();
      } catch {
        // Ignore stream destroy error on timeout
      }
      resolve();
    }, timeoutMs);
    timer.unref?.();

    stream.on('end', () => {
      clearTimeout(timer);
      resolve();
    });
    stream.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    stream.on('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const durationMs = Date.now() - startMs;
  const stdoutText = stdoutBuf.length > 0 ? stdoutBuf.toString('utf8') : null;
  const stderrText = stderrBuf.length > 0 ? stderrBuf.toString('utf8') : null;

  if (timedOut) {
    return {
      status: 'timeout',
      statusId: 5,
      statusDescription: 'Time Limit Exceeded',
      stdout: stdoutText,
      stderr: stderrText || `Execution timed out after ${Math.round(timeoutMs / 1000)}s limit.`,
      compileOutput: null,
      exitCode: 124,
      time: Number((durationMs / 1000).toFixed(3)),
      memory: null,
      durationMs,
      token: null,
    };
  }

  let exitCode = 1;
  try {
    const inspected = await execInstance.inspect();
    if (typeof inspected?.ExitCode === 'number') {
      exitCode = inspected.ExitCode;
    }
  } catch {
    exitCode = stderrText ? 1 : 0;
  }

  const isCompileFailure =
    exitCode !== 0 &&
    (file.language === 'cpp' || file.language === 'java') &&
    Boolean(stderrText) &&
    /error:|javac|g\+\+|ld returned/i.test(stderrText);

  const status =
    exitCode === 0 ? 'success' : isCompileFailure ? 'compilation_error' : 'error';
  const statusId = exitCode === 0 ? 3 : isCompileFailure ? 6 : 11;
  const statusDescription =
    exitCode === 0
      ? 'Accepted'
      : isCompileFailure
        ? 'Compilation Error'
        : 'Runtime Error (NZEC)';

  return {
    status,
    statusId,
    statusDescription,
    stdout: stdoutText,
    stderr: isCompileFailure ? null : stderrText,
    compileOutput: isCompileFailure ? stderrText : null,
    exitCode,
    time: Number((durationMs / 1000).toFixed(3)),
    memory: null,
    durationMs,
    token: null,
  };
}
