/**
 * The git plane (SPEC §2, §5, D8). One content repo, one branch (`main`),
 * fast-forward only. Commits are built with a TEMPORARY index so concurrent
 * working-tree noise can never leak into a commit, and the ref moves through
 * a compare-and-swap (`update-ref <new> <expected>`) so a settle race loses
 * loudly (`fast_forward_required`) instead of silently dropping a write.
 *
 * Shells out to the system `git` binary via execFile — argument vectors,
 * never an interpolated shell string.
 */

import { execFile } from 'node:child_process';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { EngineError } from '../errors.js';
import { stateRoot } from './paths.js';

/** Fixed identity for the root commit the SDK itself creates. */
const SDK_AUTHOR = { name: 'ace', email: 'sdk@localhost' };

const MAX_BUFFER = 64 * 1024 * 1024;

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs git, resolving on ANY exit code (callers decide what nonzero means);
 *  rejects only when git cannot be spawned at all. */
function runGit(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string } = {},
): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd, maxBuffer: MAX_BUFFER, env: { ...process.env, ...opts.env } },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(
            new EngineError(
              'host_missing',
              `could not run git: ${error.message}`,
              'Install git and make sure it is on PATH; the content repo is plain git.',
            ),
          );
          return;
        }
        resolvePromise({ code: error ? (error.code as number) : 0, stdout, stderr });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
  });
}

/** Runs git and turns any nonzero exit into an EngineError. */
async function git(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string } = {},
): Promise<string> {
  const res = await runGit(cwd, args, opts);
  if (res.code !== 0) {
    throw new EngineError(
      'invalid_input',
      `git ${args[0] ?? ''} failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
      'This is a git-plane failure; check the ref/path you passed and that the repo is intact.',
    );
  }
  return res.stdout;
}

function authorEnv(author: { name: string; email: string }): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
}

export interface CommitInput {
  /** rel path -> full content; null = delete. */
  files: Map<string, string | null>;
  message: string;
  author: { name: string; email: string };
  /** Compare-and-swap: the commit lands only if main still points here. */
  expectedParent: string;
}

export class ContentRepo {
  readonly path: string;

  private constructor(path: string) {
    this.path = path;
  }

  /** git init + one empty root commit on `main` if the repo is absent;
   *  a second open of the same path is a no-op. */
  static async open(repoPath: string): Promise<ContentRepo> {
    const abs = resolve(repoPath);
    if (!existsSync(join(abs, '.git'))) {
      await mkdir(abs, { recursive: true });
      await git(abs, ['init', '-b', 'main']);
      // Plumbing, not `git commit`: an empty temp index yields the empty
      // tree no matter what the working directory already contains.
      const tmpIndex = await tempIndexPath(abs);
      try {
        const tree = (await git(abs, ['write-tree'], { env: { GIT_INDEX_FILE: tmpIndex } })).trim();
        const sha = (
          await git(abs, ['commit-tree', tree, '-m', 'root'], { env: authorEnv(SDK_AUTHOR) })
        ).trim();
        await git(abs, ['update-ref', 'refs/heads/main', sha]);
      } finally {
        await rm(tmpIndex, { force: true });
      }
    }
    return new ContentRepo(abs);
  }

  async headSha(): Promise<string> {
    return (await git(this.path, ['rev-parse', 'refs/heads/main'])).trim();
  }

  /** File content at `ref:rel`, or null when the path does not exist there. */
  async readAt(ref: string, rel: string): Promise<string | null> {
    const res = await runGit(this.path, ['cat-file', '-p', `${ref}:${rel}`]);
    if (res.code === 0) return res.stdout;
    if (/does not exist in|exists on disk, but not in/.test(res.stderr)) return null;
    throw new EngineError(
      'invalid_input',
      `git cat-file failed for ${ref}:${rel}: ${res.stderr.trim()}`,
      'Pass a ref that exists in the content repo (e.g. the sha from headSha()).',
    );
  }

  async listFiles(ref: string): Promise<string[]> {
    const out = await git(this.path, ['ls-tree', '-r', '--name-only', '-z', ref]);
    return out.split('\0').filter((p) => p.length > 0);
  }

  /** One fast-forward commit on main. Builds the tree in a temporary index
   *  (concurrent working-tree noise cannot leak in), then CASes the ref;
   *  losing the race throws `fast_forward_required` and moves nothing. */
  async commit(input: CommitInput): Promise<{ sha: string }> {
    if (input.message.trim() === '') {
      throw new EngineError(
        'invalid_input',
        'commit message is empty',
        'Pass a non-empty message describing the settle.',
      );
    }
    const ffLost = () =>
      new EngineError(
        'fast_forward_required',
        `main is no longer at ${input.expectedParent}; the shared content moved`,
        'Reconcile your draft against the new head and retry the settle.',
      );

    if ((await this.headSha()) !== input.expectedParent) throw ffLost();

    const tmpIndex = await tempIndexPath(this.path);
    const env = { GIT_INDEX_FILE: tmpIndex };
    try {
      await git(this.path, ['read-tree', input.expectedParent], { env });
      for (const [rel, content] of input.files) {
        if (content === null) {
          await git(this.path, ['update-index', '--force-remove', '--', rel], { env });
        } else {
          const blob = (
            await git(this.path, ['hash-object', '-w', '--stdin'], { input: content })
          ).trim();
          await git(
            this.path,
            ['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`],
            { env },
          );
        }
      }
      const tree = (await git(this.path, ['write-tree'], { env })).trim();
      const sha = (
        await git(this.path, ['commit-tree', tree, '-p', input.expectedParent, '-m', input.message], {
          env: authorEnv(input.author),
        })
      ).trim();

      const cas = await runGit(this.path, [
        'update-ref',
        'refs/heads/main',
        sha,
        input.expectedParent,
      ]);
      if (cas.code !== 0) throw ffLost();

      // The ref moved; mirror the commit into the working tree so native
      // reads (editors, grep) see HEAD.
      for (const [rel, content] of input.files) {
        const abs = join(this.path, rel);
        if (content === null) {
          await unlink(abs).catch(() => undefined);
        } else {
          await mkdir(dirname(abs), { recursive: true });
          await writeFile(abs, content, 'utf8');
        }
      }
      return { sha };
    } finally {
      await rm(tmpIndex, { force: true });
    }
  }

  /** Three-way file merge via `git merge-file -p`. Exit 1..127 is git's
   *  conflict count → { conflict: true } with 7-char markers in `merged`;
   *  128+ or a spawn failure is a real error. */
  async mergeFile(
    base: string,
    ours: string,
    theirs: string,
  ): Promise<{ merged: string; conflict: boolean }> {
    const dir = join(stateRoot(this.path), 'tmp');
    await mkdir(dir, { recursive: true });
    const tag = randomBytes(8).toString('hex');
    const baseFile = join(dir, `merge-${tag}-base`);
    const oursFile = join(dir, `merge-${tag}-ours`);
    const theirsFile = join(dir, `merge-${tag}-theirs`);
    try {
      await writeFile(baseFile, base, 'utf8');
      await writeFile(oursFile, ours, 'utf8');
      await writeFile(theirsFile, theirs, 'utf8');
      const res = await runGit(this.path, [
        'merge-file',
        '-p',
        '--marker-size',
        '7',
        oursFile,
        baseFile,
        theirsFile,
      ]);
      if (res.code >= 128) {
        throw new EngineError(
          'invalid_input',
          `git merge-file failed (exit ${res.code}): ${res.stderr.trim()}`,
          'This is a git-plane failure, not a content conflict; check the repo is intact.',
        );
      }
      return { merged: res.stdout, conflict: res.code !== 0 };
    } finally {
      await rm(baseFile, { force: true });
      await rm(oursFile, { force: true });
      await rm(theirsFile, { force: true });
    }
  }
}

/** A unique index path under `.state/tmp`, created on demand. */
async function tempIndexPath(repoPath: string): Promise<string> {
  const dir = join(stateRoot(repoPath), 'tmp');
  await mkdir(dir, { recursive: true });
  return join(dir, `index-${randomBytes(8).toString('hex')}`);
}
