/**
 * Compiles a tool source into a loadable module behind the import wall
 * (SPEC §7, D10, D19): esbuild bundles the source with exactly two
 * resolvable specifiers — 'ace/tool' (the runtime module, bundled
 * in) and 'zod' — and refuses everything else. The loaded module is then
 * byte-checked against the source-text manifest: a module cannot lie about
 * its authority.
 *
 * Output is keyed by sha256(source) in cacheDir; a cache hit skips the
 * build but never the manifest re-verification. Any esbuild failure —
 * unresolvable import or otherwise — surfaces as EngineError('tool_import'),
 * per the spec's "unresolvable → tool_import" contract.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { EngineError } from '../errors.js';
import type { ToolDefinition } from './tool-runtime.js';
import { extractToolManifest } from './static-extract.js';

export interface CompileOpts {
  /** e.g. <repo>/.state/tools-cache */
  cacheDir: string;
  /** ABSOLUTE path to the tool-runtime module to alias 'ace/tool' to. */
  toolModulePath: string;
}

/** Where 'zod' lives on disk, resolved from THIS module — the same zod the
 *  engine depends on gets bundled into every tool. */
function zodEntryPath(): string {
  const meta = import.meta as ImportMeta & { resolve?: (specifier: string) => string };
  if (typeof meta.resolve === 'function') {
    const resolved = meta.resolve('zod');
    return resolved.startsWith('file:') ? fileURLToPath(resolved) : resolved;
  }
  return createRequire(import.meta.url).resolve('zod');
}

/** The import wall: from the tool source, only 'zod' and 'ace/tool'
 *  resolve; imports INSIDE those two graphs resolve normally. */
function importWall(rel: string, toolModulePath: string): Plugin {
  const zodPath = zodEntryPath();
  return {
    name: 'ace-tool-import-wall',
    setup(b) {
      b.onResolve({ filter: /^ace\/tool$/ }, () => ({ path: toolModulePath }));
      b.onResolve({ filter: /^zod$/ }, () => ({ path: zodPath }));
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return null;
        if (args.importer !== rel && args.importer !== '<stdin>' && args.importer !== '') {
          return null; // inside the runtime/zod graphs — default resolution
        }
        return {
          errors: [
            {
              text: `'${args.path}' does not resolve inside a tool — only 'zod' and 'ace/tool' do; reach everything else through ctx`,
            },
          ],
        };
      });
    },
  };
}

export async function compileTool(
  rel: string,
  source: string,
  opts: CompileOpts,
): Promise<ToolDefinition> {
  const { manifest, errors } = extractToolManifest(rel, source);
  if (errors.length > 0) {
    const first = errors[0]!;
    throw new EngineError(first.code, first.message, first.hint);
  }
  if (manifest === null) {
    throw new EngineError(
      'tool_shape',
      `${rel} yields no manifest`,
      'Export exactly one defineTool({...}) as the default export (SPEC §7).',
    );
  }

  const sha = createHash('sha256').update(source, 'utf8').digest('hex');
  const outFile = join(opts.cacheDir, `${sha}.mjs`);

  if (!existsSync(outFile)) {
    await mkdir(opts.cacheDir, { recursive: true });
    let bundled: Uint8Array;
    try {
      const result = await build({
        stdin: { contents: source, loader: 'ts', sourcefile: rel },
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        outfile: outFile,
        logLevel: 'silent',
        plugins: [importWall(rel, opts.toolModulePath)],
      });
      bundled = result.outputFiles[0]!.contents;
    } catch (e) {
      const esbuildErrors = (e as { errors?: { text: string }[] }).errors;
      const detail =
        esbuildErrors !== undefined && esbuildErrors.length > 0
          ? esbuildErrors.map((m) => m.text).join('; ')
          : e instanceof Error
            ? e.message
            : String(e);
      throw new EngineError(
        'tool_import',
        `${rel} failed to compile: ${detail}`,
        "A tool may import only 'zod' and 'ace/tool'; reach everything else through ctx.",
      );
    }
    await writeFile(outFile, bundled);
  }

  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(outFile).href)) as Record<string, unknown>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new EngineError(
      'tool_shape',
      `${rel} failed to evaluate: ${msg}`,
      'The tool module must evaluate to a clean defineTool default export (SPEC §7).',
    );
  }

  // Byte-check: the loaded module against what the source text claimed.
  const lie = (why: string): EngineError =>
    new EngineError(
      'tool_shape',
      `${rel}: ${why} — a module cannot lie about its authority`,
      'Make the source literals and the exported object agree (SPEC §7).',
    );
  const def = mod['default'] as Record<string, unknown> | null | undefined;
  if (typeof def !== 'object' || def === null) throw lie('the default export is not a tool object');
  if (def['name'] !== manifest.name) {
    throw lie(
      `source claims name ${JSON.stringify(manifest.name)} but the module exports ${JSON.stringify(def['name'])}`,
    );
  }
  if (def['scope'] !== manifest.scope) {
    throw lie(
      `source claims scope ${JSON.stringify(manifest.scope)} but the module exports ${JSON.stringify(def['scope'])}`,
    );
  }
  const clients = def['clients'];
  if (
    !Array.isArray(clients) ||
    clients.length !== manifest.clients.length ||
    clients.some((c, i) => c !== manifest.clients[i])
  ) {
    throw lie(
      `source claims clients ${JSON.stringify(manifest.clients)} but the module exports ${JSON.stringify(clients)}`,
    );
  }
  const input = def['input'] as { safeParse?: unknown } | null | undefined;
  if (
    typeof def['run'] !== 'function' ||
    typeof input !== 'object' ||
    input === null ||
    typeof input.safeParse !== 'function'
  ) {
    throw lie('the exported object is not a runnable tool definition');
  }

  return def as unknown as ToolDefinition;
}
