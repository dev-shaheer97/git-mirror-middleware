import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { logger } from './logger.js';
import { storage } from './storage/index.js';
import { enqueue } from './queue.js';
import * as mirror from './git/mirror.js';
import * as metrics from './metrics.js';

const keyBase = (repo) => `${config.storage.prefix}/${repo.name}/${repo.branch}`;
export const pointerKey = (repo) => `${keyBase(repo)}/latest.json`;
const commitPrefix = (repo) => `${keyBase(repo)}/commits`;

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function requestSync(repo, opts = {}) {
  return enqueue(repo.name, () => runSync(repo, opts), { force: opts.force });
}

async function runSync(repo, { reason = 'manual', force = false, expectedSha } = {}) {
  const log = logger.child({ repo: repo.name, branch: repo.branch, reason });
  const endTimer = metrics.syncDuration.startTimer({ repo: repo.name, branch: repo.branch });
  const labels = { repo: repo.name, branch: repo.branch, reason };
  let tmp;

  try {
    await mirror.ensureMirror(repo);
    await mirror.fetch(repo);
    const sha = await mirror.resolveLocalSha(repo);

    // A push webhook tells us which commit it expects. If the fetch didn't land
    // it, GitHub's replica is lagging — bail and let the retry/poller catch it
    // rather than publishing a pointer we know is stale.
    if (expectedSha && sha !== expectedSha) {
      throw new Error(`fetched ${sha.slice(0, 8)} but webhook announced ${expectedSha.slice(0, 8)}`);
    }

    const pointer = await storage.getJson(pointerKey(repo));
    if (!force && pointer?.commit === sha) {
      metrics.drift.set({ repo: repo.name, branch: repo.branch }, 0);
      metrics.syncTotal.inc({ ...labels, result: 'up_to_date' });
      log.debug({ commit: sha.slice(0, 8) }, 'already mirrored');
      return { status: 'up-to-date', commit: sha };
    }

    metrics.drift.set({ repo: repo.name, branch: repo.branch }, 1);
    const meta = await mirror.commitMeta(repo, sha);
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), `gmm-${repo.name}-`));

    const artifacts = [];
    const wants = (m) => repo.archiveMode === 'both' || repo.archiveMode === m;

    if (wants('tar')) {
      const file = path.join(tmp, `${sha}.tar.gz`);
      await mirror.createTarball(repo, sha, file);
      artifacts.push({ kind: 'tar', file, key: `${commitPrefix(repo)}/${sha}.tar.gz`, contentType: 'application/gzip' });
    }

    if (wants('bundle')) {
      const file = path.join(tmp, `${sha}.bundle`);
      await mirror.createBundle(repo, file);
      await mirror.verifyBundle(repo, file); // catch a corrupt bundle before it becomes the backup
      artifacts.push({ kind: 'bundle', file, key: `${commitPrefix(repo)}/${sha}.bundle`, contentType: 'application/x-git-bundle' });
    }

    for (const a of artifacts) {
      const st = await fs.stat(a.file);
      a.size = st.size;
      a.sha256 = await sha256(a.file);
      metrics.artifactBytes.set({ repo: repo.name, branch: repo.branch, kind: a.kind }, a.size);
    }

    const manifest = {
      repo: repo.name,
      url: repo.url,
      branch: repo.branch,
      commit: sha,
      committedAt: meta.committedAt,
      author: `${meta.authorName} <${meta.authorEmail}>`,
      subject: meta.subject,
      mirroredAt: new Date().toISOString(),
      reason,
      artifacts: artifacts.map(({ kind, key, size, sha256: digest }) => ({ kind, key, size, sha256: digest })),
    };

    // Ordering is the whole game:
    //   1. payloads    2. manifest    3. pointer
    // A crash at any step leaves orphaned objects that prune reclaims later.
    // It can never leave latest.json aimed at something half-written.
    for (const a of artifacts) {
      await storage.putFile(a.key, a.file, {
        contentType: a.contentType,
        metadata: { commit: sha, repo: repo.name, branch: repo.branch, sha256: a.sha256 },
      });
    }
    await storage.putJson(`${commitPrefix(repo)}/${sha}.manifest.json`, manifest);
    await storage.putJson(pointerKey(repo), manifest);

    metrics.drift.set({ repo: repo.name, branch: repo.branch }, 0);
    metrics.lastSyncTimestamp.set({ repo: repo.name, branch: repo.branch }, Date.now() / 1000);
    metrics.syncTotal.inc({ ...labels, result: 'synced' });

    log.info(
      {
        commit: sha.slice(0, 8),
        previous: pointer?.commit?.slice(0, 8) || null,
        subject: meta.subject,
        bytes: artifacts.reduce((n, a) => n + a.size, 0),
      },
      'mirrored',
    );

    await prune(repo).catch((err) => log.warn({ err: err.message }, 'prune failed (non-fatal)'));
    return { status: 'synced', commit: sha, manifest };
  } catch (err) {
    metrics.syncTotal.inc({ ...labels, result: 'failed' });
    log.error({ err: err.message }, 'sync failed');
    throw err;
  } finally {
    endTimer();
    if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Keep the N most recent commit artifact sets; never touch the pointer's commit. */
async function prune(repo) {
  const keep = repo.retention ?? config.sync.retention;
  if (!keep || keep <= 0) return;

  const pointer = await storage.getJson(pointerKey(repo));
  const objects = await storage.list(`${commitPrefix(repo)}/`);

  const byCommit = new Map();
  for (const o of objects) {
    const m = path.basename(o.key).match(/^([0-9a-f]{40})\./);
    if (!m) continue;
    const entry = byCommit.get(m[1]) || { keys: [], ts: 0 };
    entry.keys.push(o.key);
    entry.ts = Math.max(entry.ts, new Date(o.lastModified).getTime());
    byCommit.set(m[1], entry);
  }

  const stale = [...byCommit.entries()]
    .filter(([sha]) => sha !== pointer?.commit)
    .sort((a, b) => b[1].ts - a[1].ts)
    .slice(Math.max(keep - 1, 0))
    .flatMap(([, e]) => e.keys);

  if (stale.length) {
    await storage.deleteMany(stale);
    logger.info({ repo: repo.name, deleted: stale.length, keep }, 'pruned old artifacts');
  }
}

/** Read-only comparison of upstream HEAD against what we published. */
export async function checkDrift(repo) {
  const [remote, pointer] = await Promise.all([
    mirror.resolveRemoteSha(repo),
    storage.getJson(pointerKey(repo)),
  ]);
  const inSync = pointer?.commit === remote;
  metrics.drift.set({ repo: repo.name, branch: repo.branch }, inSync ? 0 : 1);
  return {
    repo: repo.name,
    branch: repo.branch,
    upstream: remote,
    mirrored: pointer?.commit || null,
    mirroredAt: pointer?.mirroredAt || null,
    inSync,
  };
}
