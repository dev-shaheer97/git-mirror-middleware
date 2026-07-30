import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'gmm_' });

export const syncTotal = new client.Counter({
  name: 'gmm_sync_total',
  help: 'Sync attempts by outcome',
  labelNames: ['repo', 'branch', 'reason', 'result'], // result: synced|up_to_date|failed
  registers: [registry],
});

export const syncDuration = new client.Histogram({
  name: 'gmm_sync_duration_seconds',
  help: 'End to end sync duration',
  labelNames: ['repo', 'branch'],
  buckets: [0.5, 1, 2, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

export const artifactBytes = new client.Gauge({
  name: 'gmm_artifact_bytes',
  help: 'Size of the last uploaded artifact',
  labelNames: ['repo', 'branch', 'kind'], // kind: tar|bundle
  registers: [registry],
});

export const lastSyncTimestamp = new client.Gauge({
  name: 'gmm_last_successful_sync_timestamp_seconds',
  help: 'Unix time of the last successful sync',
  labelNames: ['repo', 'branch'],
  registers: [registry],
});

// The metric that actually matters: is the slave behind the master right now.
export const drift = new client.Gauge({
  name: 'gmm_drift',
  help: '1 when the mirrored commit differs from upstream HEAD, 0 when in sync',
  labelNames: ['repo', 'branch'],
  registers: [registry],
});

export const queueDepth = new client.Gauge({
  name: 'gmm_queue_depth',
  help: 'Jobs waiting in the per-repo serial queue',
  labelNames: ['repo'],
  registers: [registry],
});

export const webhookTotal = new client.Counter({
  name: 'gmm_webhook_total',
  help: 'Webhook deliveries by outcome',
  labelNames: ['event', 'result'], // result: accepted|ignored|rejected
  registers: [registry],
});
