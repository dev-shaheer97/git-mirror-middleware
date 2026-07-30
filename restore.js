#!/usr/bin/env node
/**
 * Failover path. This is what makes the middleware a source of truth rather
 * than a pile of tarballs nobody has ever tried to open.
 *
 *   node bin/restore.js --repo image-automation-lsi --out ./restored
 *   node bin/restore.js --repo image-automation-lsi --commit <sha> --mode tar
 *
 * Run it on a schedule against a throwaway directory. An untested restore is
 * not a backup.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config, getRepo } from '../src/config.js';
import { storage } from '../src/storage/index.js';

const exec = promisify(execFile);

function args() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') ? true : argv[++i];
  }
  return out;
}

async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest('hex');
}

async function main() {
  const a = args();
  if (!a.repo) {
    console.error('usage: restore.js --repo <name> [--commit <sha>] [--mode bundle|tar] [--out <dir>]');
    process.exit(2);
  }

  const repo = getRepo(a.repo);
  if (!repo) {
    console.error(`unknown repo "${a.repo}". configured: ${config.repos.map((r) => r.name).join(', ')}`);
    process.exit(2);
  }

  const base = `${config.storage.prefix}/${repo.name}/${repo.branch}`;
  const manifestKey = a.commit ? `${base}/commits/${a.commit}.manifest.json` : `${base}/latest.json`;

  const manifest = await storage.getJson(manifestKey);
  if (!manifest) {
    console.error(`no manifest at ${manifestKey}`);
    process.exit(1);
  }

  const mode = a.mode || (manifest.artifacts.some((x) => x.kind === 'bundle') ? 'bundle' : 'tar');
  const artifact = manifest.artifacts.find((x) => x.kind === mode);
  if (!artifact) {
    console.error(`no "${mode}" artifact for commit ${manifest.commit}`);
    process.exit(1);
  }

  const out = path.resolve(a.out || `./restore-${repo.name}-${manifest.commit.slice(0, 8)}`);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gmm-restore-'));
  const local = path.join(tmp, path.basename(artifact.key));

  console.log(`commit   ${manifest.commit}`);
  console.log(`subject  ${manifest.subject}`);
  console.log(`mirrored ${manifest.mirroredAt}`);
  console.log(`pulling  ${artifact.key} (${(artifact.size / 1e6).toFixed(1)} MB)`);

  await storage.getFile(artifact.key, local);

  const digest = await sha256(local);
  if (digest !== artifact.sha256) {
    console.error(`INTEGRITY FAILURE: expected ${artifact.sha256}, got ${digest}`);
    process.exit(1);
  }
  console.log('sha256   verified');

  await fs.mkdir(out, { recursive: true });

  if (mode === 'bundle') {
    await exec('git', ['clone', '--branch', repo.branch, local, out]);
    const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: out });
    if (stdout.trim() !== manifest.commit) {
      console.error(`HEAD mismatch: ${stdout.trim()} != ${manifest.commit}`);
      process.exit(1);
    }
    console.log(`restored full history to ${out}`);
  } else {
    await exec('tar', ['-xzf', local, '-C', out, '--strip-components=1']);
    console.log(`restored working tree to ${out} (no history — tar snapshot)`);
  }

  await fs.rm(tmp, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
