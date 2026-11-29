import { buildServer } from './api/server.js';
import { createApp } from './app.js';
import { startScheduler } from './core/scheduler.js';

async function main(): Promise<void> {
  const app = createApp();
  if (!app.apiKey) app.logger.warn(`${app.config.api.apiKeyEnv} is not set: every API call except /health will be rejected`);
  const server = await buildServer(app);
  await server.listen({ port: Number(process.env.PORT ?? app.config.api.port), host: process.env.HOST ?? '0.0.0.0' });
  app.logger.info({ port: app.config.api.port }, 'target_scraper listening');
  const scheduler = startScheduler(app.orchestrator, app.config.schedule, app.config.timezone, app.logger);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    app.logger.info({ sig }, 'shutting down');
    scheduler?.stop();
    await app.orchestrator.shutdown(30_000);
    await server.close();
    app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  // readable boot error (config / context / migrations)
  console.error(`target_scraper failed to start: ${(e as Error).message}`);
  process.exit(1);
});
