// `ace edit <path>`: open $EDITOR on the draft copy.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { invalidInput, withContext, type Io } from './index.js';

export async function cmdEdit(args: string[], as: string | undefined, io: Io): Promise<number> {
  const path = args[0];
  if (path === undefined) throw invalidInput('edit needs a path', 'Run ace edit <path>.');
  return withContext(as, async (ctx) => {
    const current = (await ctx.engine.read(ctx.principal, path)) ?? '';
    const tmp = join(tmpdir(), `ace-edit-${randomBytes(4).toString('hex')}-${basename(path)}`);
    await writeFile(tmp, current, 'utf8');
    try {
      const editor = (process.env['EDITOR'] ?? 'vi').split(/\s+/);
      const res = spawnSync(editor[0]!, [...editor.slice(1), tmp], { stdio: 'inherit' });
      if (res.error !== undefined || res.status !== 0) {
        throw invalidInput(
          `${editor[0]} exited without saving (${res.error?.message ?? `status ${res.status}`})`,
          'Set $EDITOR to an editor that blocks until the file is closed, then retry.',
        );
      }
      const edited = await readFile(tmp, 'utf8');
      if (edited === current) {
        io.out(`no changes to ${path}`);
        return 0;
      }
      await ctx.engine.write(ctx.principal, path, edited);
      io.out(`drafted ${path}`);
      return 0;
    } finally {
      await rm(tmp, { force: true });
    }
  });
}
