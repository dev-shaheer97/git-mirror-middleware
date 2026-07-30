import crypto from 'node:crypto';
import express from 'express';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { requestSync } from '../sync.js';
import { webhookTotal } from '../metrics.js';

export const webhookRouter = express.Router();

// Raw body is mandatory — the HMAC is computed over the exact bytes GitHub sent.
// Any JSON reserialization breaks the signature.
webhookRouter.use(express.raw({ type: '*/*', limit: '25mb' }));

function verify(req) {
  if (!config.webhookSecret) return false;
  const header = req.get('x-hub-signature-256');
  if (!header) return false;

  const expected = `sha256=${crypto
    .createHmac('sha256', config.webhookSecret)
    .update(req.body)
    .digest('hex')}`;

  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

webhookRouter.post('/', (req, res) => {
  const event = req.get('x-github-event') || 'unknown';
  const delivery = req.get('x-github-delivery');

  if (!verify(req)) {
    webhookTotal.inc({ event, result: 'rejected' });
    logger.warn({ event, delivery, ip: req.ip }, 'webhook signature rejected');
    return res.status(401).json({ error: 'invalid signature' });
  }

  if (event === 'ping') {
    webhookTotal.inc({ event, result: 'accepted' });
    return res.json({ pong: true });
  }
  if (event !== 'push') {
    webhookTotal.inc({ event, result: 'ignored' });
    return res.status(202).json({ ignored: event });
  }

  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    webhookTotal.inc({ event, result: 'rejected' });
    return res.status(400).json({ error: 'malformed payload' });
  }

  const ref = payload.ref || '';
  const branch = ref.replace(/^refs\/heads\//, '');
  const fullName = payload.repository?.full_name;

  const matches = config.repos.filter(
    (r) => r.branch === branch && (r.url.includes(`${fullName}.git`) || r.url.includes(fullName)),
  );

  if (matches.length === 0) {
    webhookTotal.inc({ event, result: 'ignored' });
    logger.debug({ fullName, branch, delivery }, 'push does not match any configured repo/branch');
    return res.status(202).json({ ignored: `${fullName}@${branch}` });
  }

  // Branch deletion: leave the last known good snapshot in place. Someone
  // force-deleting a branch upstream is exactly when the backup earns its keep.
  if (payload.deleted) {
    webhookTotal.inc({ event, result: 'ignored' });
    logger.warn({ fullName, branch, delivery }, 'branch deleted upstream — retaining last mirrored state');
    return res.status(202).json({ retained: true });
  }

  // Respond before the work starts. GitHub times out at 10s and a large fetch
  // will blow past that; the queue owns the job from here.
  webhookTotal.inc({ event, result: 'accepted' });
  res.status(202).json({ accepted: matches.map((r) => r.name), commit: payload.after });

  for (const repo of matches) {
    requestSync(repo, {
      reason: 'webhook',
      expectedSha: payload.after && !/^0+$/.test(payload.after) ? payload.after : undefined,
    }).catch((err) => logger.error({ repo: repo.name, delivery, err: err.message }, 'webhook sync failed'));
  }
});
