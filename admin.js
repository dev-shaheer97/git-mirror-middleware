import crypto from 'node:crypto';
import express from 'express';
import { config, getRepo } from '../config.js';
import { storage } from '../storage/index.js';
import { requestSync, checkDrift, pointerKey } from '../sync.js';

export const adminRouter = express.Router();
adminRouter.use(express.json());

adminRouter.use((req, res, next) => {
  if (!config.adminToken) return res.status(503).json({ error: 'ADMIN_TOKEN not configured' });
  const given = Buffer.from(req.get('x-admin-token') || '');
  const want = Buffer.from(config.adminToken);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

/** What we currently hold for every configured repo. */
adminRouter.get('/status', async (_req, res, next) => {
  try {
    const repos = await Promise.all(
      config.repos.map(async (r) => {
        const pointer = await storage.getJson(pointerKey(r));
        return {
          repo: r.name,
          branch: r.branch,
          archiveMode: r.archiveMode,
          commit: pointer?.commit || null,
          subject: pointer?.subject || null,
          mirroredAt: pointer?.mirroredAt || null,
          artifacts: pointer?.artifacts || [],
        };
      }),
    );
    res.json({ storage: storage.location, driver: storage.name, repos });
  } catch (err) {
    next(err);
  }
});

/** Compares upstream HEAD to the published pointer. Cheap enough to alert on. */
adminRouter.get('/verify', async (_req, res, next) => {
  try {
    res.json({ results: await Promise.all(config.repos.map(checkDrift)) });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/sync/:repo', async (req, res, next) => {
  const repo = getRepo(req.params.repo);
  if (!repo) return res.status(404).json({ error: `unknown repo ${req.params.repo}` });
  try {
    const result = await requestSync(repo, { reason: 'admin', force: req.body?.force === true });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/** Full history of what we hold for a repo, newest first. */
adminRouter.get('/history/:repo', async (req, res, next) => {
  const repo = getRepo(req.params.repo);
  if (!repo) return res.status(404).json({ error: `unknown repo ${req.params.repo}` });
  try {
    const objects = await storage.list(`${config.storage.prefix}/${repo.name}/${repo.branch}/commits/`);
    const commits = objects
      .filter((o) => o.key.endsWith('.manifest.json'))
      .sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified))
      .map((o) => ({ key: o.key, commit: o.key.match(/([0-9a-f]{40})\.manifest/)?.[1], mirroredAt: o.lastModified }));
    res.json({ repo: repo.name, branch: repo.branch, count: commits.length, commits });
  } catch (err) {
    next(err);
  }
});
