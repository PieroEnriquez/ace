import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineError } from '../src/errors.js';
import { ContentRepo } from '../src/content/git.js';
import { DraftStore } from '../src/content/draft.js';
import { Overlay } from '../src/content/overlay.js';
import { generatedRoot } from '../src/content/paths.js';

const AUTHOR = { name: 'Alice', email: 'alice@example.test' };
const ALICE = 'user:alice';

let dir: string;
let repo: ContentRepo;
let drafts: DraftStore;
let overlay: Overlay;

async function commit(files: Record<string, string | null>, message = 'edit'): Promise<string> {
  const { sha } = await repo.commit({
    files: new Map(Object.entries(files)),
    message,
    author: AUTHOR,
    expectedParent: await repo.headSha(),
  });
  return sha;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ace-draft-'));
  repo = await ContentRepo.open(dir);
  drafts = new DraftStore(dir);
  overlay = new Overlay(dir, repo, drafts);
  await commit(
    {
      'qa/WORKSPACE.md': '---\nname: qa\n---\n',
      'qa/guide.md': 'one\ntwo\nthree\n',
    },
    'seed',
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('DraftStore (SPEC §4)', () => {
  it('a drafted edit wins over HEAD in overlay reads', async () => {
    await drafts.write(ALICE, 'qa/guide.md', 'edited\n', repo);
    expect(await overlay.read(ALICE, 'qa/guide.md')).toBe('edited\n');
    // Shared content is untouched.
    expect(await repo.readAt(await repo.headSha(), 'qa/guide.md')).toBe('one\ntwo\nthree\n');
    // Other principals still see the shared version.
    expect(await overlay.read('user:bob', 'qa/guide.md')).toBe('one\ntwo\nthree\n');
  });

  it('writing HEAD-identical bytes clears a pending entry (phantom drop)', async () => {
    await drafts.write(ALICE, 'qa/guide.md', 'edited\n', repo);
    expect((await drafts.load(ALICE)).has('qa/guide.md')).toBe(true);
    await drafts.write(ALICE, 'qa/guide.md', 'one\ntwo\nthree\n', repo);
    expect((await drafts.load(ALICE)).has('qa/guide.md')).toBe(false);
  });

  it('a tombstone hides the shared file; deleting a never-shared file leaves nothing', async () => {
    await drafts.delete(ALICE, 'qa/guide.md', repo);
    expect(await overlay.read(ALICE, 'qa/guide.md')).toBeNull();
    expect(await overlay.list(ALICE)).not.toContain('qa/guide.md');
    // Never shared, never drafted: no entry either.
    await drafts.write(ALICE, 'qa/new.md', 'draft only\n', repo);
    await drafts.delete(ALICE, 'qa/new.md', repo);
    expect((await drafts.load(ALICE)).has('qa/new.md')).toBe(false);
    expect(await overlay.read(ALICE, 'qa/new.md')).toBeNull();
  });

  it('refuses to draft under extracted/', async () => {
    let err: unknown;
    try {
      await drafts.write(ALICE, 'qa/extracted/reports/t1.md', 'x\n', repo);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe('generated_path');
    expect((err as EngineError).hint.length).toBeGreaterThan(0);
    expect((await drafts.load(ALICE)).size).toBe(0);
  });

  it('reconcile after an unrelated concurrent commit keeps the edit clean and advances baseSha', async () => {
    await drafts.write(ALICE, 'qa/guide.md', 'ONE\ntwo\nthree\n', repo);
    const oldEntry = (await drafts.load(ALICE)).get('qa/guide.md');
    const newHead = await commit({ 'qa/guide.md': 'one\ntwo\nTHREE\n' }, 'someone else');

    await drafts.reconcile(ALICE, repo);
    const entry = (await drafts.load(ALICE)).get('qa/guide.md');
    expect(entry).toBeDefined();
    expect(entry!.baseSha).toBe(newHead);
    expect(entry!.baseSha).not.toBe(oldEntry!.baseSha);
    expect(entry!.conflicted).toBeUndefined();
    // Both sides' edits survive the merge.
    expect(entry!.content).toBe('ONE\ntwo\nTHREE\n');
    expect(await overlay.read(ALICE, 'qa/guide.md')).toBe('ONE\ntwo\nTHREE\n');
  });

  it('reconcile after a conflicting commit marks conflicted and never touches shared content', async () => {
    await drafts.write(ALICE, 'qa/guide.md', 'mine\ntwo\nthree\n', repo);
    const newHead = await commit({ 'qa/guide.md': 'theirs\ntwo\nthree\n' }, 'racing edit');

    await drafts.reconcile(ALICE, repo);
    const entry = (await drafts.load(ALICE)).get('qa/guide.md');
    expect(entry!.conflicted).toBe(true);
    expect(entry!.baseSha).toBe(newHead);
    expect(entry!.content).toContain('<<<<<<<');
    expect(entry!.content).toContain('mine');
    expect(entry!.content).toContain('theirs');
    // Shared content is exactly what the racing commit left.
    expect(await repo.headSha()).toBe(newHead);
    expect(await repo.readAt(newHead, 'qa/guide.md')).toBe('theirs\ntwo\nthree\n');
  });

  it('reconcile phantom-drops an edit HEAD caught up to, and re-bases tombstones', async () => {
    await drafts.write(ALICE, 'qa/guide.md', 'same\n', repo);
    await drafts.delete(ALICE, 'qa/WORKSPACE.md', repo);
    const newHead = await commit({ 'qa/guide.md': 'same\n' }, 'shared side caught up');

    await drafts.reconcile(ALICE, repo);
    const map = await drafts.load(ALICE);
    expect(map.has('qa/guide.md')).toBe(false);
    const tomb = map.get('qa/WORKSPACE.md');
    expect(tomb).toEqual({ content: null, baseSha: newHead });
  });

  it('a draft survives a new DraftStore instance (restart)', async () => {
    await drafts.write(ALICE, 'qa/guide.md', 'persisted\n', repo);
    await drafts.delete(ALICE, 'qa/WORKSPACE.md', repo);

    const reborn = new DraftStore(dir);
    const map = await reborn.load(ALICE);
    expect(map.get('qa/guide.md')!.content).toBe('persisted\n');
    expect(map.get('qa/WORKSPACE.md')!.content).toBeNull();
    const overlay2 = new Overlay(dir, repo, reborn);
    expect(await overlay2.read(ALICE, 'qa/guide.md')).toBe('persisted\n');
  });

  it('discard drops exactly the listed rels', async () => {
    await drafts.write(ALICE, 'qa/a.md', 'a\n', repo);
    await drafts.write(ALICE, 'qa/b.md', 'b\n', repo);
    await drafts.discard(ALICE, ['qa/a.md']);
    const map = await drafts.load(ALICE);
    expect(map.has('qa/a.md')).toBe(false);
    expect(map.has('qa/b.md')).toBe(true);
  });
});

describe('Overlay (SPEC §4, §13)', () => {
  it('reads and lists the generated mirror, and drafts layer over everything', async () => {
    const gen = join(generatedRoot(dir), 'qa/extracted/reports');
    await mkdir(gen, { recursive: true });
    await writeFile(join(gen, 't1.md'), 'ticket one\n', 'utf8');

    expect(await overlay.read(ALICE, 'qa/extracted/reports/t1.md')).toBe('ticket one\n');
    expect(await overlay.read(ALICE, 'qa/extracted/reports/missing.md')).toBeNull();
    // A non-generated rel absent from HEAD never falls through to disk.
    await writeFile(join(dir, 'qa', 'untracked.md'), 'noise\n', 'utf8');
    expect(await overlay.read(ALICE, 'qa/untracked.md')).toBeNull();

    await drafts.write(ALICE, 'qa/new.md', 'addition\n', repo);
    await drafts.delete(ALICE, 'qa/guide.md', repo);
    expect(await overlay.list(ALICE)).toEqual([
      'qa/WORKSPACE.md',
      'qa/extracted/reports/t1.md',
      'qa/new.md',
    ]);
  });
});
