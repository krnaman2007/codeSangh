import cron from 'node-cron';
import { deleteExpiredSessions } from '../repositories/session.repo.js';

/**
 * Starts scheduled hourly cleanup of expired refresh sessions (Blueprint Section 5.2).
 */
export function startSessionCleanupJob({
  cronExpression = '0 * * * *',
  logger = console,
  cleanupFn = deleteExpiredSessions,
} = {}) {
  const runCleanup = async () => {
    try {
      const result = await cleanupFn();
      if (result?.count > 0) {
        logger?.info?.(`🧹 Cleaned up ${result.count} expired auth sessions.`);
      }
      return result;
    } catch (err) {
      logger?.warn?.(`⚠️ Scheduled session cleanup failed: ${err.message}`);
      return null;
    }
  };

  const task = cron.schedule(cronExpression, runCleanup, {
    scheduled: true,
  });

  return {
    task,
    runNow: runCleanup,
    stop: () => {
      try {
        task.stop();
        if (typeof task.destroy === 'function') {
          task.destroy();
        }
      } catch {
        // Ignore cleanup stop errors on shutdown
      }
    },
  };
}
