import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, tokenFor } from '../config.js';
import { logger } from '../logger.js';

const exec = promisify(execFile);

export function mirrorPath(repo) {
  return path.join(config.workDir, `${repo.name}.git`);
}

/**
 * Auth is injected per-invocation as an http.extraheader rather than baked into
 * the remote URL. Keeps the token out of .git/config, out of the reflog, and
 * out of any `git remote -v` someone runs on the box.
 */
function authArgs(repo) {
  const token = tokenFor(repo);
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.extraheader=AUTHORIZATION: basic ${basic}`];
}

async function git(repo, args, { cwd } = {}) {
  try {
    const { stdout } = await exec('git', [...authArgs(repo), ...args], {
      cwd,
      timeout: config.sync.gitTimeoutMs,
      maxBuffer: 128 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',   // never hang waiting on a credential prompt
        GIT_CONFIG_NOSYSTEM: '1',
        LC_ALL: 'C',
      },
    });
    return stdout.trim();
  } catch (err) {
    // Scrub the header in case git echoes the argv back in an error string.
    const msg = String(err.stderr || err.message).replace(/basic\s+[A-Za-z0-9+/=]+/gi, 'basic [redacted]');
    throw new Error(`git ${args[0]} failed: ${msg}`);
  }
}

export async function ensureMirror(repo) {
  const dir = mirrorPath(repo);
  const exists = await fs
    .access(path.join(dir, 'HEAD'))
    .then(() => true)
    .catch(() => false);

  if (!exists) {
    await fs.mkdir(config.workDir, { recursive: true });
    await fs.rm(dir, { recursive: true, force: true });
    logger.info({ repo: repo.name, dir }, 'creating bare mirror');
    await git(repo, ['clone', '--mirror', '--quiet', repo.url, dir]);
  }
  return dir;
}

export async function fetch(repo) {
  const dir = mirrorPath(repo);
  // --prune keeps deleted upstream refs from lingering in the mirror forever.
  await git(repo, ['fetch', '--prune', '--tags', '--quiet', 'origin'], { cwd: dir });
}

/** Upstream truth, without touching the local mirror. Used by the poller. */
export async function resolveRemoteSha(repo) {
  const out = await git(repo, ['ls-remote', '--heads', repo.url, repo.branch]);
  if (!out) throw new Error(`branch ${repo.branch} not found on ${repo.url}`);
  return out.split(/\s+/)[0];
}

export async function resolveLocalSha(repo) {
  return git(repo, ['rev-parse', `refs/heads/${repo.branch}`], { cwd: mirrorPath(repo) });
}

export async function commitMeta(repo, sha) {
  const fmt = ['%H', '%an', '%ae', '%aI', '%cI', '%s'].join('%x1f');
  const out = await git(repo, ['show', '-s', `--format=${fmt}`, sha], { cwd: mirrorPath(repo) });
  const [commit, authorName, authorEmail, authoredAt, committedAt, subject] = out.split('\x1f');
  return { commit, authorName, authorEmail, authoredAt, committedAt, subject };
}

/** Working-tree snapshot at a commit. Cheap, but history-free. */
export async function createTarball(repo, sha, outFile) {
  await git(repo, ['archive', '--format=tar.gz', `--prefix=${repo.name}/`, '-o', outFile, sha], {
    cwd: mirrorPath(repo),
  });
  return outFile;
}

/**
 * Full history for the branch. This is the artifact that makes the middleware a
 * real second source of truth — `git clone <file>.bundle` reconstructs the repo.
 */
export async function createBundle(repo, outFile) {
  await git(repo, ['bundle', 'create', outFile, '--quiet', `refs/heads/${repo.branch}`], {
    cwd: mirrorPath(repo),
  });
  return outFile;
}

export async function verifyBundle(repo, file) {
  await git(repo, ['bundle', 'verify', file], { cwd: mirrorPath(repo) });
}
