import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LintError } from '../src/errors.js';
import { ContentRepo } from '../src/content/git.js';
import { DraftStore } from '../src/content/draft.js';
import { MAX_FILE_BYTES } from '../src/content/content-rules.js';
import { lintSettle, type LintCtx } from '../src/content/lint.js';
import { settle, type SettleDeps, type SettleResult } from '../src/content/settle.js';

const run = promisify(execFile);
const SEED_AUTHOR = { name: 'seed', email: 'seed@example.test' };
const ALICE = 'user:alice';
const BOB = 'user:bob';

let dir: string;
let repo: ContentRepo;
let drafts: DraftStore;

/** A valid WORKSPACE.md body; `extra` lands inside the frontmatter block. */
function ws(name: string, extra = ''): string {
  return `---\nname: ${name}\ndescription: The ${name} workspace.\nadmin: ${name}-admin\n${extra}---\nProse.\n`;
}

async function seed(files: Record<string, string | null>): Promise<string> {
  const { sha } = await repo.commit({
    files: new Map(Object.entries(files)),
    message: 'seed',
    author: SEED_AUTHOR,
    expectedParent: await repo.headSha(),
  });
  return sha;
}

function deps(scopes: Record<string, string[]>, extra: Partial<SettleDeps> = {}): SettleDeps {
  return {
    repo,
    drafts,
    resolveScopes: async (p) => new Set(scopes[p] ?? []),
    ...extra,
  };
}

function codes(result: SettleResult): string[] {
  if (result.ok || result.code !== 'lint_failed') {
    throw new Error(`expected lint_failed, got ${JSON.stringify(result)}`);
  }
  return result.errors.map((e) => e.code);
}

function lintErrors(result: SettleResult): LintError[] {
  if (result.ok || result.code !== 'lint_failed') {
    throw new Error(`expected lint_failed, got ${JSON.stringify(result)}`);
  }
  return result.errors;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ace-settle-'));
  repo = await ContentRepo.open(dir);
  drafts = new DraftStore(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('settle — the golden path (SPEC §5)', () => {
  it('genesis: creating a workspace plus a doc lands, records both names, empties the draft', async () => {
    await drafts.write(ALICE, 'qa/WORKSPACE.md', ws('qa'), repo);
    await drafts.write(ALICE, 'qa/doc.md', 'How to release.\n', repo);

    const result = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'genesis', askedBy: 'user:boss' },
      deps({ [ALICE]: ['qa-admin'] }),
    );

    expect(result).toMatchObject({
      ok: true,
      committed: ['qa/WORKSPACE.md', 'qa/doc.md'],
    });
    const sha = (result as { sha: string }).sha;
    expect(await repo.headSha()).toBe(sha);
    expect(await repo.readAt(sha, 'qa/doc.md')).toBe('How to release.\n');

    const { stdout: body } = await run('git', ['-C', dir, 'log', '-1', '--format=%B']);
    expect(body).toContain('genesis');
    expect(body).toContain('Asked-By: user:boss');
    expect(body).toContain('Acted-By: user:alice');
    const { stdout: author } = await run('git', ['-C', dir, 'log', '-1', '--format=%an <%ae>']);
    expect(author.trim()).toBe('user:alice <alice@ace.local>');

    expect((await drafts.load(ALICE)).size).toBe(0);
  });

  it('only entries in the declared workspaces (and files allowlist) commit; the rest stay drafted', async () => {
    await seed({ 'a/WORKSPACE.md': ws('a'), 'b/WORKSPACE.md': ws('b') });
    await drafts.write(ALICE, 'a/x.md', 'x\n', repo);
    await drafts.write(ALICE, 'a/z.md', 'z\n', repo);
    await drafts.write(ALICE, 'b/y.md', 'y\n', repo);

    const scopes = { [ALICE]: ['a-admin', 'b-admin'] };
    const first = await settle(
      { principal: ALICE, workspaces: ['a'], files: ['a/x.md'], message: 'just x' },
      deps(scopes),
    );
    expect(first).toMatchObject({ ok: true, committed: ['a/x.md'] });

    const remaining = await drafts.load(ALICE);
    expect([...remaining.keys()].sort()).toEqual(['a/z.md', 'b/y.md']);

    const second = await settle({ principal: ALICE, workspaces: ['a'], message: 'rest of a' }, deps(scopes));
    expect(second).toMatchObject({ ok: true, committed: ['a/z.md'] });
    expect([...(await drafts.load(ALICE)).keys()]).toEqual(['b/y.md']);
  });

  it('re-settling with nothing staged is ok: committed [], sha = head, no new commit', async () => {
    await drafts.write(ALICE, 'qa/WORKSPACE.md', ws('qa'), repo);
    const first = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'genesis' },
      deps({ [ALICE]: ['qa-admin'] }),
    );
    expect(first.ok).toBe(true);
    const head = await repo.headSha();

    const again = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'again' },
      deps({ [ALICE]: ['qa-admin'] }),
    );
    expect(again).toEqual({ ok: true, sha: head, committed: [] });
    expect(await repo.headSha()).toBe(head);
  });
});

describe('settle — denial codes (SPEC §6)', () => {
  it('read_denied: staging into a workspace whose read scope is not held', async () => {
    await seed({ 'locked/WORKSPACE.md': ws('locked', 'read: secret\nwrite: open\n') });
    await drafts.write(ALICE, 'locked/doc.md', 'peek\n', repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['locked'], message: 'try' },
      deps({ [ALICE]: ['open'] }),
    );
    expect(codes(result)).toEqual(['read_denied']);
  });

  it('write_denied: declared write scope not held, and unset write requiring admin', async () => {
    await seed({
      'wr/WORKSPACE.md': ws('wr', 'write: writers\n'),
      'closed/WORKSPACE.md': ws('closed'),
    });
    await drafts.write(ALICE, 'wr/doc.md', 'w\n', repo);
    await drafts.write(ALICE, 'closed/doc.md', 'c\n', repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['wr', 'closed'], message: 'try' },
      deps({ [ALICE]: [] }),
    );
    expect(codes(result).sort()).toEqual(['write_denied', 'write_denied']);
    expect(lintErrors(result).map((e) => e.path).sort()).toEqual(['closed/doc.md', 'wr/doc.md']);
  });

  it('admin_denied: editing a WORKSPACE.md without the admin scope currently in git', async () => {
    await seed({ 'gov/WORKSPACE.md': ws('gov') });
    await drafts.write(
      ALICE,
      'gov/WORKSPACE.md',
      '---\nname: gov\ndescription: Taken over.\nadmin: alice-owns-it\n---\n',
      repo,
    );
    // Holding the DECLARED admin never helps; the lock in git rules.
    const result = await settle(
      { principal: ALICE, workspaces: ['gov'], message: 'takeover' },
      deps({ [ALICE]: ['alice-owns-it'] }),
    );
    expect(codes(result)).toEqual(['admin_denied']);
  });

  it('admin_denied: deleting a WORKSPACE.md without the current admin scope', async () => {
    await seed({ 'gov/WORKSPACE.md': ws('gov') });
    await drafts.delete(ALICE, 'gov/WORKSPACE.md', repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['gov'], message: 'remove' },
      deps({ [ALICE]: [] }),
    );
    expect(codes(result)).toContain('admin_denied');
  });

  it('admin_not_held: genesis declaring an admin scope the settler lacks', async () => {
    await drafts.write(ALICE, 'new/WORKSPACE.md', ws('new'), repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['new'], message: 'mint' },
      deps({ [ALICE]: ['something-else'] }),
    );
    expect(codes(result)).toEqual(['admin_not_held']);
  });

  it('boundary_deleted: deletion without recreation blocks; a whole move passes', async () => {
    await seed({ 'gov/WORKSPACE.md': ws('gov') });
    const scopes = { [ALICE]: ['gov-admin'] };

    await drafts.delete(ALICE, 'gov/WORKSPACE.md', repo);
    const blocked = await settle({ principal: ALICE, workspaces: ['gov'], message: 'retire' }, deps(scopes));
    expect(codes(blocked)).toEqual(['boundary_deleted']);

    // The move: same leaf recreated elsewhere in the SAME settle.
    await drafts.write(ALICE, 'org/gov/WORKSPACE.md', ws('gov'), repo);
    const moved = await settle({ principal: ALICE, workspaces: ['gov'], message: 'move' }, deps(scopes));
    expect(moved).toMatchObject({
      ok: true,
      committed: ['gov/WORKSPACE.md', 'org/gov/WORKSPACE.md'],
    });
    const head = await repo.headSha();
    expect(await repo.readAt(head, 'gov/WORKSPACE.md')).toBeNull();
    expect(await repo.readAt(head, 'org/gov/WORKSPACE.md')).toBe(ws('gov'));
  });

  it('generated_path: a staged extracted/ rel is refused even past the draft layer', async () => {
    const boundary = {
      dir: 'qa',
      contract: { name: 'qa', description: 'd', admin: 'qa-admin' },
    };
    const errors = await lintSettle(
      [{ rel: 'qa/extracted/reports/t1.md', content: 'x\n', boundary }],
      {
        settlerScopes: new Set(['qa-admin']),
        boundaries: [boundary],
        headRead: async () => null,
        connectors: new Set(),
      } satisfies LintCtx,
    );
    expect(errors.map((e) => e.code)).toEqual(['generated_path']);
  });

  it('not_text and too_large fire on staged content', async () => {
    await seed({ 'qa/WORKSPACE.md': ws('qa') });
    await drafts.write(ALICE, 'qa/nul.md', 'bad\0bytes\n', repo);
    await drafts.write(ALICE, 'qa/huge.md', 'a'.repeat(MAX_FILE_BYTES + 1), repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'try' },
      deps({ [ALICE]: ['qa-admin'] }),
    );
    expect(codes(result).sort()).toEqual(['not_text', 'too_large']);
  });

  it('unregistered_connector: an extractions source no connector implements', async () => {
    await drafts.write(
      ALICE,
      'qa/WORKSPACE.md',
      ws('qa', 'extractions:\n  - source: reports\n    targets: ["tickets:open"]\n'),
      repo,
    );
    const blocked = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'wire sync' },
      deps({ [ALICE]: ['qa-admin'] }),
    );
    expect(codes(blocked)).toEqual(['unregistered_connector']);

    const allowed = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'wire sync' },
      deps({ [ALICE]: ['qa-admin'] }, { connectors: new Set(['reports']) }),
    );
    expect(allowed.ok).toBe(true);
  });

  it('a file staged into no workspace at all is invalid_frontmatter with the fix', async () => {
    await drafts.write(ALICE, 'orphan/note.md', 'lost\n', repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['orphan'], message: 'try' },
      deps({ [ALICE]: ['anything'] }),
    );
    const errors = lintErrors(result);
    expect(errors.map((e) => e.code)).toEqual(['invalid_frontmatter']);
    expect(errors[0]!.hint).toBe('every file lives inside a workspace; add a WORKSPACE.md');
  });

  it('collects EVERY violation in one response, never one at a time', async () => {
    await seed({ 'qa/WORKSPACE.md': ws('qa') });
    await drafts.write(ALICE, 'qa/nul.md', 'bad\0bytes\n', repo);
    await drafts.write(ALICE, 'qa/huge.md', 'a'.repeat(MAX_FILE_BYTES + 1), repo);
    await drafts.write(ALICE, 'orphan/note.md', 'lost\n', repo);
    const result = await settle(
      { principal: ALICE, workspaces: ['qa', 'orphan'], message: 'try' },
      deps({ [ALICE]: ['qa-admin'] }),
    );
    expect(codes(result).sort()).toEqual(['invalid_frontmatter', 'not_text', 'too_large']);
    for (const e of lintErrors(result)) {
      expect(e.message).toContain(e.path);
      expect(e.hint.length).toBeGreaterThan(0);
    }
  });

  it('a conflicted staged file blocks with invalid_input until resolved', async () => {
    await seed({ 'qa/WORKSPACE.md': ws('qa'), 'qa/guide.md': 'one\n' });
    await drafts.write(ALICE, 'qa/guide.md', 'mine\n', repo);
    await seed({ 'qa/guide.md': 'theirs\n' });

    const result = await settle(
      { principal: ALICE, workspaces: ['qa'], message: 'try' },
      deps({ [ALICE]: ['qa-admin'] }),
    );
    const errors = lintErrors(result);
    expect(errors.map((e) => e.code)).toEqual(['invalid_input']);
    expect(errors[0]!.message).toContain('<<<<<<<');
    expect(errors[0]!.hint).toBe('resolve the conflict in your draft, then settle again');
    // Shared content is exactly what the racing commit left; the draft keeps the conflict.
    expect(await repo.readAt(await repo.headSha(), 'qa/guide.md')).toBe('theirs\n');
    expect((await drafts.load(ALICE)).get('qa/guide.md')!.conflicted).toBe(true);
  });
});

describe('settle — the race (SPEC §5, P2)', () => {
  it('the second writer gets fast_forward_required and nothing is lost', async () => {
    await seed({ 'shared/WORKSPACE.md': ws('shared') });
    const scopes = { [ALICE]: ['shared-admin'], [BOB]: ['shared-admin'] };

    await drafts.write(BOB, 'shared/bob.md', 'bob was here\n', repo);

    // Alice's commit lands between Bob's lint pass and his commit.
    const realRepo = repo;
    const racingRepo = Object.create(realRepo) as ContentRepo;
    Object.defineProperty(racingRepo, 'commit', {
      value: async function (this: ContentRepo, input: Parameters<ContentRepo['commit']>[0]) {
        await drafts.write(ALICE, 'shared/alice.md', 'alice was here\n', realRepo);
        const anas = await settle(
          { principal: ALICE, workspaces: ['shared'], message: 'alice wins' },
          { ...deps(scopes), repo: realRepo },
        );
        expect(anas.ok).toBe(true);
        return ContentRepo.prototype.commit.call(this, input);
      },
    });

    const raced = await settle(
      { principal: BOB, workspaces: ['shared'], message: 'bob tries' },
      { ...deps(scopes), repo: racingRepo },
    );
    expect(raced).toMatchObject({ ok: false, code: 'fast_forward_required' });
    expect((raced as { sha: string }).sha).toBe(await realRepo.headSha());

    // Nothing lost: Bob's draft is intact, Alice's commit stands.
    expect((await drafts.load(BOB)).get('shared/bob.md')!.content).toBe('bob was here\n');
    expect(await realRepo.readAt(await realRepo.headSha(), 'shared/alice.md')).toBe('alice was here\n');

    // The retry (caller-driven, never automatic) reconciles and lands both.
    const retry = await settle(
      { principal: BOB, workspaces: ['shared'], message: 'bob retries' },
      deps(scopes),
    );
    expect(retry).toMatchObject({ ok: true, committed: ['shared/bob.md'] });
    const head = await repo.headSha();
    expect(await repo.readAt(head, 'shared/bob.md')).toBe('bob was here\n');
    expect(await repo.readAt(head, 'shared/alice.md')).toBe('alice was here\n');
  });
});
