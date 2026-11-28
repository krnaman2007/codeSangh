import bcrypt from 'bcryptjs';
import env from '../config/env.js';
import {
  createUser,
  findUserByEmail,
  findUserWithPasswordByEmail,
  findUserById,
  updateLastLogin,
  normalizeUserPreferences,
} from '../repositories/user.repo.js';
import {
  createSession,
  revokeSessionByTokenHash,
  rotateRefreshSessionAtomic,
} from '../repositories/session.repo.js';
import {
  generateAccessToken,
  generateRefreshToken,
  hashToken,
  getRefreshTokenExpiresAt,
  setRefreshTokenCookie,
  clearRefreshTokenCookie,
} from '../services/token.service.js';
import { getRandomColor } from '../utils/colors.js';
import { sendSuccess } from '../utils/respond.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';

function serializeAuthUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarColor: user.avatarColor,
    preferences: normalizeUserPreferences(user.preferences),
  };
}

/**
 * POST /api/v1/auth/register (Endpoint #3)
 * Creates account and logs user in immediately with persisted default preferences.
 */
export const register = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;

  const existingUser = await findUserByEmail(email);
  if (existingUser) {
    throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(password, env.BCRYPT_ROUNDS);
  const avatarColor = getRandomColor();

  const user = await createUser({
    name,
    email,
    passwordHash,
    avatarColor,
  });

  const accessToken = generateAccessToken(user);
  const rawRefreshToken = generateRefreshToken();
  const tokenHash = hashToken(rawRefreshToken);
  const expiresAt = getRefreshTokenExpiresAt();

  await createSession({
    userId: user.id,
    tokenHash,
    userAgent: req.headers['user-agent'],
    ip: req.ip,
    expiresAt,
  });

  setRefreshTokenCookie(res, rawRefreshToken);

  return sendSuccess(
    res,
    {
      user: serializeAuthUser(user),
      accessToken,
    },
    201
  );
});

/**
 * POST /api/v1/auth/login (Endpoint #4)
 * Authenticates user and issues access token + refresh cookie + persisted preferences.
 */
export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await findUserWithPasswordByEmail(email);
  if (!user) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const isMatch = await bcrypt.compare(password, user.passwordHash);
  if (!isMatch) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  await updateLastLogin(user.id);

  const accessToken = generateAccessToken(user);
  const rawRefreshToken = generateRefreshToken();
  const tokenHash = hashToken(rawRefreshToken);
  const expiresAt = getRefreshTokenExpiresAt();

  await createSession({
    userId: user.id,
    tokenHash,
    userAgent: req.headers['user-agent'],
    ip: req.ip,
    expiresAt,
  });

  setRefreshTokenCookie(res, rawRefreshToken);

  return sendSuccess(
    res,
    {
      user: serializeAuthUser(user),
      accessToken,
    },
    200
  );
});

/**
 * POST /api/v1/auth/refresh (Endpoint #5)
 * Concurrency-safe refresh token rotation under PostgreSQL row locking.
 */
export const refresh = asyncHandler(async (req, res) => {
  const rawRefreshToken = req.cookies?.refreshToken;

  if (!rawRefreshToken) {
    throw new ApiError(401, 'AUTH_REQUIRED', 'Refresh token required');
  }

  const tokenHash = hashToken(rawRefreshToken);
  const newRawRefreshToken = generateRefreshToken();
  const newTokenHash = hashToken(newRawRefreshToken);
  const newExpiresAt = getRefreshTokenExpiresAt();

  const result = await rotateRefreshSessionAtomic({
    tokenHash,
    newTokenHash,
    userAgent: req.headers['user-agent'],
    ip: req.ip,
    expiresAt: newExpiresAt,
  });

  if (result.status === 'NOT_FOUND') {
    clearRefreshTokenCookie(res);
    throw new ApiError(401, 'AUTH_REQUIRED', 'Invalid refresh token');
  }

  if (result.status === 'REUSED') {
    clearRefreshTokenCookie(res);
    throw new ApiError(401, 'AUTH_REQUIRED', 'Revoked token re-used. All sessions have been terminated.');
  }

  if (result.status === 'EXPIRED') {
    clearRefreshTokenCookie(res);
    throw new ApiError(401, 'AUTH_REQUIRED', 'Refresh token has expired');
  }

  setRefreshTokenCookie(res, newRawRefreshToken);

  const accessToken = generateAccessToken(result.user);

  return sendSuccess(
    res,
    {
      accessToken,
      user: serializeAuthUser(result.user),
    },
    200
  );
});

/**
 * POST /api/v1/auth/logout (Endpoint #6)
 * Revokes the current server refresh session directly from the refreshToken cookie
 * so logout succeeds even when the short-lived access token is expired or missing.
 */
export const logout = asyncHandler(async (req, res) => {
  const rawRefreshToken = req.cookies?.refreshToken;

  if (rawRefreshToken) {
    const tokenHash = hashToken(rawRefreshToken);
    await revokeSessionByTokenHash(tokenHash);
  }

  clearRefreshTokenCookie(res);
  return res.status(204).send();
});

/**
 * GET /api/v1/auth/me (Endpoint #7)
 * Returns current authenticated user and persisted preferences.
 */
export const getMe = asyncHandler(async (req, res) => {
  const user = await findUserById(req.user.id);

  if (!user) {
    throw new ApiError(404, 'NOT_FOUND', 'User not found');
  }

  return sendSuccess(
    res,
    {
      user: serializeAuthUser(user),
    },
    200
  );
});
