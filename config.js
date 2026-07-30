import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const bool = (v, d = false) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

function loadRepos() {
  const file = process.env.REPOS_FILE || path.resolve('repos.json');
  if (!fs.existsSync(file)) {
    throw new Error(`repos manifest not found at ${file} (set REPOS_FILE)`);
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('repos manifest must be a non-empty array');
  }

  return raw.map((r) => {
    for (const k of ['name', 'url', 'branch']) {
      if (!r[k]) throw new Error(`repo entry missing "${k}": ${JSON.stringify(r)}`);
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(r.name)) {
      throw new Error(`repo name "${r.name}" must be filesystem/key safe`);
    }
    return {
      name: r.name,
      url: r.url,
      branch: r.branch,
      // tar   -> working tree snapshot only
      // bundle-> full history, restorable with `git clone`
      // both  -> recommended for a real second source of truth
      archiveMode: r.archiveMode || 'both',
      // per-repo token overrides the global one (different orgs / different PATs)
      tokenEnv: r.tokenEnv || 'GITHUB_TOKEN',
      retention: int(r.retention, undefined),
    };
  });
}

const repos = loadRepos();

export const config = {
  port: int(process.env.PORT, 8080),
  workDir: process.env.WORK_DIR || '/var/lib/git-mirror',
  logLevel: process.env.LOG_LEVEL || 'info',

  webhookSecret: process.env.GITHUB_WEBHOOK_SECRET || '',
  adminToken: process.env.ADMIN_TOKEN || '',

  poll: {
    enabled: bool(process.env.POLL_ENABLED, true),
    intervalMs: int(process.env.POLL_INTERVAL_MS, 60_000),
    // stagger repo checks so a 50-repo fleet doesn't stampede on the same tick
    jitterMs: int(process.env.POLL_JITTER_MS, 5_000),
  },

  sync: {
    retries: int(process.env.SYNC_RETRIES, 3),
    backoffMs: int(process.env.SYNC_BACKOFF_MS, 2_000),
    retention: int(process.env.RETENTION_COUNT, 20),
    gitTimeoutMs: int(process.env.GIT_TIMEOUT_MS, 10 * 60_000),
  },

  storage: {
    driver: process.env.STORAGE_DRIVER || 's3',
    prefix: (process.env.STORAGE_PREFIX || 'git-mirror').replace(/^\/+|\/+$/g, ''),
    s3: {
      bucket: process.env.S3_BUCKET,
      region: process.env.AWS_REGION || 'us-east-1',
      endpoint: process.env.S3_ENDPOINT || undefined, // MinIO / on-prem object store
      forcePathStyle: bool(process.env.S3_FORCE_PATH_STYLE, false),
      sse: process.env.S3_SSE || undefined,           // e.g. aws:kms
      kmsKeyId: process.env.S3_KMS_KEY_ID || undefined,
    },
    local: {
      root: process.env.LOCAL_STORAGE_ROOT || '/var/lib/git-mirror-store',
    },
  },

  repos,
};

export function getRepo(name) {
  return config.repos.find((r) => r.name === name);
}

export function tokenFor(repo) {
  return process.env[repo.tokenEnv] || process.env.GITHUB_TOKEN || '';
}

if (config.storage.driver === 's3' && !config.storage.s3.bucket) {
  throw new Error('S3_BUCKET is required when STORAGE_DRIVER=s3');
}
if (!config.webhookSecret) {
  // Not fatal — you may run poll-only in a network where GitHub cannot reach you.
  console.warn('[config] GITHUB_WEBHOOK_SECRET unset: webhook endpoint will reject all deliveries');
}
