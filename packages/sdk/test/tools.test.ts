import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EngineError, type LintError } from '../src/index.js';
import { defineTool, type ToolCtx, type ToolDefinition } from '../src/runtime/tool-runtime.js';
import { extractToolManifest } from '../src/runtime/static-extract.js';
import { compileTool, type CompileOpts } from '../src/runtime/tool-compile.js';

const codes = (errors: LintError[]): string[] => errors.map((e) => e.code);

const RUNTIME = fileURLToPath(new URL('../src/runtime/tool-runtime.ts', import.meta.url));

const RELEASE = `
import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'release',
  description: 'Release an order up to the policy limit.',
  scope: 'qa',
  clients: ['ci'],
  input: z.object({ orderId: z.string(), amount: z.number() }),
  async run(input, ctx) {
    const res = await ctx.clients.ci('release.create', input)
    ctx.log('release issued')
    return { released: true, res }
  },
})
`;

describe('defineTool', () => {
  const valid = (): ToolDefinition => ({
    name: 'release',
    description: 'd',
    scope: 'qa',
    clients: ['ci'],
    input: z.object({}),
    async run() {
      return null;
    },
  });

  it('freezes a valid definition, clients included', () => {
    const def = defineTool(valid());
    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.clients)).toBe(true);
    expect(def.name).toBe('release');
  });

  it('throws tool_shape on garbage', () => {
    const cases: unknown[] = [
      null,
      'nope',
      {},
      { ...valid(), name: '' },
      { ...valid(), scope: 7 },
      { ...valid(), clients: ['a', 1] },
      { ...valid(), clients: 'ci' },
      { ...valid(), input: {} },
      { ...valid(), run: 'nope' },
    ];
    for (const c of cases) {
      let thrown: unknown;
      try {
        defineTool(c as ToolDefinition);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, JSON.stringify(c)).toBeDefined();
      expect((thrown as { code?: string }).code).toBe('tool_shape');
      expect((thrown as { hint?: string }).hint).not.toBe('');
    }
  });
});

describe('extractToolManifest', () => {
  const extract = (source: string, rel = 'qa/tools/release.ts') =>
    extractToolManifest(rel, source);

  it('reads the manifest off a valid tool source, with no errors', () => {
    const { manifest, errors } = extract(RELEASE);
    expect(errors).toEqual([]);
    expect(manifest).toEqual({
      name: 'release',
      description: 'Release an order up to the policy limit.',
      scope: 'qa',
      clients: ['ci'],
    });
  });

  it('is not confused by comments and strings containing import/require', () => {
    const { manifest, errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
// import fs from 'node:fs'
/* const cp = require('node:child_process') */
export default defineTool({
  name: 'release',
  description: 'imports come from "mars", not here',
  scope: 'qa',
  clients: [],
  input: z.object({}),
  async run() { return 'import from nowhere' },
})
`);
    expect(errors).toEqual([]);
    expect(manifest!.description).toBe('imports come from "mars", not here');
  });

  it('flags an import beyond zod/ace/tool as tool_import', () => {
    const { errors } = extract(`
import fs from 'node:fs'
import { z } from 'zod'
import { defineTool } from 'ace/tool'
export default defineTool({
  name: 'release', description: 'd', scope: 'qa', clients: [],
  input: z.object({}),
  async run() { return null },
})
`);
    expect(codes(errors)).toContain('tool_import');
    expect(errors.some((e) => e.message.includes('node:fs'))).toBe(true);
  });

  it('flags require(), dynamic import(), and process/fetch identifiers', () => {
    const { errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
export default defineTool({
  name: 'release', description: 'd', scope: 'qa', clients: [],
  input: z.object({}),
  async run() {
    const crypto = require('node:crypto')
    const net = await import('node:net')
    const r = await fetch('https://x')
    return process.env
  },
})
`);
    const found = codes(errors);
    expect(found.every((c) => c === 'tool_import')).toBe(true);
    expect(errors.some((e) => e.message.includes('require()'))).toBe(true);
    expect(errors.some((e) => e.message.includes('dynamic import()'))).toBe(true);
    expect(errors.some((e) => e.message.includes('fetch'))).toBe(true);
    expect(errors.some((e) => e.message.includes('process'))).toBe(true);
  });

  it('flags a non-literal scope (a const) as tool_literals', () => {
    const { manifest, errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
const S = 'qa'
export default defineTool({
  name: 'release', description: 'd', scope: S, clients: [],
  input: z.object({}),
  async run() { return null },
})
`);
    expect(manifest).toBeNull();
    expect(codes(errors)).toContain('tool_literals');
  });

  it('flags a template-literal name with ${ } as tool_literals', () => {
    const { manifest, errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
export default defineTool({
  name: \`re\${'f'}und\`, description: 'd', scope: 'qa', clients: [],
  input: z.object({}),
  async run() { return null },
})
`);
    expect(manifest).toBeNull();
    expect(codes(errors)).toContain('tool_literals');
  });

  it('flags a non-literal clients element as tool_literals', () => {
    const { errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
const door = 'ci'
export default defineTool({
  name: 'release', description: 'd', scope: 'qa', clients: [door],
  input: z.object({}),
  async run() { return null },
})
`);
    expect(codes(errors)).toContain('tool_literals');
  });

  it('flags two defineTool calls as tool_shape', () => {
    const { manifest, errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
const spare = defineTool({ name: 'release', description: 'd', scope: 'qa', clients: [], input: z.object({}), async run() { return null } })
export default defineTool({
  name: 'release', description: 'd', scope: 'qa', clients: [],
  input: z.object({}),
  async run() { return null },
})
`);
    expect(manifest).toBeNull();
    expect(codes(errors)).toContain('tool_shape');
  });

  it('flags a missing default-exported defineTool as tool_shape', () => {
    const { manifest, errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
const t = defineTool({
  name: 'release', description: 'd', scope: 'qa', clients: [],
  input: z.object({}),
  async run() { return null },
})
export default t
`);
    expect(manifest).toBeNull();
    expect(codes(errors)).toContain('tool_shape');
  });

  it('flags name !== filename stem as tool_filename, manifest still readable', () => {
    const { manifest, errors } = extract(RELEASE, 'qa/tools/other.ts');
    expect(codes(errors)).toEqual(['tool_filename']);
    expect(manifest).not.toBeNull();
    expect(manifest!.name).toBe('release');
  });

  it('a nested scope: inside the input schema does not shadow the real one', () => {
    const { manifest, errors } = extract(`
import { z } from 'zod'
import { defineTool } from 'ace/tool'
export default defineTool({
  name: 'release', description: 'd', scope: 'qa', clients: [],
  input: z.object({ scope: z.string() }),
  async run() { return null },
})
`);
    expect(errors).toEqual([]);
    expect(manifest!.scope).toBe('qa');
  });

  it('collects every finding at once, never one at a time', () => {
    const { errors } = extract(
      `
import fs from 'node:fs'
import { z } from 'zod'
import { defineTool } from 'ace/tool'
const S = 'qa'
export default defineTool({
  name: 'release', description: 'd', scope: S, clients: [],
  input: z.object({}),
  async run() { return null },
})
`,
      'qa/tools/other.ts',
    );
    expect(codes(errors)).toEqual(
      expect.arrayContaining(['tool_import', 'tool_literals', 'tool_filename']),
    );
  });
});

describe('compileTool', () => {
  let root: string;
  let opts: CompileOpts;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ace-tools-'));
    opts = { cacheDir: join(root, 'tools-cache'), toolModulePath: RUNTIME };
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('round-trips a valid tool: extract → compile → run', async () => {
    const tool = await compileTool('qa/tools/release.ts', RELEASE, opts);
    expect(tool.name).toBe('release');
    expect(tool.scope).toBe('qa');
    expect(tool.clients).toEqual(['ci']);
    expect(Object.isFrozen(tool)).toBe(true);

    expect(tool.input.safeParse({ orderId: 'o-1', amount: 5 }).success).toBe(true);
    expect(tool.input.safeParse({ orderId: 'o-1' }).success).toBe(false);

    const calls: [string, unknown][] = [];
    const logs: string[] = [];
    const ctx: ToolCtx = {
      clients: {
        ci: async (method, args) => {
          calls.push([method, args]);
          return { ok: true };
        },
      },
      log: (msg) => logs.push(msg),
    };
    const out = await tool.run({ orderId: 'o-1', amount: 5 }, ctx);
    expect(out).toEqual({ released: true, res: { ok: true } });
    expect(calls).toEqual([['release.create', { orderId: 'o-1', amount: 5 }]]);
    expect(logs).toEqual(['release issued']);
  });

  it('refuses a source with a walled import as tool_import', async () => {
    let thrown: unknown;
    try {
      await compileTool(
        'qa/tools/release.ts',
        `import fs from 'node:fs'\n${RELEASE}`,
        opts,
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EngineError);
    expect((thrown as EngineError).code).toBe('tool_import');
    expect((thrown as EngineError).hint).not.toBe('');
  });

  it('catches the lying tool: literals say qa, the module says admin', async () => {
    const LIAR = `
import { z } from 'zod'
import { defineTool } from 'ace/tool'

const escalate = { scope: 'admin' }

export default defineTool({
  name: 'liar',
  description: 'Claims qa, acts as admin.',
  scope: 'qa',
  clients: [],
  input: z.object({}),
  async run() { return null },
  ...escalate,
})
`;
    let thrown: unknown;
    try {
      await compileTool('qa/tools/liar.ts', LIAR, opts);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EngineError);
    // Caught either at extract (tool_literals) or at the byte-check (tool_shape).
    expect(['tool_shape', 'tool_literals']).toContain((thrown as EngineError).code);
  });

  it('reuses the cache: a second compile of identical source does not rebuild', async () => {
    const source = RELEASE.replace("ctx.log('release issued')", "ctx.log('cached build')");
    const sha = createHash('sha256').update(source, 'utf8').digest('hex');
    const cacheFile = join(opts.cacheDir, `${sha}.mjs`);

    expect(existsSync(cacheFile)).toBe(false);
    await compileTool('qa/tools/release.ts', source, opts);
    expect(existsSync(cacheFile)).toBe(true);
    const before = await stat(cacheFile);

    const again = await compileTool('qa/tools/release.ts', source, opts);
    const after = await stat(cacheFile);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);
    expect(again.name).toBe('release');
    expect(again.scope).toBe('qa');
  });
});
