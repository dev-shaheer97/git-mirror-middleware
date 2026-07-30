# git-mirror-middleware

A Node.js service that keeps a **read-only replica of a GitHub branch** in S3 (or any object/file store). GitHub stays master. This is the slave: it never writes upstream, only observes and copies.

```
                 push
   developer ──────────► GitHub (MASTER)
                            │
              webhook ──────┤────── ls-remote poll (every 60s)
                            ▼
                  ┌─────────────────────┐
                  │  middleware (SLAVE) │  bare mirror + serial queue
                  └──────────┬──────────┘
                             ▼
                   S3 / NFS / MinIO
                   ├── commits/<sha>.bundle        full history
                   ├── commits/<sha>.tar.gz        working tree
                   ├── commits/<sha>.manifest.json
                   └── latest.json                 pointer, written last
```

## Why two triggers

The webhook gives you sub-second replication. The poller is what makes it *correct*. It covers dropped deliveries, pushes made while the service was restarting, force-pushes that rewrote a commit already mirrored, and networks where GitHub cannot reach your ingress at all. Set `POLL_ENABLED=false` only if you're comfortable with webhook delivery as a single point of failure.

## Consistency guarantees

- **Serial per repo.** Two syncs of the same repo never interleave — they share a mirror directory and a pointer.
- **Coalescing.** Ten pushes in ten seconds produce one extra fetch, not ten.
- **Pointer last.** Payloads upload, then the manifest, then `latest.json`. A crash mid-sync leaves orphaned objects that pruning reclaims. It can never leave the pointer aimed at a half-written artifact.
- **Idempotent.** If the pointer already names the upstream SHA, the sync is a no-op unless `force: true`.
- **Webhook SHA assertion.** If GitHub announces commit X and the fetch doesn't produce X, the sync aborts rather than publishing a pointer it knows is stale.
- **Integrity.** SHA-256 recorded per artifact at write time, verified at restore time. Bundles are `git bundle verify`'d before upload.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/webhook` | HMAC `x-hub-signature-256` | GitHub push events |
| GET | `/admin/status` | `x-admin-token` | What's currently mirrored |
| GET | `/admin/verify` | `x-admin-token` | Live upstream-vs-mirror comparison |
| GET | `/admin/history/:repo` | `x-admin-token` | Every retained commit |
| POST | `/admin/sync/:repo` | `x-admin-token` | Force a sync (`{"force":true}`) |
| GET | `/healthz` `/readyz` `/metrics` | none | Liveness, readiness, Prometheus |

## Setup

```bash
npm install
cp .env.example .env          # fill in token, secret, bucket
$EDITOR repos.json            # your repos and branches
npm start
```

GitHub → repo Settings → Webhooks → payload URL `https://<host>/webhook`, content type `application/json`, secret = `GITHUB_WEBHOOK_SECRET`, event: **Just the push event**.

Minimum IAM for the task/instance role:

```json
{
  "Effect": "Allow",
  "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:ListBucket"],
  "Resource": ["arn:aws:s3:::BUCKET", "arn:aws:s3:::BUCKET/git-mirror/*"]
}
```

Turn on bucket versioning and Object Lock if this is a real DR control — otherwise a compromised middleware credential can delete the backup it exists to protect.

## Restore

```bash
node bin/restore.js --repo image-automation-lsi --out ./restored
node bin/restore.js --repo image-automation-lsi --commit <sha> --mode tar
```

Bundle mode reconstructs full history and asserts `HEAD == manifest.commit`. Put this in a weekly pipeline against a throwaway directory — an untested restore isn't a backup.

## Alerting

The metric that matters is `gmm_drift`. Everything else is diagnostics.

```yaml
- alert: GitMirrorDrifted
  expr: gmm_drift == 1
  for: 10m
  annotations:
    summary: "{{ $labels.repo }}@{{ $labels.branch }} has been behind upstream for 10m"

- alert: GitMirrorStale
  expr: time() - gmm_last_successful_sync_timestamp_seconds > 86400
  annotations:
    summary: "{{ $labels.repo }} has not synced successfully in 24h"
```

## Notes

- Tokens are injected per git invocation as an `http.extraheader`, never written into `.git/config` or the remote URL — they stay out of the reflog and out of `git remote -v`.
- Deleted upstream branches are **not** propagated. The last known good snapshot is retained; that's precisely the moment a backup earns its keep.
- Pruning keeps the newest `RETENTION_COUNT` commits and always spares whatever `latest.json` points at.
- Not yet run against a live repo — dependencies weren't installable in the environment I wrote this in. Syntax is verified; expect to shake out one or two things on first `npm start`.
