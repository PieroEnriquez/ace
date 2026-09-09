import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertRunStoreConformance } from '../src/conformance.js';
import { FileRunStore } from '../src/adapters/runstore-files.js';

// The reference store passes the same conformance check we hand to host
// authors — the check is only trustworthy if our own implementation obeys it.
describe('FileRunStore conformance', () => {
  let dir: string;
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('passes assertRunStoreConformance, including reopen persistence', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ace-conformance-'));
    await expect(
      assertRunStoreConformance(() => new FileRunStore(dir), {
        reopen: () => new FileRunStore(dir),
      }),
    ).resolves.toBeUndefined();
  });
});
