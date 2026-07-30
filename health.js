import express from 'express';
import { config } from '../config.js';
import { storage } from '../storage/index.js';
import { registry } from '../metrics.js';

export const healthRouter = express.Router();

let ready = false;
export const markReady = () => {
  ready = true;
};

// Liveness: the process is up. Never touches a dependency — you do not want
// a transient S3 blip triggering a pod restart loop.
healthRouter.get('/healthz', (_req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

// Readiness: can we actually reach the backing store?
healthRouter.get('/readyz', async (_req, res) => {
  if (!ready) return res.status(503).json({ status: 'starting' });
  try {
    await storage.list(`${config.storage.prefix}/`);
    res.json({ status: 'ready', driver: storage.name });
  } catch (err) {
    res.status(503).json({ status: 'degraded', error: err.message });
  }
});

healthRouter.get('/metrics', async (_req, res) => {
  res.set('Content-Type', registry.contentType);
  res.end(await registry.metrics());
});
