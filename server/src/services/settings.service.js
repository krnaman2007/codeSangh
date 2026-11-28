// server/src/services/settings.service.js
// DevSync Project Settings Service (Endpoint #68 - Mastermind M5/M6)
// Blueprint Section 5.8 & 7.12

import {
  getProjectSettingsRecord,
  upsertProjectSettingsRecord,
} from '../repositories/settings.repo.js';

const defaultRepo = {
  getProjectSettings: getProjectSettingsRecord,
  upsertProjectSettings: upsertProjectSettingsRecord,
};

let activeRepo = defaultRepo;

export function setSettingsRepository(repo) {
  activeRepo = repo || defaultRepo;
}

/**
 * Retrieves project settings (Endpoint #68)
 * Default settings: { aiEnabled: true }
 */
export async function getProjectSettings(projectId) {
  return activeRepo.getProjectSettings(projectId);
}

/**
 * Updates project settings (Endpoint #68)
 * Access: Owner only
 * Emits 'settings:changed' to project room
 */
export async function updateProjectSettings(projectId, { aiEnabled }) {
  const updated = await activeRepo.upsertProjectSettings(projectId, { aiEnabled });

  if (global.io) {
    try {
      global.io.to(`project:${projectId}`).emit('settings:changed', {
        projectId,
        settings: {
          aiEnabled: updated.aiEnabled,
        },
      });
    } catch {
      // Ignore broadcast errors in non-socket environments
    }
  }

  return {
    aiEnabled: updated.aiEnabled,
    updatedAt: updated.updatedAt,
  };
}
