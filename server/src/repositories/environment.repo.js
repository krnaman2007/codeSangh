import prisma from '../db/prisma.js';

const MAX_BUILD_LOG_BYTES = 200 * 1024;

function serializeEnvironment(row) {
  if (!row) return { configured: false };
  return {
    configured: true,
    projectId: row.projectId,
    runtime: row.runtime,
    runtimeVersion: row.runtimeVersion,
    dependencies: row.dependencies || [],
    envVars: row.envVars || {},
    setupCommand: row.setupCommand || null,
    runCommand: row.runCommand || null,
    executionMode: row.executionMode,
    configHash: row.configHash || null,
    imageTag: row.imageTag || null,
    status: row.status,
    buildLog: row.buildLog || '',
    builtAt: row.builtAt ? row.builtAt.toISOString() : null,
    updatedById: row.updatedById || null,
    updatedBy: row.updatedBy
      ? { id: row.updatedBy.id, name: row.updatedBy.name }
      : { id: row.updatedById || null, name: 'DevSync Developer' },
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

/**
 * Reads project environment config & build state (Blueprint Section 5.8)
 */
export async function getProjectEnvironmentRecord(projectId) {
  const row = await prisma.projectEnvironment.findUnique({
    where: { projectId },
    include: {
      updatedBy: {
        select: { id: true, name: true },
      },
    },
  });
  return serializeEnvironment(row);
}

/**
 * Upserts project environment spec & status
 */
export async function upsertProjectEnvironmentRecord({
  projectId,
  runtime,
  runtimeVersion,
  dependencies = [],
  envVars = {},
  setupCommand = null,
  runCommand = null,
  executionMode = 'environment',
  configHash = null,
  imageTag = null,
  status = 'draft',
  buildLog = '',
  builtAt = null,
  updatedById = null,
}) {
  const row = await prisma.projectEnvironment.upsert({
    where: { projectId },
    create: {
      projectId,
      runtime,
      runtimeVersion,
      dependencies,
      envVars,
      setupCommand,
      runCommand,
      executionMode,
      configHash,
      imageTag,
      status,
      buildLog,
      builtAt,
      updatedById,
    },
    update: {
      runtime,
      runtimeVersion,
      dependencies,
      envVars,
      setupCommand,
      runCommand,
      executionMode,
      configHash,
      imageTag,
      status,
      buildLog,
      builtAt,
      updatedById,
    },
    include: {
      updatedBy: {
        select: { id: true, name: true },
      },
    },
  });

  return serializeEnvironment(row);
}

/**
 * Updates build status / timestamps / capped build log
 */
export async function updateEnvironmentBuildState(
  projectId,
  { status, buildLog, builtAt, updatedById }
) {
  const data = {};
  if (status !== undefined) data.status = status;
  if (buildLog !== undefined) {
    data.buildLog =
      buildLog.length > MAX_BUILD_LOG_BYTES
        ? buildLog.slice(buildLog.length - MAX_BUILD_LOG_BYTES)
        : buildLog;
  }
  if (builtAt !== undefined) data.builtAt = builtAt ? new Date(builtAt) : null;
  if (updatedById !== undefined) data.updatedById = updatedById;

  const row = await prisma.projectEnvironment.update({
    where: { projectId },
    data,
    include: {
      updatedBy: {
        select: { id: true, name: true },
      },
    },
  });

  return serializeEnvironment(row);
}

/**
 * Atomically appends streamed Docker build output while capping stored log to 200 KB
 */
export async function appendEnvironmentBuildLog(projectId, chunk) {
  if (!chunk) return;
  await prisma.$executeRaw`
    UPDATE project_environments
    SET build_log = right(COALESCE(build_log, '') || ${String(chunk)}, ${MAX_BUILD_LOG_BYTES}::int),
        updated_at = now()
    WHERE project_id = ${projectId}::uuid
  `;
}

export async function deleteProjectEnvironmentRecord(projectId) {
  return prisma.projectEnvironment.deleteMany({
    where: { projectId },
  });
}

export async function markInterruptedEnvBuildsFailed() {
  return prisma.$executeRaw`
    UPDATE project_environments
    SET status = 'failed',
        build_log = right(COALESCE(build_log, '') || E'\n[Build failed] Server restarted while environment build was in progress.\n', ${MAX_BUILD_LOG_BYTES}::int),
        updated_at = now()
    WHERE status = 'building'
  `;
}
