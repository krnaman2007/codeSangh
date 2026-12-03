import { findNodeById } from '../repositories/node.repo.js';
import { createExecution } from '../repositories/execution.repo.js';
import { getLanguageByKey } from '../constants/languages.js';
import { executeCode, isJudge0Configured } from './judge0.service.js';
import { runInProjectContainer } from './containerRunner.service.js';
import { getProjectEnvironment } from './environment.service.js';
import { emitExecutionEvent } from '../sockets/index.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { enforceRunRateLimit } from '../utils/rateLimiter.js';
import ApiError from '../utils/ApiError.js';

/**
 * Shared execution pipeline used by POST /files/:fileId/run and virtual terminal `run <file>`.
 * Routes execution strictly through the project container (when ready) or Judge0 sandbox,
 * persists an immutable snapshot in `executions`, prunes to 500 rows, and broadcasts socket events.
 */
export async function executeFilePipeline({
  projectId,
  fileId,
  userId,
  userName,
  stdin = '',
  content = undefined,
  fileNode = null,
}) {
  // 1. Enforce execution rate limiting (10 runs / min / user)
  enforceRunRateLimit(userId);

  // 2. Fetch and validate target file
  const file = fileNode || (await findNodeById(fileId));
  if (!file || file.projectId !== projectId || file.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  // 3. Validate runnable language (no host execution)
  const langConfig = getLanguageByKey(file.language);
  if (!langConfig || langConfig.mode !== 'run' || !langConfig.judge0Id) {
    throw new ApiError(
      400,
      'LANGUAGE_NOT_RUNNABLE',
      `Language '${file.language}' does not support execution`
    );
  }

  // 4. Resolve live source content (explicit draft > live Yjs doc > DB snapshot)
  const liveContent = yjsManager.getLiveContent(fileId);
  const sourceCode =
    content !== undefined ? content : liveContent !== null ? liveContent : file.content;

  if (Buffer.byteLength(sourceCode || '', 'utf8') > 1_000_000) {
    throw new ApiError(413, 'FILE_TOO_LARGE', 'File content exceeds 1 MB execution limit');
  }

  const filePath = await computeNodePath(file, findNodeById);

  emitExecutionEvent(projectId, 'execution:started', {
    fileId,
    fileName: file.name,
    userId,
    userName,
  });

  // 5. Select backend (ready project container with executionMode === 'environment', else Judge0)
  const projectEnv = await getProjectEnvironment(projectId);
  const setupCmd = String(projectEnv?.setupCommand || '');
  const setupMarkers = {
    python: 'python3',
    node: 'nodejs',
    java: 'default-jdk',
    cpp: 'g++',
  };
  const extraMarker = setupMarkers[langConfig.envRuntime];
  const envSupportsLanguage = Boolean(
    !projectEnv?.runtime ||
      projectEnv.runtime === 'multi' ||
      projectEnv.runtime === 'custom' ||
      projectEnv.runtime === langConfig.envRuntime ||
      (extraMarker && setupCmd.includes(extraMarker))
  );
  const preferEnvironment = Boolean(
    projectEnv?.configured &&
      projectEnv.status === 'ready' &&
      projectEnv.executionMode === 'environment' &&
      (envSupportsLanguage || !isJudge0Configured())
  );

  let backend = preferEnvironment ? 'environment' : 'judge0';
  let fallback = null;
  let execResult;

  if (preferEnvironment) {
    try {
      execResult = await runInProjectContainer({
        projectId,
        file,
        filePath,
        projectEnv,
        sourceCode,
        stdin: stdin || '',
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DOCKER_UNAVAILABLE') {
        if (isJudge0Configured()) {
          backend = 'judge0';
          fallback = {
            from: 'environment',
            to: 'judge0',
            reason: 'DOCKER_UNAVAILABLE',
            message: 'Project container runtime unavailable; fell back to Judge0 sandbox.',
          };
          execResult = await executeCode({
            sourceCode,
            judge0Id: langConfig.judge0Id,
            stdin: stdin || '',
          });
        } else {
          throw new ApiError(
            503,
            'DOCKER_UNAVAILABLE',
            'Project container runtime (Docker) is unavailable and Judge0 fallback is not configured.'
          );
        }
      } else {
        throw err;
      }
    }
  } else {
    execResult = await executeCode({
      sourceCode,
      judge0Id: langConfig.judge0Id,
      stdin: stdin || '',
    });
  }

  const durationMs =
    execResult.durationMs !== undefined
      ? execResult.durationMs
      : execResult.time !== null && execResult.time !== undefined
        ? Math.round(Number(execResult.time) * 1000)
        : null;

  // 6. Persist immutable execution snapshot and prune beyond 500
  const execution = await createExecution({
    projectId,
    fileId,
    userId,
    fileName: file.name,
    filePath,
    language: file.language,
    languageId: langConfig.judge0Id || null,
    backend,
    sourceCode,
    stdin: stdin || '',
    status: execResult.status,
    statusId: execResult.statusId ?? null,
    statusDescription: execResult.statusDescription || execResult.status,
    stdout: execResult.stdout,
    stderr: execResult.stderr,
    compileOutput: execResult.compileOutput,
    exitCode: execResult.exitCode ?? (execResult.status === 'success' ? 0 : 1),
    time: execResult.time,
    memory: execResult.memory,
    durationMs,
    judge0Token: execResult.token || null,
  });

  emitExecutionEvent(projectId, 'execution:finished', {
    execution,
    ...(fallback ? { fallback } : {}),
  });

  return { execution, fallback, langConfig };
}
