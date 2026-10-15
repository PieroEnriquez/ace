// `.env` prelude: the first import of main.ts, so the file is in process.env
// before any command reads it. Node's native loader; a variable already in
// the environment always wins over the file, so a real deployment can never
// be shadowed by a stray file. The file is looked up from THIS checkout
// upward, never from the content repo: keys belong to the host running the
// engine, not to the org being run.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let dir = dirname(fileURLToPath(import.meta.url));
for (;;) {
  const candidate = join(dir, '.env');
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    process.stderr.write(`loaded ${candidate}\n`);
    break;
  }
  const parent = dirname(dir);
  if (parent === dir) break;
  dir = parent;
}
