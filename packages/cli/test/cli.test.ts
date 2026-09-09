// The CLI's pure parts (SPEC §17): argv parsing, routing, diff renderer, seed users parser.

import { describe, expect, it } from 'vitest';
import { HELP, extractAs, renderAiProgress, run, takeValue, type Io } from '../src/commands/index.js';
import { renderDiff } from '../src/commands/diff.js';
import { parseSeedUsers } from '../src/commands/init.js';

function collector(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

describe('argv parsing', () => {
  it('extracts --as from the front', () => {
    expect(extractAs(['--as', 'bob', 'read', 'a.md'])).toEqual({
      rest: ['read', 'a.md'],
      as: 'bob',
    });
  });

  it('extracts --as from the middle', () => {
    expect(extractAs(['read', '--as', 'bob', 'a.md'])).toEqual({
      rest: ['read', 'a.md'],
      as: 'bob',
    });
  });

  it('extracts --as from the end', () => {
    expect(extractAs(['dispatch', 'qa://approve-release', '--as', 'alice'])).toEqual({
      rest: ['dispatch', 'qa://approve-release'],
      as: 'alice',
    });
  });

  it('leaves a vector without --as untouched', () => {
    expect(extractAs(['diff'])).toEqual({ rest: ['diff'] });
  });

  it('refuses a dangling --as', () => {
    expect(() => extractAs(['read', 'a.md', '--as'])).toThrowError(/--as needs a value/);
  });

  it('takeValue pulls a flag pair from anywhere and keeps the rest in order', () => {
    expect(takeValue(['qa', '-m', 'msg', 'billing'], '-m')).toEqual({
      rest: ['qa', 'billing'],
      value: 'msg',
    });
  });
});

describe('run() command routing', () => {
  it('unknown command prints help and returns 1', async () => {
    const { io, out, err } = collector();
    const code = await run(['frobnicate'], io);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('unknown command: frobnicate');
    expect(out.join('\n')).toContain('usage: ace');
  });

  it('no command prints help and returns 0 — asking what this is is not an error', async () => {
    const { io, out } = collector();
    expect(await run([], io)).toBe(0);
    expect(out).toEqual([HELP]);
  });

  it('help returns 0', async () => {
    const { io, out } = collector();
    expect(await run(['help'], io)).toBe(0);
    expect(out).toEqual([HELP]);
  });

  it('a malformed flag reports code: message (hint) and returns 1', async () => {
    const { io, err } = collector();
    expect(await run(['dispatch', 'qa://approve-release', '-i', '{nope'], io)).toBe(1);
    expect(err[0]).toMatch(/^invalid_input: -i is not valid JSON: .+ \(.+\)$/);
  });
});

describe('renderDiff', () => {
  it('renders a modified file as a unified-ish block', () => {
    const rendered = renderDiff('qa/notes.md', 'a\nb\nc\n', { content: 'a\nB\nc\nd\n' });
    expect(rendered).toBe(
      ['--- a/qa/notes.md', '+++ b/qa/notes.md', ' a', '-b', '+B', ' c', '+d'].join('\n'),
    );
  });

  it('renders a new file against /dev/null', () => {
    const rendered = renderDiff('qa/new.md', null, { content: 'hello\nworld\n' });
    expect(rendered).toBe(
      ['--- /dev/null', '+++ b/qa/new.md', '+hello', '+world'].join('\n'),
    );
  });

  it('renders a deletion against /dev/null', () => {
    const rendered = renderDiff('qa/old.md', 'gone\n', { content: null });
    expect(rendered).toBe(['--- a/qa/old.md', '+++ /dev/null', '-gone'].join('\n'));
  });

  it('marks a conflicted file', () => {
    const rendered = renderDiff('qa/hot.md', 'x\n', { content: 'y\n', conflicted: true });
    expect(rendered.split('\n')[2]).toBe(
      '!! qa/hot.md is conflicted — resolve the merge markers, then settle',
    );
  });
});

describe('parseSeedUsers', () => {
  it('reads the demo-shaped users block', () => {
    const manifest = [
      'name: default',
      'description: The release-signoff demo org.',
      'users:',
      '  - id: alice',
      '    scopes: [qa, admin]',
      '  - id: bob',
      '    scopes: []',
    ].join('\n');
    expect(parseSeedUsers(manifest)).toEqual([
      { id: 'alice', scopes: ['qa', 'admin'] },
      { id: 'bob', scopes: [] },
    ]);
  });

  it('stops at the next top-level key and honors revoked', () => {
    const manifest = [
      'users:',
      '  - id: eve',
      '    scopes: [qa]',
      '    revoked: true',
      'other:',
      '  - id: ghost',
      '    scopes: [admin]',
    ].join('\n');
    expect(parseSeedUsers(manifest)).toEqual([
      { id: 'eve', scopes: ['qa'], revoked: true },
    ]);
  });

  it('returns an empty list when there is no users block', () => {
    expect(parseSeedUsers('name: bare\ndescription: no users here\n')).toEqual([]);
  });
});

describe('renderAiProgress', () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ ts: 't', type, data }) as never;
  const events = [
    ev('run.started', {}),
    ev('agent.model_call', { step: 'assess', turn: 1 }),
    ev('step.output', { step: 'assess', output: { recommendation: 'ship' } }),
    ev('ask.parked', { step: 'approve' }),
    ev('ask.answered', { step: 'approve' }),
    ev('step.output', { step: 'execute', output: { tagged: true } }),
  ];

  it('shows agent-step outputs only — a route step output is not AI judgment', () => {
    expect(renderAiProgress(events)).toEqual(['AI assess → {"recommendation":"ship"}']);
  });

  it('afterLastAnswer skips judgment already shown at dispatch time', () => {
    expect(renderAiProgress(events, true)).toEqual([]);
  });
});
