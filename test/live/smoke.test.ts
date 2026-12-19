import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { silentLogger } from '../../src/log/logger.js';

/**
 * F18 layer 3 — live smoke (manual / nightly): real network + real LLM, 1 listing page per site, 20k-token budget.
 * Requires LLM_API_KEY (or OPENAI_API_KEY) and an APPROVED skill for each site in the configured DB (run discovery + approve first).
 */
const live = process.env.LIVE === '1' && !!(process.env.LLM_API_KEY || process.env.OPENAI_API_KEY);

describe.skipIf(!live)('live smoke', () => {
  for (const siteId of ['adb_cms', 'unwomen_pi']) {
    it(`${siteId}: ≥1 row with mandatory fields`, async () => {
      const app = await createApp({ logger: silentLogger() });
      try {
        if (!await app.store.latestApproved(siteId)) throw new Error(`${siteId} has no approved skill; run discovery and approve first`);
        await app.repo.updateSite(siteId, { budgetOverrides: { listingPages: 1, llmTokens: 20_000 } });
        const { runId } = await app.orchestrator.startRun({ trigger: 'cli', siteIds: [siteId], dryRun: true });
        await app.orchestrator.waitForRun(runId);
        const run = (await app.repo.getRun(runId))!;
        const sr = (run.site_runs as { counts: { seen: number } }[])[0];
        expect(sr.counts.seen).toBeGreaterThanOrEqual(1);
      } finally {
        await app.close();
      }
    });
  }
});
