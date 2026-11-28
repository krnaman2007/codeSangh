import { findNodeById } from '../repositories/node.repo.js';
import {
  createExecution,
  listProjectExecutions,
  getExecutionById as getExecutionByIdRepo,
  clearProjectExecutions,
} from '../repositories/execution.repo.js';
import { getLanguageByKey } from '../constants/languages.js';
import { executeCode, isJudge0Configured } from '../services/judge0.service.js';
import { runInProjectContainer } from '../services/containerRunner.service.js';
import { getProjectEnvironment } from '../services/environment.service.js';
import { emitExecutionEvent } from '../sockets/index.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { enforceRunRateLimit } from '../utils/rateLimiter.js';
import { sendSuccess } from '../utils/respond.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';

/**
 * POST /api/v1/projects/:projectId/files/:fileId/run (Endpoint #29)
 * Executes runnable files via the project container (when ready & executionMode === 'environment',
 * falling back to Judge0 when Docker is unavailable) or directly via Judge0.
 * Never executes arbitrary user code on the host OS.
 * Access: Editor+ (Blueprint Section 7.6 & 9.1)
 */
export const runFile = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;
  const { stdin, content } = req.body;

  // 1. Enforce rate limiting: 10 runs per minute per user (Blueprint Section 4.3 & 7.6)
  enforceRunRateLimit(req.user.id);

  // 2. Fetch and validate file node
  const file = await findNodeById(fileId);
  if (!file || file.projectId !== projectId || file.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  // 3. Validate language is runnable (mode === 'run' with judge0Id)
  const langConfig = getLanguageByKey(file.language);
  if (!langConfig || langConfig.mode !== 'run' || !langConfig.judge0Id) {
    throw new ApiError(
      400,
      'LANGUAGE_NOT_RUNNABLE',
      `Language '${file.language}' does not support execution`
    );
  }

  // 4. Determine code to execute (explicit draft > live Yjs doc > saved DB file content)
  const liveContent = yjsManager.getLiveContent(fileId);
  const sourceCode =
    content !== undefined ? content : liveContent !== null ? liveContent : file.content;

  const filePath = await computeNodePath(file, findNodeById);

  emitExecutionEvent(projectId, 'execution:started', {
    fileId,
    fileName: file.name,
    userId: req.user.id,
    userName: req.user.name,
  });

  // 5. Choose execution backend per Blueprint Section 9.1 & 9.4
  const projectEnv = await getProjectEnvironment(projectId);
  const preferEnvironment = Boolean(
    projectEnv?.configured &&
      projectEnv.status === 'ready' &&
      projectEnv.executionMode === 'environment'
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

  // 6. Record immutable execution snapshot in database
  const execution = await createExecution({
    projectId,
    fileId,
    userId: req.user.id,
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

  emitExecutionEvent(projectId, 'execution:finished', { execution, ...(fallback ? { fallback } : {}) });

  return sendSuccess(res, { execution, ...(fallback ? { fallback } : {}) }, 200);
});

/**
 * GET /api/v1/projects/:projectId/executions (Endpoint #30)
 * Lists execution history for project with server-side filters & pagination.
 * Access: Viewer+ (Blueprint Section 7.6)
 */
export const getExecutions = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { limit, offset, fileId, status, range, from, to } = req.query;

  const data = await listProjectExecutions(projectId, {
    limit: limit ? parseInt(limit, 10) : 50,
    offset: offset ? parseInt(offset, 10) : 0,
    fileId,
    status,
    range,
    from,
    to,
  });

  return sendSuccess(res, data, 200);
});

/**
 * GET /api/v1/projects/:projectId/executions/:executionId (Endpoint #31)
 * Gets details of a single execution.
 * Access: Viewer+ (Blueprint Section 7.6)
 */
export const getExecution = asyncHandler(async (req, res) => {
  const { projectId, executionId } = req.params;

  const execution = await getExecutionByIdRepo(executionId, projectId);
  if (!execution) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution record not found');
  }

  return sendSuccess(res, { execution }, 200);
});

/**
 * DELETE /api/v1/projects/:projectId/executions (Endpoint #32)
 * Clears execution history for project.
 * Access: Owner (Blueprint Section 7.6)
 */
export const clearExecutions = asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  await clearProjectExecutions(projectId);

  return res.status(204).send();
});
