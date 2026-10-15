import { describe, expect, it } from 'vitest';
import { parseWorkspaceMd } from '../src/content/frontmatter.js';
import { boundaryByName, boundaryFor, findBoundaries } from '../src/content/boundaries.js';
import { checkContent, MAX_FILE_BYTES } from '../src/content/content-rules.js';

function md(frontmatter: string, body = 'Prose for humans.\n'): string {
  return `---\n${frontmatter}\n---\n\n${body}`;
}

const VALID = md(
  [
    'name: qa',
    'description: One line saying what lives here.',
    'admin: admin',
    'read: qa',
    'write: qa',
    'extractions:',
    '  - source: reports',
    '    targets: ["tickets:open"]',
    '    include: ["release"]',
    '    exclude: []',
  ].join('\n'),
);

describe('parseWorkspaceMd', () => {
  it('parses a valid full frontmatter into a contract with no errors', () => {
    const { contract, errors } = parseWorkspaceMd('qa/WORKSPACE.md', VALID);
    expect(errors).toEqual([]);
    expect(contract).toEqual({
      name: 'qa',
      description: 'One line saying what lives here.',
      admin: 'admin',
      read: 'qa',
      write: 'qa',
      extractions: [
        { source: 'reports', targets: ['tickets:open'], include: ['release'], exclude: [] },
      ],
    });
  });

  it('a models: block becomes part of the contract; a malformed one is invalid_frontmatter, every problem named', () => {
    const good = md(
      [
        'name: qa',
        'description: d',
        'admin: admin',
        'models:',
        '  approved: [anthropic:claude-sonnet-5-5]',
        '  classes:',
        '    execution: { require: { tools: true, context: ">=200k" }, prefer: [capability, cost], binding: follow-line }',
      ].join('\n'),
    );
    const { contract, errors } = parseWorkspaceMd('qa/WORKSPACE.md', good);
    expect(errors).toEqual([]);
    expect(contract?.models).toEqual({
      approved: ['anthropic:claude-sonnet-5-5'],
      classes: {
        execution: {
          require: { tools: true, context: 200_000 },
          prefer: ['capability', 'cost'],
          binding: 'follow-line',
        },
      },
    });

    const bad = md(
      [
        'name: qa',
        'description: d',
        'admin: admin',
        'models:',
        '  approved: [claude-sonnet-5-5, anthropic:claude-opus-5-5, anthropic:claude-opus-5-5]',
        '  classes:',
        '    execution: { require: { tools: yes-please }, prefer: [vibes], binding: whenever }',
      ].join('\n'),
    );
    const result = parseWorkspaceMd('qa/WORKSPACE.md', bad);
    expect(result.contract).toBeNull();
    expect(result.errors.every((e) => e.code === 'invalid_frontmatter')).toBe(true);
    const messages = result.errors.map((e) => e.message).join('\n');
    expect(messages).toContain('"claude-sonnet-5-5" is not <provider>:<model id>');
    expect(messages).toContain('lists anthropic:claude-opus-5-5 twice');
    expect(messages).toContain('require.tools must be true or false');
    expect(messages).toContain('prefer must be a non-empty list');
    expect(messages).toContain('binding must be approved or follow-line');
  });

  it('omitted optional keys stay absent from the contract', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      md('name: qa\ndescription: d\nadmin: admin'),
    );
    expect(errors).toEqual([]);
    expect(contract).toBeTruthy();
    expect('read' in contract!).toBe(false);
    expect('write' in contract!).toBe(false);
    expect('extractions' in contract!).toBe(false);
  });

  it('no YAML block at all → missing_frontmatter, contract null', () => {
    const { contract, errors } = parseWorkspaceMd('qa/WORKSPACE.md', '# Just prose\n');
    expect(contract).toBeNull();
    expect(errors.map((e) => e.code)).toEqual(['missing_frontmatter']);
    expect(errors[0]!.path).toBe('qa/WORKSPACE.md');
    expect(errors[0]!.hint.length).toBeGreaterThan(0);
  });

  it('unparseable YAML between fences → missing_frontmatter', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      '---\nname: [unclosed\n---\n',
    );
    expect(contract).toBeNull();
    expect(errors.map((e) => e.code)).toEqual(['missing_frontmatter']);
  });

  it('each missing required field is its own invalid_frontmatter, all collected', () => {
    const { contract, errors } = parseWorkspaceMd('qa/WORKSPACE.md', md('read: qa'));
    expect(contract).toBeNull();
    // name, description, admin all missing
    expect(errors.filter((e) => e.code === 'invalid_frontmatter')).toHaveLength(3);
  });

  it('name ≠ directory leaf → invalid_frontmatter', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      md('name: sales\ndescription: d\nadmin: admin'),
    );
    expect(contract).toBeNull();
    expect(errors.map((e) => e.code)).toEqual(['invalid_frontmatter']);
  });

  it('name is checked against the LEAF of a nested directory', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/notes/WORKSPACE.md',
      md('name: notes\ndescription: d\nadmin: admin'),
    );
    expect(errors).toEqual([]);
    expect(contract!.name).toBe('notes');
  });

  it('description over 200 chars → invalid_frontmatter', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      md(`name: qa\ndescription: ${'x'.repeat(201)}\nadmin: admin`),
    );
    expect(contract).toBeNull();
    expect(errors.map((e) => e.code)).toEqual(['invalid_frontmatter']);
  });

  it('wrong types on read/write → invalid_frontmatter for each', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      md('name: qa\ndescription: d\nadmin: admin\nread: [a]\nwrite: 3'),
    );
    expect(contract).toBeNull();
    expect(errors.map((e) => e.code)).toEqual(['invalid_frontmatter', 'invalid_frontmatter']);
  });

  it('malformed extractions entries collect one error per problem', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      md(
        [
          'name: qa',
          'description: d',
          'admin: admin',
          'extractions:',
          '  - source: 7',            // wrong type
          '    targets: "not-a-list"', // wrong type
          '  - source: reports',
          '    targets: [ok]',
          '    include: 5',            // wrong type
        ].join('\n'),
      ),
    );
    expect(contract).toBeNull();
    expect(errors.map((e) => e.code)).toEqual([
      'invalid_frontmatter',
      'invalid_frontmatter',
      'invalid_frontmatter',
    ]);
  });

  it('unknown top-level keys are ignored, not errors (forward compatibility)', () => {
    const { contract, errors } = parseWorkspaceMd(
      'qa/WORKSPACE.md',
      md('name: qa\ndescription: d\nadmin: admin\nfuture_key: whatever'),
    );
    expect(errors).toEqual([]);
    expect(contract).toBeTruthy();
  });
});

describe('findBoundaries / boundaryFor', () => {
  const files = new Map<string, string>([
    ['qa/WORKSPACE.md', md('name: qa\ndescription: d\nadmin: admin')],
    ['qa/notes/WORKSPACE.md', md('name: notes\ndescription: d\nadmin: admin')],
    ['hr/WORKSPACE.md', md('name: hr\ndescription: d\nadmin: admin')],
  ]);

  it('collects every boundary and no errors from a valid tree', () => {
    const { boundaries, errors } = findBoundaries(files);
    expect(errors).toEqual([]);
    expect(boundaries.map((b) => b.dir).sort()).toEqual(['hr', 'qa', 'qa/notes']);
  });

  it('a file belongs to the DEEPEST enclosing boundary', () => {
    const { boundaries } = findBoundaries(files);
    expect(boundaryFor('qa/notes/a.md', boundaries)!.dir).toBe('qa/notes');
    expect(boundaryFor('qa/policy.md', boundaries)!.dir).toBe('qa');
    expect(boundaryFor('orphan.md', boundaries)).toBeNull();
  });

  it('a WORKSPACE.md belongs to its own directory', () => {
    const { boundaries } = findBoundaries(files);
    expect(boundaryFor('qa/notes/WORKSPACE.md', boundaries)!.dir).toBe('qa/notes');
    expect(boundaryFor('qa/WORKSPACE.md', boundaries)!.dir).toBe('qa');
  });

  it('duplicate leaf names under different parents are refused on the later path', () => {
    const dup = new Map<string, string>([
      ['a/team/WORKSPACE.md', md('name: team\ndescription: d\nadmin: admin')],
      ['b/team/WORKSPACE.md', md('name: team\ndescription: d\nadmin: admin')],
    ]);
    const { boundaries, errors } = findBoundaries(dup);
    expect(boundaries.map((b) => b.dir)).toEqual(['a/team']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe('invalid_frontmatter');
    expect(errors[0]!.path).toBe('b/team/WORKSPACE.md');
    expect(errors[0]!.hint).toMatch(/global/i);
  });

  it('a broken WORKSPACE.md contributes its errors and no boundary', () => {
    const mixed = new Map(files);
    mixed.set('ops/WORKSPACE.md', 'no frontmatter here\n');
    const { boundaries, errors } = findBoundaries(mixed);
    expect(boundaries.some((b) => b.dir === 'ops')).toBe(false);
    expect(errors.map((e) => e.code)).toEqual(['missing_frontmatter']);
    expect(boundaryFor('ops/runbook.md', boundaries)).toBeNull();
  });

  it('boundaryByName finds by contract name, null otherwise', () => {
    const { boundaries } = findBoundaries(files);
    expect(boundaryByName('notes', boundaries)!.dir).toBe('qa/notes');
    expect(boundaryByName('nope', boundaries)).toBeNull();
  });
});

describe('checkContent (UTF-8 text only, max 1 MiB, no binaries)', () => {
  it('normal markdown passes clean, including multibyte UTF-8', () => {
    expect(checkContent('a.md', Buffer.from('# Héllo — naïve café ✓\n', 'utf-8'))).toEqual([]);
  });

  it('a NUL byte → not_text even when the rest decodes', () => {
    const errors = checkContent('a.md', Buffer.from('text\0text', 'utf-8'));
    expect(errors.map((e) => e.code)).toEqual(['not_text']);
  });

  it('invalid UTF-8 → not_text', () => {
    const errors = checkContent('a.md', Buffer.from([0x68, 0x69, 0xff, 0xfe]));
    expect(errors.map((e) => e.code)).toEqual(['not_text']);
  });

  it('over 1 MiB → too_large; exactly 1 MiB passes', () => {
    expect(checkContent('big.md', Buffer.alloc(MAX_FILE_BYTES, 0x61))).toEqual([]);
    const errors = checkContent('big.md', Buffer.alloc(MAX_FILE_BYTES + 1, 0x61));
    expect(errors.map((e) => e.code)).toEqual(['too_large']);
  });

  it('a huge binary reports BOTH findings', () => {
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1, 0);
    const codes = checkContent('blob.bin', bytes).map((e) => e.code).sort();
    expect(codes).toEqual(['not_text', 'too_large']);
  });
});
