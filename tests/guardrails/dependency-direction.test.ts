/**
 * The boundary is real only if crossing it is a build failure. Two
 * levels are enforced, both discovered by walking the trees instead of
 * being handed a file list:
 *
 *   packages:  cli → sdk                     (nothing depends back)
 *   inside sdk/src:
 *     content/  → src-root files + content/
 *     runtime/  → src-root files + content/ + runtime/
 *     adapters/ → src-root files + adapters/   (never content/ or runtime/)
 *     src-root  → src-root, except engine.ts and index.ts which may import
 *                 everything (they are the assembly points)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const ALLOWED_PACKAGES: Record<string, readonly string[]> = {
  sdk: [],
  cli: ['sdk'],
};

const SDK_SRC = join(ROOT, 'packages', 'sdk', 'src');
type Zone = 'root' | 'models' | 'content' | 'runtime' | 'adapters';
const ALLOWED_ZONES: Record<Zone, readonly Zone[]> = {
  root: ['root'],
  models: ['root', 'models'],
  content: ['root', 'models', 'content'],
  runtime: ['root', 'models', 'content', 'runtime'],
  adapters: ['root', 'models', 'adapters'],
};
const ASSEMBLY_POINTS = new Set(['engine.ts', 'index.ts']); // may import everything

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

function zoneOf(file: string): Zone {
  const dir = dirname(file);
  if (dir === SDK_SRC) return 'root';
  const sub = basename(dir);
  if (sub === 'models' || sub === 'content' || sub === 'runtime' || sub === 'adapters') return sub;
  throw new Error(`unexpected sdk/src subdirectory for ${file} — extend the zone map`);
}

describe('dependency direction between packages', () => {
  const packages = readdirSync(join(ROOT, 'packages'));

  it('covers every package (a new package must join the edge set)', () => {
    expect(new Set(packages)).toEqual(new Set(Object.keys(ALLOWED_PACKAGES)));
  });

  for (const pkg of Object.keys(ALLOWED_PACKAGES)) {
    it(`${pkg} imports only [${ALLOWED_PACKAGES[pkg]!.join(', ')}]`, () => {
      const violations: string[] = [];

      for (const file of walk(join(ROOT, 'packages', pkg, 'src'))) {
        const source = readFileSync(file, 'utf8');
        for (const match of source.matchAll(/from\s+['"]@ace\/([a-z-]+)['"]/g)) {
          if (!ALLOWED_PACKAGES[pkg]!.includes(match[1]!)) {
            violations.push(`${file} imports ${match[1]}`);
          }
        }
      }

      const manifest = JSON.parse(
        readFileSync(join(ROOT, 'packages', pkg, 'package.json'), 'utf8'),
      ) as { dependencies?: Record<string, string> };
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        if (!dep.startsWith('@ace-ai/')) continue;
        const target = dep.slice('@ace-ai/'.length);
        if (!ALLOWED_PACKAGES[pkg]!.includes(target)) {
          violations.push(`package.json depends on ${target}`);
        }
      }

      expect(violations).toEqual([]);
    });
  }
});

describe('dependency direction inside packages/sdk/src', () => {
  const files = walk(SDK_SRC);

  it('walks a non-trivial tree (the sweep must not silently go blind)', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  for (const file of files) {
    const zone = zoneOf(file);
    const rel = file.slice(SDK_SRC.length + 1);
    if (zone === 'root' && ASSEMBLY_POINTS.has(rel)) continue;

    it(`${rel} (${zone}) imports only [${ALLOWED_ZONES[zone].join(', ')}]`, () => {
      const violations: string[] = [];
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const target = resolve(dirname(file), match[1]!).replace(/\.js$/, '.ts');
        const targetZone = zoneOf(target);
        if (!ALLOWED_ZONES[zone].includes(targetZone)) {
          violations.push(`${rel} imports ${target.slice(SDK_SRC.length + 1)} (${targetZone})`);
        }
      }
      expect(violations).toEqual([]);
    });
  }
});
