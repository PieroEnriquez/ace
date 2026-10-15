// `ace models`: every workspace's model classes and what each resolves to
// today. `ace models refresh`: pull the providers' lists into the host
// catalog and print every resolution the update moved — a catalog change
// is never allowed to change what runs without saying so.

import { invalidInput, withContext, type Io } from './index.js';

export async function cmdModels(
  args: readonly string[],
  as: string | undefined,
  io: Io,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const sub = args[0];
  if (sub !== undefined && sub !== 'refresh') {
    throw invalidInput(`unknown models subcommand ${JSON.stringify(sub)}`, 'Use `ace models` or `ace models refresh`.');
  }
  return withContext(as, async (ctx) => {
    if (sub === 'refresh') {
      const key = env['ANTHROPIC_API_KEY'];
      const result = await ctx.engine.refreshCatalog(
        key !== undefined && key !== '' ? { anthropicApiKey: key } : {},
      );
      io.out(`catalog refreshed ${result.catalog.at}: ${result.catalog.entries} entries`);
      for (const p of result.skipped) {
        io.out(`  ${p} not fetched (no ${p === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENROUTER_API_KEY'}); its entries kept as they were`);
      }
      if (result.changes.length === 0) {
        io.out('no class resolves differently');
        return 0;
      }
      io.out(`${result.changes.length} class${result.changes.length === 1 ? '' : 'es'} now resolve${result.changes.length === 1 ? 's' : ''} differently:`);
      for (const c of result.changes) {
        io.out(`  ${c.workspace} ${c.class}: ${c.before ?? '(unresolvable)'} -> ${c.after ?? '(unresolvable)'}`);
      }
      return 0;
    }

    const report = await ctx.engine.models();
    io.out(`catalog: ${report.catalog.entries} entries, ${report.catalog.origin === 'seed' ? 'seed snapshot of' : 'refreshed'} ${report.catalog.at}`);
    if (report.workspaces.length === 0) {
      io.out('no workspace declares models');
      return 0;
    }
    for (const ws of report.workspaces) {
      io.out(`${ws.name}: approved ${ws.approved.join(', ') || '(none)'}`);
      for (const c of ws.classes) {
        io.out(c.model !== null ? `  ${c.name} -> ${c.model}` : `  ${c.name} -> unresolvable: ${c.error ?? ''}`);
      }
    }
    return 0;
  });
}
