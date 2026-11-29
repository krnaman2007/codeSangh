import {
  listProjectExecutions,
  getExecutionById as getExecutionByIdRepo,
  clearProjectExecutions,
} from '../repositories/execution.repo.js';
import { executeFilePipeline } from '../services/execution.service.js';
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

  const { execution, fallback } = await executeFilePipeline({
    projectId,
    fileId,
    userId: req.user.id,
    userName: req.user.name,
    stdin,
    content,
  });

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
