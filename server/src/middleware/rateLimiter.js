// server/src/middleware/rateLimiter.js
// Rate limiters for DevSync API (Blueprint Section 7.3, 7.13 & 13.2)

import rateLimit, { ipKeyGenerator, MemoryStore } from 'express-rate-limit';
import ApiError from '../utils/ApiError.js';

const stores = [];

function createLimiter({ windowMs, max, limit, keyGenerator, message }) {
  const store = new MemoryStore();
  stores.push(store);

  return rateLimit({
    windowMs,
    ...(limit !== undefined ? { limit } : { max }),
    store,
    keyGenerator,
    handler: (req, res, next) => {
      next(new ApiError(429, 'RATE_LIMITED', message));
    },
    standardHeaders: true,
    legacyHeaders: false,
  });
}

function ipKey(req) {
  return ipKeyGenerator(req.ip || req.socket?.remoteAddress || '127.0.0.1');
}

/**
 * Login rate limiter: 10 attempts per 15 minutes per IP (Blueprint Section 7.3 & 13.2)
 */
export const loginRateLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: ipKey,
  message: 'Too many login attempts. Please wait 15 minutes before trying again.',
});

/**
 * Registration rate limiter: 10 attempts per 15 minutes per IP (Blueprint Section 13.2)
 */
export const registerRateLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: ipKey,
  message: 'Too many registration attempts. Please try again later.',
});

/**
 * User invite search rate limiter: 30 requests per minute per authenticated user (Blueprint Section 7.3)
 */
export const userSearchRateLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user?.id || ipKey(req),
  message: 'Too many user search requests. Limit is 30 per minute.',
});

/**
 * AI chat SSE rate limiter: 20 requests per minute per user (Blueprint Section 13.2)
 */
export const aiChatRateLimiter = createLimiter({
  windowMs: 60 * 1000,
  limit: () => parseInt(process.env.AI_CHAT_RATE_LIMIT, 10) || 20,
  keyGenerator: (req) => req.user?.id || ipKey(req),
  message: 'Too many AI chat requests. Please wait a minute before trying again.',
});

/**
 * AI inline completion rate limiter: 60 requests per minute per user (Blueprint Page 35)
 */
export const aiCompleteRateLimiter = createLimiter({
  windowMs: 60 * 1000,
  limit: () => parseInt(process.env.AI_COMPLETE_RATE_LIMIT, 10) || 60,
  keyGenerator: (req) => req.user?.id || ipKey(req),
  message: 'Too many code completion requests. Limit is 60 per minute.',
});

/**
 * Resets all Express rate-limiter in-memory stores (for test isolation)
 */
export async function resetRateLimiters() {
  for (const store of stores) {
    if (typeof store.resetAll === 'function') {
      await store.resetAll();
    }
  }
}
