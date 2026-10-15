import { describe, expect, it } from 'vitest';
import type { LintError } from '../src/index.js';
import { lintDelegationFile, parseDelegationFile } from '../src/runtime/delegation-file.js';
import { parseWorkflowFile, type WorkflowFile } from '../src/runtime/workflow-file.js';

const codes = (errors: LintError[]): string[] => errors.map((e) => e.code);

const SIGNOFF = parseWorkflowFile(
  'qa/workflows/signoff.yaml',
  `
name: signoff
description: Ask, then release.
scope: [qa]
steps:
  approve:
    ask:
      humanOnly: true
      schema: { type: object }
  note:
    ask:
      schema: { type: object }
    depends: [approve]
`,
).workflow!;

const workflows: ReadonlyMap<string, WorkflowFile> = new Map([['qa://signoff', SIGNOFF]]);

const FILE = `
from: alice
until: 2030-01-01T00:00:00Z
asks:
  - { kind: qa://signoff, step: approve }
`;

describe('delegation files', () => {
  it('parses the shape and keeps the path, the grantor and the deadline', () => {
    const { delegation, errors } = parseDelegationFile('qa/delegations/alice.yaml', FILE);
    expect(errors).toEqual([]);
    expect(delegation).toEqual({
      path: 'qa/delegations/alice.yaml',
      from: 'alice',
      untilMs: Date.parse('2030-01-01T00:00:00Z'),
      asks: [{ kind: 'qa://signoff', step: 'approve' }],
    });
  });

  it('refuses a file named for someone else, a vague deadline, and a kind in another workspace', () => {
    const wrongName = parseDelegationFile('qa/delegations/bob.yaml', FILE);
    expect(wrongName.delegation).toBeNull();
    expect(wrongName.errors.map((e) => e.message)).toEqual([
      expect.stringContaining('from is "alice" but the file is bob.yaml'),
    ]);

    const vague = parseDelegationFile('qa/delegations/alice.yaml', FILE.replace('2030-01-01T00:00:00Z', 'next week'));
    expect(codes(vague.errors)).toEqual(['delegation_invalid']);

    const elsewhere = parseDelegationFile('qa/delegations/alice.yaml', FILE.replace('qa://signoff', 'support://triage'));
    expect(elsewhere.errors.map((e) => e.message)).toEqual([
      expect.stringContaining('not a kind of workspace "qa"'),
    ]);
  });

  it('only the grantor settles it, only for a live deadline, only naming a human-only ask step', () => {
    const { delegation } = parseDelegationFile('qa/delegations/alice.yaml', FILE);
    const now = Date.parse('2026-10-14T00:00:00Z');
    expect(lintDelegationFile(delegation!, { settler: 'user:alice', workflows, nowMs: now })).toEqual([]);
    expect(codes(lintDelegationFile(delegation!, { settler: 'user:bob', workflows, nowMs: now }))).toEqual([
      'delegation_not_yours',
    ]);
    expect(
      lintDelegationFile(delegation!, { settler: 'user:alice', via: 'machine', workflows, nowMs: now }).map((e) => e.message),
    ).toEqual([expect.stringContaining('machine surface wearing user:alice')]);
    expect(
      lintDelegationFile(delegation!, { settler: 'user:alice', workflows, nowMs: Date.parse('2031-01-01T00:00:00Z') })
        .map((e) => e.message),
    ).toEqual([expect.stringContaining('has already passed')]);

    const unknown = parseDelegationFile('qa/delegations/alice.yaml', FILE.replace('qa://signoff', 'qa://ghost')).delegation!;
    expect(lintDelegationFile(unknown, { workflows }).map((e) => e.message)).toEqual([
      expect.stringContaining('not a settled workflow'),
    ]);
    const notHuman = parseDelegationFile('qa/delegations/alice.yaml', FILE.replace('step: approve', 'step: note')).delegation!;
    expect(lintDelegationFile(notHuman, { workflows }).map((e) => e.message)).toEqual([
      expect.stringContaining('is not a human-only ask'),
    ]);
  });
});
