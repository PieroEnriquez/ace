// `ace diff`: render the draft as a hand-rolled unified-ish line diff.

import { ContentRepo, DraftStore, type DraftEntry } from '@ace-ai/sdk';
import { withContext, type Io } from './index.js';

interface DiffOp {
  tag: ' ' | '-' | '+';
  line: string;
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// LCS on lines, whole-middle replace past 250k cell comparisons.
function diffOps(a: string[], b: string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: DiffOp[] = a.slice(0, start).map((line) => ({ tag: ' ' as const, line }));

  if (midA.length * midB.length > 250_000) {
    // Too big for the DP table: whole-middle replace, still a valid diff.
    ops.push(...midA.map((line) => ({ tag: '-' as const, line })));
    ops.push(...midB.map((line) => ({ tag: '+' as const, line })));
  } else {
    const n = midA.length;
    const m = midB.length;
    const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i]![j] =
          midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ tag: ' ', line: midA[i]! });
        i++;
        j++;
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
        ops.push({ tag: '-', line: midA[i]! });
        i++;
      } else {
        ops.push({ tag: '+', line: midB[j]! });
        j++;
      }
    }
    for (; i < n; i++) ops.push({ tag: '-', line: midA[i]! });
    for (; j < m; j++) ops.push({ tag: '+', line: midB[j]! });
  }

  ops.push(...a.slice(endA).map((line) => ({ tag: ' ' as const, line })));
  return ops;
}

// One block per drafted file: headers, conflict marker when conflicted, tagged lines.
export function renderDiff(
  rel: string,
  shared: string | null,
  entry: Pick<DraftEntry, 'content' | 'conflicted'>,
): string {
  const lines: string[] = [
    `--- ${shared === null ? '/dev/null' : `a/${rel}`}`,
    `+++ ${entry.content === null ? '/dev/null' : `b/${rel}`}`,
  ];
  if (entry.conflicted === true) {
    lines.push(`!! ${rel} is conflicted — resolve the merge markers, then settle`);
  }
  const before = shared === null ? [] : splitLines(shared);
  const after = entry.content === null ? [] : splitLines(entry.content);
  for (const op of diffOps(before, after)) lines.push(`${op.tag}${op.line}`);
  return lines.join('\n');
}

export async function cmdDiff(as: string | undefined, io: Io): Promise<number> {
  return withContext(as, async (ctx) => {
    const entries = await new DraftStore(ctx.repoPath).load(ctx.principal);
    if (entries.size === 0) {
      io.out(`draft is empty for ${ctx.principal}`);
      return 0;
    }
    const repo = await ContentRepo.open(ctx.repoPath);
    const head = await repo.headSha();
    for (const rel of [...entries.keys()].sort()) {
      const entry = entries.get(rel)!;
      io.out(renderDiff(rel, await repo.readAt(head, rel), entry));
    }
    return 0;
  });
}
