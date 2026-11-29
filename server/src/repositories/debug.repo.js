import prisma from '../db/prisma.js';
import ApiError from '../utils/ApiError.js';

const ACTIVE_STATUSES = ['starting', 'running', 'paused'];

const USER_DEBUG_SELECT = {
  id: true,
  name: true,
  email: true,
  avatarColor: true,
};

const FILE_DEBUG_SELECT = {
  id: true,
  name: true,
  language: true,
};

function serializeDebugSession(session) {
  if (!session) return null;
  return {
    ...session,
    debugAdapter: session.adapter,
    stoppedAt: session.endedAt,
  };
}

/**
 * Starts a new debug session. Enforces one active session per project via both
 * a transaction check and the partial unique index `debug_one_active_idx` (409 DEBUG_SESSION_ACTIVE).
 */
export async function createDebugSession({
  projectId,
  fileId,
  startedById,
  language,
  debugAdapter,
  adapter,
  breakpoints = [],
  currentLine = 1,
  variables = {},
  callStack = [],
}) {
  try {
    const session = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE
      `;

      const existingActive = await tx.debugSession.findFirst({
        where: {
          projectId,
          status: { in: ACTIVE_STATUSES },
        },
        select: { id: true },
      });

      if (existingActive) {
        throw new ApiError(
          409,
          'DEBUG_SESSION_ACTIVE',
          'A debug session is already active for this project',
          [{ field: 'sessionId', activeSessionId: existingActive.id }]
        );
      }

      return tx.debugSession.create({
        data: {
          projectId,
          fileId,
          startedById,
          language,
          adapter: adapter || debugAdapter || 'custom',
          status: 'starting',
          breakpoints,
          currentLine,
          variables,
          callStack,
        },
        include: {
          startedBy: { select: USER_DEBUG_SELECT },
          file: { select: FILE_DEBUG_SELECT },
        },
      });
    });

    return serializeDebugSession(session);
  } catch (err) {
    if (
      err?.code === 'P2002' &&
      String(err?.meta?.target || err?.message || '').includes('debug_one_active_idx')
    ) {
      const existing = await prisma.debugSession
        .findFirst({
          where: { projectId, status: { in: ACTIVE_STATUSES } },
          select: { id: true },
        })
        .catch(() => null);
      throw new ApiError(
        409,
        'DEBUG_SESSION_ACTIVE',
        'A debug session is already active for this project',
        existing ? [{ field: 'sessionId', activeSessionId: existing.id }] : []
      );
    }
    throw err;
  }
}

/**
 * Gets the current active debug session for a project
 */
export async function getActiveDebugSession(projectId) {
  const session = await prisma.debugSession.findFirst({
    where: {
      projectId,
      status: { in: ACTIVE_STATUSES },
    },
    include: {
      startedBy: { select: USER_DEBUG_SELECT },
      file: { select: FILE_DEBUG_SELECT },
    },
    orderBy: {
      startedAt: 'desc',
    },
  });

  return serializeDebugSession(session);
}

/**
 * Finds debug session by ID
 */
export async function findDebugSessionById(sessionId, projectId) {
  const session = await prisma.debugSession.findFirst({
    where: {
      id: sessionId,
      projectId,
    },
    include: {
      startedBy: { select: USER_DEBUG_SELECT },
      file: { select: FILE_DEBUG_SELECT },
    },
  });

  return serializeDebugSession(session);
}

/**
 * Stops an active debug session cleanly
 */
export async function stopDebugSession(
  sessionId,
  projectId,
  stopReason = 'stopped',
  finalStatus = 'ended'
) {
  return prisma.debugSession.updateMany({
    where: {
      id: sessionId,
      projectId,
      status: { in: ACTIVE_STATUSES },
    },
    data: {
      status: finalStatus === 'failed' ? 'failed' : 'ended',
      stopReason,
      endedAt: new Date(),
    },
  });
}

export async function markInterruptedDebugSessionsFailed() {
  return prisma.debugSession.updateMany({
    where: {
      status: { in: ACTIVE_STATUSES },
    },
    data: {
      status: 'failed',
      stopReason: 'server_restarted',
      endedAt: new Date(),
    },
  });
}

/**
 * Ends all active debug sessions for a project (used during cleanup/shutdown)
 */
export async function stopProjectDebugSessions(projectId, stopReason = 'deleted') {
  return prisma.debugSession.updateMany({
    where: {
      projectId,
      status: { in: ACTIVE_STATUSES },
    },
    data: {
      status: 'ended',
      stopReason,
      endedAt: new Date(),
    },
  });
}

/**
 * Updates debug session state (e.g., currentLine, variables, status)
 */
export async function updateDebugSessionState(sessionId, projectId, data) {
  const normalizedData = { ...data };
  if (normalizedData.debugAdapter !== undefined) {
    normalizedData.adapter = normalizedData.debugAdapter;
    delete normalizedData.debugAdapter;
  }
  if (normalizedData.stoppedAt !== undefined) {
    normalizedData.endedAt = normalizedData.stoppedAt;
    delete normalizedData.stoppedAt;
  }

  const session = await prisma.debugSession.update({
    where: { id: sessionId },
    data: normalizedData,
    include: {
      startedBy: { select: USER_DEBUG_SELECT },
      file: { select: FILE_DEBUG_SELECT },
    },
  });

  return serializeDebugSession(session);
}
