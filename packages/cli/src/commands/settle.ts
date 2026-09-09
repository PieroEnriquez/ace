// `ace settle -m <msg> [ws..]`: settle the draft; no args = every drafted workspace.

import { ContentRepo, DraftStore, boundaryFor } from '@ace-ai/sdk';
import {
  formatEngineError,
  invalidInput,
  loadBoundaries,
  printLintErrors,
  takeValue,
  withContext,
  type Io,
} from './index.js';

export async function cmdSettle(args: string[], as: string | undefined, io: Io): Promise<number> {
  const { rest, value: message } = takeValue(args, '-m');
  if (message === undefined) {
    throw invalidInput('settle needs -m <message>', 'Say what this settle is about, in one line.');
  }
  return withContext(as, async (ctx) => {
    let workspaces = rest;
    if (workspaces.length === 0) {
      const entries = await new DraftStore(ctx.repoPath).load(ctx.principal);
      if (entries.size === 0) {
        io.out(`draft is empty for ${ctx.principal} — nothing to settle`);
        return 0;
      }
      const repo = await ContentRepo.open(ctx.repoPath);
      const boundaries = await loadBoundaries(repo);
      workspaces = [
        ...new Set(
          [...entries.keys()].map(
            (rel) => boundaryFor(rel, boundaries)?.contract.name ?? rel.split('/')[0]!,
          ),
        ),
      ];
    }
    const result = await ctx.engine.settle({
      principal: ctx.principal,
      workspaces,
      message,
    });
    if (result.ok) {
      if (result.committed.length === 0) {
        io.out(`nothing drafted in [${workspaces.join(', ')}] — no commit made`);
        return 0;
      }
      io.out(`settled → ${result.sha}`);
      for (const rel of result.committed) io.out(`  ${rel}`);
      return 0;
    }
    if (result.code === 'lint_failed') {
      printLintErrors(result.errors, io);
      return 1;
    }
    io.err(
      formatEngineError({
        code: 'fast_forward_required',
        message: `shared content moved (head is now ${result.sha}); the draft was reconciled`,
        hint: 'Run ace diff, resolve any conflict markers, then settle again.',
      }),
    );
    return 1;
  });
}
