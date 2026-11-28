import prisma from '../db/prisma.js';
import { LIMITS } from '../constants/limits.js';

const MAX_OUTPUT_BYTES = 100 * 1024; // 100 KB per output stream (Blueprint 5.6)
const MAX_SOURCE_CHARS = 200000; // CHECK (char_length(source_code) <= 200000)

function truncateUtf8(text, maxBytes) {
  if (text === null || text === undefined) return null;
  const str = String(text);
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8').subarray(0, maxBytes);
  return buf.toString('utf8');
}

function truncateChars(text, maxChars) {
  if (text === null || text === undefined) return null;
  const str = String(text);
  return str.length <= maxChars ? str : str.slice(0, maxChars);
}

function formatExecutionSummary(exec) {
  if (!exec) return null;
  return {
    ...exec,
    time: exec.time !== null && exec.time !== undefined ? Number(exec.time) : null,
    file: exec.fileName
      ? {
          id: exec.fileId,
          name: exec.fileName,
          path: exec.filePath || null,
        }
      : null,
  };
}

/**
 * Creates an immutable execution snapshot entry and atomically prunes oldest rows > 500 per project.
 */
export async function createExecution({
  projectId,
  fileId,
  userId,
  fileName = null,
  filePath = null,
  language,
  languageId = null,
  backend = 'judge0',
  sourceCode = null,
  stdin = null,
  status = null,
  statusId = null,
  statusDescription = null,
  stdout = null,
  stderr = null,
  compileOutput = null,
  exitCode = null,
  time = null,
  memory = null,
  durationMs = null,
  judge0Token = null,
}) {
  const execution = await prisma.$transaction(async (tx) => {
    const created = await tx.execution.create({
      data: {
        projectId,
        fileId,
        userId,
        fileName,
        filePath,
        language,
        languageId,
        backend,
        sourceCode: truncateChars(sourceCode, MAX_SOURCE_CHARS),
        stdin: truncateUtf8(stdin, LIMITS.STDIN_MAX_BYTES || 65536),
        status,
        statusId,
        statusDescription,
        stdout: truncateUtf8(stdout, MAX_OUTPUT_BYTES),
        stderr: truncateUtf8(stderr, MAX_OUTPUT_BYTES),
        compileOutput: truncateUtf8(compileOutput, MAX_OUTPUT_BYTES),
        exitCode,
        time,
        memory,
        durationMs,
        judge0Token,
      },
      select: {
        id: true,
        projectId: true,
        fileId: true,
        userId: true,
        fileName: true,
        filePath: true,
        language: true,
        languageId: true,
        backend: true,
        sourceCode: true,
        stdin: true,
        status: true,
        statusId: true,
        statusDescription: true,
        stdout: true,
        stderr: true,
        compileOutput: true,
        exitCode: true,
        time: true,
        memory: true,
        durationMs: true,
        createdAt: true,
      },
    });

    await tx.$executeRaw`
      DELETE FROM executions
      WHERE id IN (
        SELECT id
        FROM executions
        WHERE project_id = ${projectId}::uuid
        ORDER BY created_at DESC, id DESC
        OFFSET ${LIMITS.EXECUTION_HISTORY_LIMIT}
      )
    `;

    return created;
  });

  return formatExecutionSummary(execution);
}

function buildExecutionWhere(projectId, { fileId, status, range, from, to } = {}) {
  const where = { projectId };

  if (fileId) {
    where.fileId = fileId;
  }

  if (status && status !== 'all') {
    if (status === 'errors') {
      where.status = { not: 'success' };
    } else {
      where.status = status;
    }
  }

  const createdAtFilter = {};
  if (range && range !== 'all') {
    const now = Date.now();
    const hours =
      range === 'today' || range === '24h'
        ? 24
        : range === '7d'
          ? 7 * 24
          : range === '30d'
            ? 30 * 24
            : null;
    if (hours) {
      createdAtFilter.gte = new Date(now - hours * 60 * 60 * 1000);
    }
  }
  if (from) createdAtFilter.gte = new Date(from);
  if (to) createdAtFilter.lte = new Date(to);

  if (Object.keys(createdAtFilter).length > 0) {
    where.createdAt = createdAtFilter;
  }

  return where;
}

/**
 * Lists execution snapshots for a project with server-side filters and pagination (latest first).
 * Works cleanly even when the original FileNode has been deleted.
 */
export async function listProjectExecutions(
  projectId,
  { limit = 50, offset = 0, fileId, status, range, from, to } = {}
) {
  const where = buildExecutionWhere(projectId, { fileId, status, range, from, to });

  const [total, rows] = await Promise.all([
    prisma.execution.count({ where }),
    prisma.execution.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: Math.min(limit, 100),
      select: {
        id: true,
        projectId: true,
        fileId: true,
        userId: true,
        fileName: true,
        filePath: true,
        language: true,
        languageId: true,
        backend: true,
        status: true,
        statusId: true,
        statusDescription: true,
        exitCode: true,
        time: true,
        memory: true,
        durationMs: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    }),
  ]);

  return {
    total,
    executions: rows.map(formatExecutionSummary),
  };
}

/**
 * Gets a single execution detail including its immutable source & I/O snapshot
 */
export async function getExecutionById(executionId, projectId) {
  const row = await prisma.execution.findFirst({
    where: {
      id: executionId,
      projectId,
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          avatarColor: true,
        },
      },
    },
  });

  return formatExecutionSummary(row);
}

/**
 * Clears execution history for a project
 */
export async function clearProjectExecutions(projectId) {
  return prisma.execution.deleteMany({
    where: { projectId },
  });
}
