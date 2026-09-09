import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineError } from '../src/errors.js';
import { ContentRepo } from '../src/content/git.js';
import { draftsDir, generatedRoot, isGeneratedPath, stateRoot } from '../src/content/paths.js';

const AUTHOR = { name: 'Alice', email: 'alice@example.test' };

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ace-git-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('paths (SPEC §2)', () => {
  it('derives the engine-state locations from the repo path', () => {
    expect(stateRoot('/r')).toBe('/r/.state');
    expect(generatedRoot('/r')).toBe('/r/.generated');
    expect(draftsDir('/r')).toBe('/r/.state/drafts');
  });

  it('flags a path as generated iff a whole segment equals "extracted"', () => {
    expect(isGeneratedPath('qa/extracted/reports/t1.md')).toBe(true);
    expect(isGeneratedPath('extracted/x.md')).toBe(true);
    expect(isGeneratedPath('qa/extracted')).toBe(true);
    expect(isGeneratedPath('qa/extracted-notes/x.md')).toBe(false);
    expect(isGeneratedPath('qa/myextracted/x.md')).toBe(false);
    expect(isGeneratedPath('qa/guide.md')).toBe(false);
  });
});

describe('ContentRepo.open (SPEC §2, D8)', () => {
  it('initializes main with one empty root commit', async () => {
    const repo = await ContentRepo.open(dir);
    const head = await repo.headSha();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo.listFiles(head)).toEqual([]);
  });

  it('is idempotent: reopening keeps the same head', async () => {
    const first = await ContentRepo.open(dir);
    const head = await first.headSha();
    const second = await ContentRepo.open(dir);
    expect(await second.headSha()).toBe(head);
  });
});

describe('ContentRepo.commit (SPEC §5, D8)', () => {
  it('lands a commit that readAt/listFiles see, and mirrors it to the working tree', async () => {
    const repo = await ContentRepo.open(dir);
    const parent = await repo.headSha();
    const { sha } = await repo.commit({
      files: new Map([
        ['qa/WORKSPACE.md', '---\nname: qa\n---\n'],
        ['qa/guide.md', 'be kind\n'],
      ]),
      message: 'seed qa',
      author: AUTHOR,
      expectedParent: parent,
    });
    expect(sha).not.toBe(parent);
    expect(await repo.headSha()).toBe(sha);
    expect((await repo.listFiles(sha)).sort()).toEqual([
      'qa/WORKSPACE.md',
      'qa/guide.md',
    ]);
    expect(await repo.readAt(sha, 'qa/guide.md')).toBe('be kind\n');
    expect(await repo.readAt(sha, 'qa/missing.md')).toBeNull();
    // Write-through: native reads see HEAD.
    expect(await readFile(join(dir, 'qa/guide.md'), 'utf8')).toBe('be kind\n');
  });

  it('is built from a temp index: untracked working-tree noise never leaks in', async () => {
    const repo = await ContentRepo.open(dir);
    await writeFile(join(dir, 'noise.md'), 'not staged, not asked for\n');
    const parent = await repo.headSha();
    const { sha } = await repo.commit({
      files: new Map([['a.md', 'a\n']]),
      message: 'just a',
      author: AUTHOR,
      expectedParent: parent,
    });
    expect(await repo.listFiles(sha)).toEqual(['a.md']);
  });

  it('refuses a stale expectedParent without moving the ref', async () => {
    const repo = await ContentRepo.open(dir);
    const root = await repo.headSha();
    await repo.commit({
      files: new Map([['a.md', 'v1\n']]),
      message: 'first',
      author: AUTHOR,
      expectedParent: root,
    });
    const winner = await repo.headSha();

    let err: unknown;
    try {
      await repo.commit({
        files: new Map([['a.md', 'racing edit\n']]),
        message: 'stale',
        author: AUTHOR,
        expectedParent: root, // main has moved on
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe('fast_forward_required');
    expect((err as EngineError).hint.length).toBeGreaterThan(0);
    // The losing commit changed nothing shared.
    expect(await repo.headSha()).toBe(winner);
    expect(await repo.readAt(winner, 'a.md')).toBe('v1\n');
  });

  it('deletes via null: gone from HEAD and from the working tree', async () => {
    const repo = await ContentRepo.open(dir);
    await repo.commit({
      files: new Map([
        ['keep.md', 'keep\n'],
        ['drop.md', 'drop\n'],
      ]),
      message: 'two files',
      author: AUTHOR,
      expectedParent: await repo.headSha(),
    });
    expect(existsSync(join(dir, 'drop.md'))).toBe(true);

    const { sha } = await repo.commit({
      files: new Map([['drop.md', null]]),
      message: 'drop one',
      author: AUTHOR,
      expectedParent: await repo.headSha(),
    });
    expect(await repo.listFiles(sha)).toEqual(['keep.md']);
    expect(await repo.readAt(sha, 'drop.md')).toBeNull();
    await expect(stat(join(dir, 'drop.md'))).rejects.toThrow();
  });

  it('records the given author on the commit', async () => {
    const repo = await ContentRepo.open(dir);
    const { sha } = await repo.commit({
      files: new Map([['a.md', 'a\n']]),
      message: 'authored',
      author: { name: 'user:alice via system:engine', email: 'alice@example.test' },
      expectedParent: await repo.headSha(),
    });
    // readAt on the commit object itself is out of scope; inspect via listFiles-adjacent plumbing:
    const { execFileSync } = await import('node:child_process');
    const raw = execFileSync('git', ['cat-file', '-p', sha], { cwd: dir, encoding: 'utf8' });
    expect(raw).toContain('author user:alice via system:engine <alice@example.test>');
    expect(raw).toContain('committer user:alice via system:engine <alice@example.test>');
  });

  it('rejects an empty message', async () => {
    const repo = await ContentRepo.open(dir);
    await expect(
      repo.commit({
        files: new Map([['a.md', 'a\n']]),
        message: '   ',
        author: AUTHOR,
        expectedParent: await repo.headSha(),
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('ContentRepo.mergeFile (SPEC §4)', () => {
  it('merges non-overlapping edits cleanly', async () => {
    const repo = await ContentRepo.open(dir);
    const base = 'one\ntwo\nthree\n';
    const ours = 'ONE\ntwo\nthree\n';
    const theirs = 'one\ntwo\nTHREE\n';
    const res = await repo.mergeFile(base, ours, theirs);
    expect(res.conflict).toBe(false);
    expect(res.merged).toBe('ONE\ntwo\nTHREE\n');
  });

  it('reports overlapping edits as a conflict with 7-char markers', async () => {
    const repo = await ContentRepo.open(dir);
    const res = await repo.mergeFile('line\n', 'ours\n', 'theirs\n');
    expect(res.conflict).toBe(true);
    expect(res.merged).toContain('<<<<<<<');
    expect(res.merged).toContain('=======');
    expect(res.merged).toContain('>>>>>>>');
    expect(res.merged).toContain('ours');
    expect(res.merged).toContain('theirs');
  });
});
