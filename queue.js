import { config } from './config.js';
import { logger } from './logger.js';
import { queueDepth } from './metrics.js';

const chains = new Map();   // repo -> tail promise
const pending = new Map();  // repo -> queued (not yet running) job count
const coalesced = new Map(); // repo -> true if a plain sync is already waiting

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Serialize work per repo. Two syncs of the same repo must never interleave —
 * they share a mirror directory and a storage pointer.
 *
 * Coalescing: if a sync for this repo is already queued and not yet running,
 * a second trigger is dropped. Ten pushes in ten seconds should produce one
 * extra fetch, not ten. `force` jobs are never coalesced.
 */
export function enqueue(key, fn, { coalesce = true, force = false } = {}) {
  if (coalesce && !force && coalesced.get(key)) {
    logger.debug({ repo: key }, 'coalesced into pending job');
    return chains.get(key) || Promise.resolve({ status: 'coalesced' });
  }
  if (coalesce && !force) coalesced.set(key, true);

  const depth = (pending.get(key) || 0) + 1;
  pending.set(key, depth);
  queueDepth.set({ repo: key }, depth);

  const prev = chains.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {}) // a failed predecessor must not poison the chain
    .then(async () => {
      coalesced.delete(key);
      const left = (pending.get(key) || 1) - 1;
      pending.set(key, left);
      queueDepth.set({ repo: key }, left);
      return runWithRetry(key, fn);
    });

  chains.set(key, next);
  return next;
}

async function runWithRetry(key, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= config.sync.retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === config.sync.retries) break;
      const wait = config.sync.backoffMs * 2 ** (attempt - 1);
      logger.warn(
        { repo: key, attempt, retries: config.sync.retries, wait, err: err.message },
        'job failed, retrying',
      );
      await sleep(wait);
    }
  }
  throw lastErr;
}

export async function drain() {
  await Promise.allSettled([...chains.values()]);
}
