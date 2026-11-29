import { z } from 'zod';
import { LIMITS } from '../constants/limits.js';

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const breakpointItemSchema = z.union([
  z.number().int().positive(),
  z.object({
    line: z.number().int().positive(),
    condition: z.string().max(500).nullable().optional(),
    logMessage: z.string().max(500).nullable().optional(),
    enabled: z.boolean().optional(),
  }),
]);

export const startDebugSchema = z.object({
  params: z.object({
    projectId: z.string().regex(uuidRegex, { message: 'Invalid projectId format' }),
    fileId: z.string().regex(uuidRegex, { message: 'Invalid fileId format' }),
  }),
  body: z.object({
    breakpoints: z
      .array(breakpointItemSchema)
      .max(LIMITS.DEBUG_MAX_BREAKPOINTS_PER_FILE, {
        message: `Maximum ${LIMITS.DEBUG_MAX_BREAKPOINTS_PER_FILE} breakpoints allowed per file`,
      })
      .optional()
      .default([]),
    args: z.union([z.string(), z.array(z.string())]).optional(),
    stdin: z.string().max(LIMITS.STDIN_MAX_BYTES).optional().default(''),
    stopOnEntry: z.boolean().optional().default(true),
  }),
});

export const activeDebugSchema = z.object({
  params: z.object({
    projectId: z.string().regex(uuidRegex, { message: 'Invalid projectId format' }),
  }),
});

export const stopDebugSchema = z.object({
  params: z.object({
    projectId: z.string().regex(uuidRegex, { message: 'Invalid projectId format' }),
    sessionId: z.string().regex(uuidRegex, { message: 'Invalid sessionId format' }),
  }),
});

export const fileBreakpointsParamsSchema = z.object({
  params: z.object({
    projectId: z.string().regex(uuidRegex, { message: 'Invalid projectId format' }),
    fileId: z.string().regex(uuidRegex, { message: 'Invalid fileId format' }),
  }),
});

export const replaceBreakpointsSchema = z.object({
  params: z.object({
    projectId: z.string().regex(uuidRegex, { message: 'Invalid projectId format' }),
    fileId: z.string().regex(uuidRegex, { message: 'Invalid fileId format' }),
  }),
  body: z.object({
    breakpoints: z
      .array(breakpointItemSchema)
      .max(LIMITS.DEBUG_MAX_BREAKPOINTS_PER_FILE, {
        message: `Maximum ${LIMITS.DEBUG_MAX_BREAKPOINTS_PER_FILE} breakpoints allowed per file`,
      }),
  }),
});
