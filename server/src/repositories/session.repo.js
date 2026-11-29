import prisma from '../db/prisma.js';

const DEFAULT_PREFERENCES = {
  aiSuggestions: true,
  suggestionDelayMs: 400,
};

function normalizePreferences(prefs) {
  const raw = typeof prefs === 'object' && prefs !== null ? prefs : {};
  const delayNum = Number(raw.suggestionDelayMs);
  return {
    aiSuggestions: raw.aiSuggestions !== undefined ? Boolean(raw.aiSuggestions) : DEFAULT_PREFERENCES.aiSuggestions,
    suggestionDelayMs: Number.isFinite(delayNum)
      ? Math.min(2000, Math.max(200, Math.round(delayNum)))
      : DEFAULT_PREFERENCES.suggestionDelayMs,
  };
}

/**
 * Creates a new session
 */
export async function createSession(data, db = prisma) {
  return db.session.create({
    data: {
      userId: data.userId,
      tokenHash: data.tokenHash,
      userAgent: data.userAgent || null,
      ip: data.ip || null,
      expiresAt: data.expiresAt,
    },
  });
}

/**
 * Finds session by SHA-256 token hash including user relation
 */
export async function findSessionByTokenHash(tokenHash) {
  return prisma.session.findUnique({
    where: { tokenHash },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          avatarColor: true,
          preferences: true,
        },
      },
    },
  });
}

/**
 * Marks a session as revoked safely
 */
export async function revokeSession(id, db = prisma) {
  return db.session.updateMany({
    where: { id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * Revokes a session directly by its raw token hash (used by logout even when JWT accessToken is expired)
 */
export async function revokeSessionByTokenHash(tokenHash, db = prisma) {
  return db.session.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * Revokes all active sessions for a user (theft detection / password change).
 * Optionally preserves `excludeTokenHash` so the current session stays signed in after password change.
 */
export async function revokeAllUserSessions(userId, db = prisma, excludeTokenHash = null) {
  return db.session.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(excludeTokenHash ? { NOT: { tokenHash: excludeTokenHash } } : {}),
    },
    data: { revokedAt: new Date() },
  });
}

/**
 * Atomically rotates a refresh session under a row-level lock (`FOR UPDATE`).
 * Prevents simultaneous refresh races and enforces theft detection when a revoked token is re-used.
 */
export async function rotateRefreshSessionAtomic({
  tokenHash,
  newTokenHash,
  userAgent = null,
  ip = null,
  expiresAt,
}) {
  return prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw`
      SELECT id, user_id AS "userId", expires_at AS "expiresAt", revoked_at AS "revokedAt"
      FROM sessions
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;

    if (!lockedRows || lockedRows.length === 0) {
      return { status: 'NOT_FOUND' };
    }

    const session = lockedRows[0];

    // Re-use of an already-revoked token -> revoke ALL sessions for that user
    if (session.revokedAt !== null) {
      await tx.session.updateMany({
        where: { userId: session.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return { status: 'REUSED', userId: session.userId };
    }

    if (new Date() > new Date(session.expiresAt)) {
      await tx.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return { status: 'EXPIRED', userId: session.userId };
    }

    const revoked = await tx.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    if (revoked.count !== 1) {
      await tx.session.updateMany({
        where: { userId: session.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return { status: 'REUSED', userId: session.userId };
    }

    const createdSession = await tx.session.create({
      data: {
        userId: session.userId,
        tokenHash: newTokenHash,
        userAgent,
        ip,
        expiresAt,
      },
    });

    const user = await tx.user.findUnique({
      where: { id: session.userId },
      select: {
        id: true,
        name: true,
        email: true,
        avatarColor: true,
        preferences: true,
      },
    });

    if (!user) {
      return { status: 'NOT_FOUND' };
    }

    return {
      status: 'ROTATED',
      session: createdSession,
      user: {
        ...user,
        preferences: normalizePreferences(user.preferences),
      },
    };
  });
}

/**
 * Deletes expired sessions (hourly scheduled cleanup)
 */
export async function deleteExpiredSessions() {
  return prisma.session.deleteMany({
    where: {
      expiresAt: { lt: new Date() },
    },
  });
}
