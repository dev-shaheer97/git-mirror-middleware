import { config } from './config.js';
import { logger } from './logger.js';
import { requestSync, checkDrift } from './sync.js';

const timers = [];

/**
 * The webhook is the fast path; this is the correct path. It catches dropped
 * deliveries, pushes made while the service was down, network paths where
 * GitHub simply cannot reach you, and force-pushes that rewrote a commit we
 * already mirrored.
 */
export function startPoller() {
  if (!config.poll.enabled) {
    logger.warn('poller disabled — webhook delivery is now a single point of failure');
    return;
  }

  for (const repo of config.repos) {
    const tick = async () => {
      try {
        const state = await checkDrift(repo);
        if (!state.inSync) {
          logger.info(
            { repo: repo.name, upstream: state.upstream?.slice(0, 8), mirrored: state.mirrored?.slice(0, 8) },
            'drift detected by poller',
          );
          await requestSync(repo, { reason: 'poll' });
        }
      } catch (err) {
        logger.error({ repo: repo.name, err: err.message }, 'poll failed');
      }
    };

    // Spread the fleet across the interval instead of hammering GitHub on one tick.
    const offset = Math.floor(Math.random() * config.poll.jitterMs);
    const timer = setTimeout(() => {
      tick();
      const interval = setInterval(tick, config.poll.intervalMs);
      interval.unref?.();
      timers.push(interval);
    }, offset);
    timers.push(timer);
  }

  logger.info(
    { repos: config.repos.length, intervalMs: config.poll.intervalMs },
    'poller started',
  );
}

export function stopPoller() {
  for (const t of timers) clearInterval(t);
  timers.length = 0;
}
