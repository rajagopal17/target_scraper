import cron from 'node-cron';
import type { Logger } from '../log/logger.js';
import { RunInProgressError } from './errors.js';
import type { Orchestrator } from './orchestrator.js';

export interface SchedulerHandle { stop(): void; }

/** node-cron in the configured timezone; disabled when SCHEDULER_ENABLED=false. */
export function startScheduler(orch: Orchestrator, expr: string, timezone: string, logger: Logger,
  enabled = process.env.SCHEDULER_ENABLED !== 'false'): SchedulerHandle | null {
  if (!enabled) {
    logger.info('scheduler disabled (SCHEDULER_ENABLED=false)');
    return null;
  }
  if (!cron.validate(expr)) throw new Error(`invalid cron expression: ${expr}`);
  const task = cron.schedule(expr, async () => {
    try {
      const { runId } = await orch.startRun({ trigger: 'cron' });
      logger.info({ runId }, 'scheduled run started');
    } catch (e) {
      if (e instanceof RunInProgressError) logger.warn({ runId: e.runId }, 'scheduled run skipped: a run is in progress');
      else logger.error({ err: (e as Error).message }, 'scheduled run failed to start');
    }
  }, { timezone });
  logger.info({ schedule: expr, timezone }, 'scheduler started');
  return { stop: () => task.stop() };
}
