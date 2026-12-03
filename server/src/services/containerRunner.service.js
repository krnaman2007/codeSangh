import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import prisma from '../db/prisma.js';
import env from '../config/env.js';
import { LIMITS } from '../constants/limits.js';
import { getLanguageByExt } from '../constants/languages.js';
import { docker, isDockerRunning } from '../config/docker.js';
import { findNodeById } from '../repositories/node.repo.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { validateNodeName } from '../utils/nameRules.js';
import { yjsManager } from '../sockets/yjsManager.js';
import ApiError from '../utils/ApiError.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_BASE_DIR = path.resolve(__dirname, '../../', env.WORKSPACE_DIR || 'storage/workspaces');
const MAX_OUTPUT_BYTES = 100 * 1024;
const syncedDiskState = new Map();

function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

async function recordDiskState(absPath, content) {
  try {
    const st = await fs.promises.stat(absPath);
    syncedDiskState.set(absPath, { hash: sha256(content), mtimeMs: st.mtimeMs });
  } catch {
    syncedDiskState.set(absPath, { hash: sha256(content), mtimeMs: Date.now() });
  }
}
const SYNC_IGNORE_NAMES = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  'a.out',
  'dist',
  'build',
  '.devsync',
]);
const SYNC_IGNORE_SUFFIXES = ['.class', '.o', '.pyc', '.exe'];
const containerLastUsed = new Map();

export function touchProjectContainerActivity(projectId) {
  containerLastUsed.set(projectId, Date.now());
}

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
      return `if command -v python3 >/dev/null 2>&1; then python3 ${quoted}; else python ${quoted}; fi`;
    case 'java': {
      const className = shellQuote(path.basename(relPath, path.extname(relPath)) || 'Main');
      return `mkdir -p /tmp/out && javac -g -d /tmp/out ${quoted} && java -cp /tmp/out ${className}`;
    }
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

export async function syncProjectWorkspace(projectId, overrideFileRelPath, overrideContent) {
  const workspaceDir = path.join(WORKSPACE_BASE_DIR, projectId);
  await fs.promises.mkdir(workspaceDir, { recursive: true });

  const nodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: { id: true, name: true, type: true, content: true, parentId: true },
  });

  const expectedPaths = new Set();
  for (const node of nodes) {
    const relPath = await computeNodePath(node, activeDeps.findNodeById);
    const cleanRel = relPath.replace(/^\/+/, '');
    if (!cleanRel) continue;
    expectedPaths.add(cleanRel);
    const absPath = path.join(workspaceDir, cleanRel);
    if (node.type === 'folder') {
      await fs.promises.mkdir(absPath, { recursive: true });
    } else {
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
      const live = activeDeps.yjsManager.getLiveContent(node.id);
      const effectiveContent = live !== null ? live : node.content || '';
      await fs.promises.writeFile(absPath, effectiveContent, 'utf8');
      await recordDiskState(absPath, effectiveContent);
    }
  }

  if (overrideFileRelPath && overrideContent !== undefined) {
    const cleanOverride = String(overrideFileRelPath).replace(/^\/+/, '');
    expectedPaths.add(cleanOverride);
    const target = path.join(workspaceDir, cleanOverride);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, overrideContent, 'utf8');
    await recordDiskState(target, overrideContent);
  }

  async function pruneStale(dir, relPrefix) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (SYNC_IGNORE_NAMES.has(entry.name)) continue;
      if (SYNC_IGNORE_SUFFIXES.some((s) => entry.name.endsWith(s))) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await pruneStale(fullPath, relPath);
        if (!expectedPaths.has(relPath)) {
          const remaining = await fs.promises.readdir(fullPath).catch(() => []);
          if (remaining.length === 0) {
            await fs.promises.rmdir(fullPath).catch(() => {});
          }
        }
      } else if (entry.isFile() && !expectedPaths.has(relPath)) {
        await fs.promises.rm(fullPath, { force: true }).catch(() => {});
        syncedDiskState.delete(fullPath);
      }
    }
  }

  await pruneStale(workspaceDir, '');

  return workspaceDir;
}

async function ensureImageAvailable(dockerClient, imageTag) {
  if (
    !imageTag ||
    typeof dockerClient?.getImage !== 'function' ||
    typeof dockerClient?.pull !== 'function'
  ) {
    return;
  }
  try {
    await dockerClient.getImage(imageTag).inspect();
    return;
  } catch {
    const pullStream = await dockerClient.pull(imageTag);
    if (dockerClient.modem?.followProgress) {
      await new Promise((resolve, reject) => {
        dockerClient.modem.followProgress(pullStream, (err, res) =>
          err ? reject(err) : resolve(res)
        );
      });
    }
  }
}

export async function ensureIsolatedProjectContainer(projectId, projectEnv, workspaceDir) {
  touchProjectContainerActivity(projectId);
  const containerName = `devsync-${projectId}`;
  let container;
  try {
    container = activeDeps.docker.getContainer(containerName);
    const info = await container.inspect();
    const boundWorkspace = info.Mounts?.find?.((m) => m.Destination === '/workspace')?.Source;
    const mountMismatch = Boolean(boundWorkspace && boundWorkspace !== workspaceDir);
    if (
      mountMismatch ||
      (info.Config?.Image && projectEnv?.imageTag && info.Config.Image !== projectEnv.imageTag)
    ) {
      await container.stop().catch(() => {});
      await container.remove({ force: true }).catch(() => {});
      throw new Error('IMAGE_MISMATCH');
    }
    if (!info.State?.Running) {
      await container.start();
    }
    return container;
  } catch {
    await ensureImageAvailable(activeDeps.docker, projectEnv.imageTag);
    container = await activeDeps.docker.createContainer({
      name: containerName,
      Image: projectEnv.imageTag,
      Cmd: ['sleep', 'infinity'],
      WorkingDir: '/workspace',
      Tty: false,
      User: projectEnv.containerUser || 'dev',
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

export async function stopProjectContainer(projectId) {
  containerLastUsed.delete(projectId);
  const dockerUp = await activeDeps.isDockerRunning();
  if (!dockerUp) return false;
  try {
    const container = activeDeps.docker.getContainer(`devsync-${projectId}`);
    await container.stop().catch(() => {});
    await container.remove({ force: true }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Controlled sync-back from container /workspace directory into DB/Yjs (Blueprint Section 9.4).
 */
export async function syncWorkspaceToDb(projectId, userId = null, emitTreeFn = null) {
  const workspaceDir = path.join(WORKSPACE_BASE_DIR, projectId);
  try {
    await fs.promises.access(workspaceDir);
  } catch {
    return { updatedCount: 0, createdCount: 0, skipped: [] };
  }

  const existingNodes = await prisma.fileNode.findMany({
    where: { projectId },
    select: {
      id: true,
      name: true,
      nameLower: true,
      type: true,
      content: true,
      parentId: true,
      updatedAt: true,
    },
  });

  const byParentAndLower = new Map();
  const nodeById = new Map(existingNodes.map((n) => [n.id, n]));
  for (const n of existingNodes) {
    byParentAndLower.set(`${n.parentId || 'root'}:${n.nameLower}`, n);
  }

  const skipped = [];
  let updatedCount = 0;
  let createdCount = 0;
  let totalCount = existingNodes.length;

  async function walk(dir, parentId, depth, relPrefix) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SYNC_IGNORE_NAMES.has(entry.name)) continue;
      if (SYNC_IGNORE_SUFFIXES.some((s) => entry.name.endsWith(s))) continue;

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);

      if (depth > LIMITS.FOLDER_NESTING_DEPTH) {
        skipped.push({ path: relPath, reason: 'depth_limit' });
        continue;
      }

      const nameCheck = validateNodeName(entry.name);
      if (!nameCheck.valid) {
        skipped.push({ path: relPath, reason: 'invalid_name' });
        continue;
      }

      const key = `${parentId || 'root'}:${entry.name.toLowerCase()}`;
      let node = byParentAndLower.get(key);

      if (entry.isDirectory()) {
        if (!node) {
          if (totalCount >= LIMITS.NODES_PER_PROJECT) {
            skipped.push({ path: relPath, reason: 'node_limit' });
            continue;
          }
          node = await prisma.fileNode.create({
            data: {
              projectId,
              parentId,
              type: 'folder',
              name: entry.name,
              nameLower: entry.name.toLowerCase(),
              language: null,
              content: '',
              size: 0,
              createdById: userId,
              lastModifiedById: userId,
            },
          });
          totalCount += 1;
          createdCount += 1;
          nodeById.set(node.id, node);
          byParentAndLower.set(key, node);
          emitTreeFn?.(projectId, 'node:created', { node }, userId);
        }
        await walk(fullPath, node.id, depth + 1, relPath);
      } else if (entry.isFile()) {
        const stat = await fs.promises.stat(fullPath);
        if (stat.size > LIMITS.FILE_CONTENT_MAX_BYTES) {
          skipped.push({ path: relPath, reason: 'oversized' });
          continue;
        }
        const buf = await fs.promises.readFile(fullPath);
        const sample = buf.subarray(0, Math.min(8192, buf.length));
        if (sample.includes(0)) {
          skipped.push({ path: relPath, reason: 'binary' });
          continue;
        }
        const nextContent = buf.toString('utf8');

        if (node) {
          if (node.type !== 'file') continue;
          const live = activeDeps.yjsManager.getLiveContent(node.id);
          const cur = live !== null ? live : node.content || '';
          const diskHash = sha256(nextContent);
          const lastSynced = syncedDiskState.get(fullPath);
          const loaded = activeDeps.yjsManager.docs?.get(node.id);

          if (cur !== nextContent) {
            const dbUpdatedMs = node.updatedAt ? new Date(node.updatedAt).getTime() : 0;
            const diskUnchangedSinceSync = lastSynced && lastSynced.hash === diskHash;
            const diskOlderThanDbOrDirty =
              !lastSynced && (Boolean(loaded?.dirty) || (dbUpdatedMs > 0 && stat.mtimeMs < dbUpdatedMs));

            if (diskUnchangedSinceSync || diskOlderThanDbOrDirty) {
              // Disk copy is stale relative to Yjs/DB (e.g., collaborator edited via Yjs while
              // container/terminal held an older snapshot). Refresh disk from live/DB instead of reverting.
              await fs.promises.writeFile(fullPath, cur, 'utf8');
              await recordDiskState(fullPath, cur);
              continue;
            }

            if (loaded) {
              const yText = loaded.doc.getText('monaco');
              let syncUpdate = null;
              const onUp = (u) => {
                syncUpdate = u;
              };
              loaded.doc.on('update', onUp);
              try {
                loaded.doc.transact(() => {
                  yText.delete(0, yText.length);
                  yText.insert(0, nextContent);
                }, 'sync-back');
              } finally {
                loaded.doc.off('update', onUp);
              }
              loaded.revision += 1;
              loaded.dirty = true;
              if (syncUpdate && global.io) {
                global.io.to(`file:${node.id}`).emit('yjs:update', {
                  fileId: node.id,
                  update: Array.from(syncUpdate),
                });
              }
              await activeDeps.yjsManager.persistNow(node.id, userId);
            } else {
              await prisma.fileNode.update({
                where: { id: node.id },
                data: {
                  content: nextContent,
                  size: Buffer.byteLength(nextContent, 'utf8'),
                  lastModifiedById: userId,
                },
              });
            }
            await recordDiskState(fullPath, nextContent);
            updatedCount += 1;
          } else {
            syncedDiskState.set(fullPath, { hash: diskHash, mtimeMs: stat.mtimeMs });
          }
        } else {
          if (syncedDiskState.has(fullPath)) {
            // File was previously synced from DB and is now missing from DB (renamed or deleted).
            // Remove the stale disk copy instead of resurrecting it into PostgreSQL.
            await fs.promises.rm(fullPath, { force: true }).catch(() => {});
            syncedDiskState.delete(fullPath);
            continue;
          }
          if (totalCount >= LIMITS.NODES_PER_PROJECT) {
            skipped.push({ path: relPath, reason: 'node_limit' });
            continue;
          }
          const ext = path.extname(entry.name).toLowerCase();
          const langMeta = getLanguageByExt(ext);
          const created = await prisma.fileNode.create({
            data: {
              projectId,
              parentId,
              type: 'file',
              name: entry.name,
              nameLower: entry.name.toLowerCase(),
              language: langMeta?.key || 'text',
              content: nextContent,
              size: Buffer.byteLength(nextContent, 'utf8'),
              createdById: userId,
              lastModifiedById: userId,
            },
          });
          totalCount += 1;
          createdCount += 1;
          nodeById.set(created.id, created);
          byParentAndLower.set(key, created);
          emitTreeFn?.(projectId, 'node:created', { node: created }, userId);
        }
      }
    }
  }

  await walk(workspaceDir, null, 1, '');
  return { updatedCount, createdCount, skipped };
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

  const hasStdin = Boolean(stdin && String(stdin).length > 0);
  const rawCmdString = buildContainerCommand(file.language, cleanRel, projectEnv.runCommand);
  const cmdString = hasStdin ? rawCmdString : `exec </dev/null; ${rawCmdString}`;
  const envList = Object.entries(projectEnv.envVars || {}).map(([k, v]) => `${k}=${String(v)}`);

  const startMs = Date.now();
  const timeoutMs = getExecTimeoutMs();

  let execInstance;
  let stream;
  try {
    execInstance = await container.exec({
      Cmd: ['/bin/sh', '-c', cmdString],
      AttachStdin: hasStdin,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      User: projectEnv.containerUser || 'dev',
      WorkingDir: '/workspace',
      Env: envList,
    });

    stream = await execInstance.start(
      hasStdin ? { hijack: true, stdin: true } : {}
    );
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

  if (hasStdin) {
    stream.write(stdin);
    if (typeof stream.end === 'function') {
      stream.end();
    }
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
    let inspected = await execInstance.inspect();
    const pollDeadline = Date.now() + 500;
    while (inspected?.Running && Date.now() < pollDeadline) {
      await new Promise((r) => setTimeout(r, 20));
      inspected = await execInstance.inspect();
    }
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
