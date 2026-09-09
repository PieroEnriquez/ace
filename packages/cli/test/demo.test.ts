// The demo payload, plus a lint pass over the shipped default seed with the real parsers.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ScriptedModel,
  extractToolManifest,
  makeClientsHost,
  parseWorkflowFile,
  parseWorkspaceMd,
  type CallCtx,
} from '@ace-ai/sdk';
import {
  ciCalls,
  demoCiRows,
  releaseDemoScript,
  testReportsConnector,
} from '../src/demo.js';

const SEED_DIR = fileURLToPath(new URL('../../../seeds/default', import.meta.url));
const CTX: CallCtx = { runId: 'r-1', principal: 'user:alice', tool: 'qa://approve-release' };

describe('demo ci row', () => {
  it('tags a release, recording the call', async () => {
    ciCalls.length = 0;
    const host = makeClientsHost(demoCiRows());
    const args = { version: '1.4.0', reason: 'policy satisfied' };
    const result = (await host.call('ci', 'tag_release', args, CTX)) as {
      tagged: boolean;
      tag: string;
    };
    expect(result.tagged).toBe(true);
    expect(result.tag).toBe('v1.4.0');
    expect(ciCalls).toHaveLength(1);
    expect(ciCalls[0]!.args).toEqual(args);
  });
});

describe('releaseDemoScript', () => {
  it('reads the policy, then recommends ship', async () => {
    const model = new ScriptedModel(releaseDemoScript());
    const req = { system: '', messages: [] };

    const first = await model.complete(req);
    expect(first).toMatchObject({ kind: 'tool_call', uri: 'engine://read' });
    const second = await model.complete(req);
    if (second.kind !== 'output') throw new Error('expected an output turn');
    expect((second.output as { recommendation: string }).recommendation).toBe('ship');
  });
});

describe('testReportsConnector', () => {
  it('serves the default reports under runs:latest, release mention and a failing suite included', async () => {
    const { entries } = await testReportsConnector().fetch({ target: 'runs:latest' });
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.path.startsWith('runs/') && e.path.endsWith('.md'))).toBe(true);
    expect(entries.some((e) => e.content.toLowerCase().includes('release'))).toBe(true);
    expect(entries.some((e) => e.content.includes('FAILING'))).toBe(true);
  });

  it('filters by target, honoring per-report overrides', async () => {
    const connector = testReportsConnector([
      { id: '1', title: 'latest one', body: 'b' },
      { id: '2', title: 'archived one', body: 'b', target: 'runs:archive' },
    ]);
    const latest = await connector.fetch({ target: 'runs:latest' });
    const archive = await connector.fetch({ target: 'runs:archive' });
    const other = await connector.fetch({ target: 'runs:spam' });
    expect(latest.entries.map((e) => e.path)).toEqual(['runs/1.md']);
    expect(archive.entries.map((e) => e.path)).toEqual(['runs/2.md']);
    expect(other.entries).toEqual([]);
  });

  it('etags are the sha1 of the content — stable across fetches', async () => {
    const connector = testReportsConnector();
    const first = await connector.fetch({ target: 'runs:latest' });
    const second = await connector.fetch({ target: 'runs:latest' });
    expect(first.entries.map((e) => e.etag)).toEqual(second.entries.map((e) => e.etag));
    expect(first.entries[0]!.etag).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('the default seed lints with the real parsers', () => {
  it('qa/WORKSPACE.md parses: org-readable, qa-writable, test-reports sync', async () => {
    const content = await readFile(join(SEED_DIR, 'qa/WORKSPACE.md'), 'utf8');
    const { contract, errors } = parseWorkspaceMd('qa/WORKSPACE.md', content);
    expect(errors).toEqual([]);
    expect(contract).toMatchObject({
      name: 'qa',
      admin: 'admin',
      write: 'qa',
      extractions: [{ source: 'test-reports', targets: ['runs:latest'] }],
    });
    expect(contract!.read).toBeUndefined(); // bob can read, but not write
  });

  it('tools/approve-release.ts extracts a clean manifest', async () => {
    const source = await readFile(join(SEED_DIR, 'qa/tools/approve-release.ts'), 'utf8');
    const { manifest, errors } = extractToolManifest('qa/tools/approve-release.ts', source);
    expect(errors).toEqual([]);
    expect(manifest).toEqual({
      name: 'approve-release',
      description: 'Tag a release after an explicit human approval, per the release policy.',
      scope: 'qa',
      clients: ['ci'],
    });
  });

  it('workflows/release-signoff.yaml parses into assess → approve → execute', async () => {
    const content = await readFile(join(SEED_DIR, 'qa/workflows/release-signoff.yaml'), 'utf8');
    const { workflow, errors } = parseWorkflowFile('qa/workflows/release-signoff.yaml', content);
    expect(errors).toEqual([]);
    expect(workflow).not.toBeNull();
    expect(workflow!.scope).toEqual(['qa']);
    expect(workflow!.inputs).toEqual({ version: { type: 'string' } });
    expect(workflow!.steps.map((s) => s.name)).toEqual(['assess', 'approve', 'execute']);
    const [assess, approve, execute] = workflow!.steps;
    expect(assess).toMatchObject({ kind: 'agent', tools: [] });
    expect(approve).toMatchObject({ kind: 'ask', humanOnly: true, depends: ['assess'] });
    expect(execute).toMatchObject({
      kind: 'route',
      route: 'qa://approve-release',
      depends: ['approve'],
    });
  });
});
