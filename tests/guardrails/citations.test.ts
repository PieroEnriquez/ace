/**
 * Every repo-relative path cited in prose or comments exists (D15). A dead
 * citation is the first thing a stranger trusts, and they have nobody to
 * ask — so the set of dead citations is pinned at zero from the first
 * commit and may never grow.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const SCAN_DIRS = ['packages', 'tests', 'docs', 'seeds'];
const CITE = /(?:packages|tests|docs|seeds)\/[A-Za-z0-9_\-./]*[A-Za-z0-9_-]/g;

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === 'dist') return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return walk(path);
    return /\.(ts|md|ya?ml|json)$/.test(e.name) ? [path] : [];
  });
}

describe('citations', () => {
  it('every cited repo path exists', () => {
    const files = [
      ...SCAN_DIRS.flatMap((d) => walk(join(ROOT, d))),
      join(ROOT, 'README.md'),
      join(ROOT, 'AGENTS.md'),
    ].filter((f) => existsSync(f));

    const dead: string[] = [];
    for (const file of files) {
      for (const match of readFileSync(file, 'utf8').matchAll(CITE)) {
        const cited = match[0];
        if (cited.startsWith('packages/*')) continue; // glob, not a path
        if (!existsSync(join(ROOT, cited))) dead.push(`${file} cites ${cited}`);
      }
    }
    expect(dead).toEqual([]);
  });
});
