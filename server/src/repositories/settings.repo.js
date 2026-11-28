import prisma from '../db/prisma.js';

/**
 * Project Settings repository (Blueprint Section 5.8 & Endpoint #68)
 */

export async function getProjectSettingsRecord(projectId) {
  const row = await prisma.projectSettings.findUnique({
    where: { projectId },
  });

  if (!row) {
    return {
      aiEnabled: true,
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    aiEnabled: row.aiEnabled,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function upsertProjectSettingsRecord(projectId, { aiEnabled }) {
  const row = await prisma.projectSettings.upsert({
    where: { projectId },
    create: {
      projectId,
      aiEnabled: Boolean(aiEnabled),
    },
    update: {
      aiEnabled: Boolean(aiEnabled),
    },
  });

  return {
    aiEnabled: row.aiEnabled,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function deleteProjectSettingsRecord(projectId) {
  return prisma.projectSettings.deleteMany({
    where: { projectId },
  });
}
