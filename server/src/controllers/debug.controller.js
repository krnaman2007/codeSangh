import { findNodeById, getFileBreakpoints, updateFileBreakpoints } from '../repositories/node.repo.js';
import {
  getActiveDebugSession,
  findDebugSessionById,
  updateDebugSessionState,
} from '../repositories/debug.repo.js';
import { getLanguageByKey } from '../constants/languages.js';
import {
  normalizeBreakpoints,
  startDapSession,
  stopDapSession,
  syncLiveBreakpoints,
  getDapRuntimeSnapshot,
} from '../services/debug.service.js';
import { emitDebugEvent } from '../sockets/index.js';
import { sendSuccess } from '../utils/respond.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';

/**
 * POST /api/v1/projects/:projectId/files/:fileId/debug (Endpoint #33)
 * Start a live collaborative DAP debug session inside the project container.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const startDebugSession = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;
  const { breakpoints, args, stdin, stopOnEntry } = req.body;

  const file = await findNodeById(fileId);
  if (!file || file.projectId !== projectId || file.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  const session = await startDapSession({
    projectId,
    file,
    startedBy: req.user,
    breakpoints,
    args,
    stdin,
    stopOnEntry,
  });

  return sendSuccess(res, { session }, 201);
});

/**
 * GET /api/v1/projects/:projectId/debug/sessions/active (Endpoint #34)
 * Get current active debug session for this project, if any.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getActiveSession = asyncHandler(async (req, res) => {
  const { projectId } = req.params;

  const session = await getActiveDebugSession(projectId);
  if (!session) {
    return sendSuccess(res, { session: null }, 200);
  }

  const live = getDapRuntimeSnapshot(session.id);
  return sendSuccess(
    res,
    {
      session: live
        ? {
            ...session,
            status: live.status,
            currentLine: live.currentLine,
            callStack: live.callStack,
            scopes: live.scopes,
            variables: live.variables,
            watchExpressions: live.watchExpressions,
            watchResults: live.watchResults,
            outputTail: live.outputTail,
            staleCode: live.staleCode,
          }
        : session,
    },
    200
  );
});

/**
 * DELETE /api/v1/projects/:projectId/debug/sessions/:sessionId (Endpoint #35)
 * Stop the active debug session (terminates debuggee and DAP adapter).
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const stopSession = asyncHandler(async (req, res) => {
  const { projectId, sessionId } = req.params;

  const session = await findDebugSessionById(sessionId, projectId);
  if (!session || session.projectId !== projectId) {
    throw new ApiError(404, 'NOT_FOUND', 'Debug session not found');
  }

  await stopDapSession(sessionId, projectId, {
    reason: 'stopped',
    by: req.user?.name || null,
  });

  return res.status(204).send();
});

/**
 * GET /api/v1/projects/:projectId/files/:fileId/breakpoints (Endpoint #36)
 * List breakpoints of a file.
 * Access: Viewer+ (Blueprint & PDF Page 6)
 */
export const getBreakpoints = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;

  const file = await findNodeById(fileId);
  if (!file || file.projectId !== projectId || file.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  const breakpoints = await getFileBreakpoints(fileId, projectId);

  return sendSuccess(res, { breakpoints: breakpoints || [] }, 200);
});

/**
 * PUT /api/v1/projects/:projectId/files/:fileId/breakpoints (Endpoint #37)
 * Replace breakpoints of a file and sync live DAP adapter if active.
 * Access: Editor+ (Blueprint & PDF Page 6)
 */
export const replaceBreakpoints = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;
  const { breakpoints } = req.body;

  const file = await findNodeById(fileId);
  if (!file || file.projectId !== projectId || file.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  const langConfig = getLanguageByKey(file.language);
  if (!langConfig || !langConfig.debug) {
    throw new ApiError(
      400,
      'LANGUAGE_NOT_DEBUGGABLE',
      `Language '${file.language}' does not support debugging`
    );
  }

  const lineCount = (file.content || '').split(/\r?\n/).length;
  const normalized = normalizeBreakpoints(breakpoints, Math.max(1, lineCount));

  const seenLines = new Set();
  const uniqueBreakpoints = [];
  for (const bp of normalized) {
    if (!seenLines.has(bp.line)) {
      seenLines.add(bp.line);
      uniqueBreakpoints.push(bp);
    }
  }

  const updatedFile = await updateFileBreakpoints(fileId, projectId, uniqueBreakpoints, req.user.id);

  const activeSession = await getActiveDebugSession(projectId);
  if (activeSession && activeSession.fileId === fileId) {
    await updateDebugSessionState(activeSession.id, projectId, { breakpoints: uniqueBreakpoints });
  }
  await syncLiveBreakpoints(projectId, fileId, uniqueBreakpoints);

  emitDebugEvent(projectId, 'debug:breakpoints-changed', {
    fileId,
    breakpoints: updatedFile.breakpoints,
  });

  return sendSuccess(res, { breakpoints: updatedFile.breakpoints }, 200);
});
