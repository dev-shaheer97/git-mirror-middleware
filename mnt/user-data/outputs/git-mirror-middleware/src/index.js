import fs from 'node:fs/promises';
import express from 'express';
import pinoHttp from 'pino-http';
import { config } from './config.js';
import { logger } from './logger.js';
import { storage } from './storage/index.js';
import { webhookRouter } from './routes/webhook.js';
import { adminRouter } from './routes/admin.js';
import { healthRouter, markReady } from './routes/health.js';
import { startPoller, stopPoller } from './poller.js';
import { requestSync } from './sync.js';
import { drain } from './queue.js';

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/metrics' || req.url === '/healthz' } }));

app.use('/', healthRouter);
app.use('/webhook', webhookRouter);
app.use('/admin', adminRouter);

app.use((err, req, res, _next) => {
  req.log.error({ err: err.message }, 'request failed');
  res.status(500).json({ error: err.message });
});

async function main() {
  await fs.mkdir(config.workDir, { recursive: true });

  const server = app.listen(config.port, () => {
    logger.info(
      {
        port: config.port,
        storage: storage.location,
        driver: storage.name,
        repos: config.repos.map((r) => `${r.name}@${r.branch}`),
      },
      'git-mirror-middleware listening',
    );
    markReady();
  });

  // Startup reconcile: whatever happened while we were down, converge now.
  for (const repo of config.repos) {
    requestSync(repo, { reason: 'startup' }).catch((err) =>
      logger.error({ repo: repo.name, err: err.message }, 'startup sync failed'),
    );
  }

  startPoller();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    stopPoller();
    server.close();
    // Let in-flight syncs finish so we never abandon a half-published commit.
    await Promise.race([drain(), new Promise((r) => setTimeout(r, 30_000))]);
    logger.info('drained, exiting');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));
}

main().catch((err) => {
  logger.fatal({ err: err.message }, 'startup failed');
  process.exit(1);
});
