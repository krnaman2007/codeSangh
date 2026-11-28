import crypto from 'node:crypto';
import env from '../config/env.js';
import ApiError from './ApiError.js';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

/**
 * Resolves the 32-byte AES-256-GCM key from GIT_CRED_KEY (supports 32-byte base64 or 64-char hex).
 */
export function resolveGitCredKey(rawKey = process.env.GIT_CRED_KEY || env.GIT_CRED_KEY) {
  if (!rawKey || typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new ApiError(
      500,
      'GIT_CRED_KEY_MISSING',
      'GIT_CRED_KEY is not configured for encrypting Git credentials'
    );
  }

  const trimmed = rawKey.trim();
  let keyBuf;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuf = Buffer.from(trimmed, 'hex');
  } else {
    keyBuf = Buffer.from(trimmed, 'base64');
  }

  if (keyBuf.length !== 32) {
    throw new ApiError(
      500,
      'GIT_CRED_KEY_INVALID',
      'GIT_CRED_KEY must decode to exactly 32 bytes (256 bits) in base64 or hex'
    );
  }

  return keyBuf;
}

/**
 * Encrypts a plaintext secret using AES-256-GCM with a random 12-byte IV.
 */
export function encryptSecret(plaintext, rawKey) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Secret to encrypt cannot be empty');
  }
  const key = resolveGitCredKey(rawKey);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    tokenEnc: encrypted,
    iv,
    authTag,
  };
}

/**
 * Decrypts an AES-256-GCM encrypted secret buffer set.
 */
export function decryptSecret({ tokenEnc, iv, authTag }, rawKey) {
  const key = resolveGitCredKey(rawKey);
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.isBuffer(iv) ? iv : Buffer.from(iv)
  );
  decipher.setAuthTag(Buffer.isBuffer(authTag) ? authTag : Buffer.from(authTag));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.isBuffer(tokenEnc) ? tokenEnc : Buffer.from(tokenEnc)),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
