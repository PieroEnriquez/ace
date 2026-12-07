/**
 * Delegation files: `<workspace>/delegations/<user>.yaml`. A person's
 * standing, written answer to "may a machine wearing my name answer this
 * human-only ask for me?" — for named asks, until a date.
 *
 * A delegation moves nothing but the surface check: the machine still
 * answers AS the person, on the scopes the person holds live at that
 * moment, and only for the asks the file names. It never reaches a
 * `system:` principal (the non-user check runs first and knows nothing of
 * delegations), never another person, never settle. The file is settled
 * under the same gate as everything else, so granting and revoking are
 * diffs with the grantor's name on them; whoever settles it must BE the
 * grantor (`delegation_not_yours`), the way nobody can mint a lock they
 * could not open.
 */

import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { LintError } from '../errors.js';
import type { WorkflowFile } from './workflow-file.js';

export interface Delegation {
  /** Repo-relative path; recorded on every answer made under it. */
  path: string;
  /** The user id (the leaf of `user:<id>`). */
  from: string;
  untilMs: number;
  asks: { kind: string; step: string }[];
}

export interface DelegationLintCtx {
  /** Formatted settler principal; absent at reload, where the gate already ran. */
  settler?: string;
  /** Set when the settling surface declared itself a machine. */
  via?: 'machine';
  /** Workflow kinds by URI, existing and staged. */
  workflows: ReadonlyMap<string, WorkflowFile>;
  /** The clock at settle; absent at reload, where an expired file is merely inert. */
  nowMs?: number;
}

const fileSchema = z.strictObject({
  from: z.string().regex(/^[a-z0-9-]{1,64}$/, 'from must be a user id'),
  until: z.string(),
  asks: z.array(z.strictObject({ kind: z.string(), step: z.string() })).min(1),
});

function invalid(path: string, message: string, hint: string): LintError {
  return { code: 'delegation_invalid', path, message, hint };
}

/** `qa/delegations/alice.yaml` → `{ workspace: 'qa', stem: 'alice' }`. */
function nameParts(rel: string): { workspace: string; stem: string } {
  const parts = rel.split('/');
  const stem = parts[parts.length - 1]!.replace(/\.ya?ml$/, '');
  const workspace = parts[parts.length - 3] ?? '';
  return { workspace, stem };
}

export function parseDelegationFile(
  rel: string,
  content: string,
): { delegation: Delegation | null; errors: LintError[] } {
  let raw: unknown;
  try {
    raw = parseYaml(content);
  } catch (e) {
    return {
      delegation: null,
      errors: [invalid(rel, `not valid YAML: ${e instanceof Error ? e.message : String(e)}`, 'Fix the YAML syntax.')],
    };
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      delegation: null,
      errors: parsed.error.issues.map((issue) =>
        invalid(
          rel,
          `${issue.path.map(String).join('.') || 'file'}: ${issue.message}`,
          'A delegation is exactly: from (user id), until (ISO instant), asks (list of { kind, step }).',
        ),
      ),
    };
  }
  const errors: LintError[] = [];
  const { workspace, stem } = nameParts(rel);
  if (parsed.data.from !== stem) {
    errors.push(
      invalid(rel, `from is ${JSON.stringify(parsed.data.from)} but the file is ${stem}.yaml`,
        'Name the file after the user it delegates for: delegations/<user>.yaml.'),
    );
  }
  const untilMs = Date.parse(parsed.data.until);
  if (Number.isNaN(untilMs)) {
    errors.push(invalid(rel, `until is not an ISO instant: ${JSON.stringify(parsed.data.until)}`,
      'Write an absolute instant in ISO 8601 with a zone, e.g. <year>-06-01T00:00:00Z.'));
  }
  for (const ask of parsed.data.asks) {
    const sep = ask.kind.indexOf('://');
    if (sep === -1 || ask.kind.slice(0, sep) !== workspace) {
      errors.push(invalid(rel, `asks names ${ask.kind}, which is not a kind of workspace ${JSON.stringify(workspace)}`,
        `A delegation covers asks in its own workspace only; name ${workspace}://<workflow>.`));
    }
  }
  if (errors.length > 0) return { delegation: null, errors };
  return {
    delegation: { path: rel, from: parsed.data.from, untilMs, asks: parsed.data.asks },
    errors,
  };
}

/** The settle-time (and reload-time) rules that need more than the file. */
export function lintDelegationFile(d: Delegation, ctx: DelegationLintCtx): LintError[] {
  const errors: LintError[] = [];
  if (ctx.settler !== undefined && ctx.settler !== `user:${d.from}`) {
    errors.push({
      code: 'delegation_not_yours',
      path: d.path,
      message: `${d.path} delegates for user:${d.from}, but ${ctx.settler} is settling it`,
      hint: 'Only the person named in `from` can settle their own delegation.',
    });
  }
  // The person, not a machine wearing the person: otherwise the agent
  // refused at the ask would simply write itself the file.
  if (ctx.via === 'machine') {
    errors.push({
      code: 'delegation_not_yours',
      path: d.path,
      message: `${d.path} is being settled through a machine surface wearing ${ctx.settler ?? `user:${d.from}`}`,
      hint: 'Settle a delegation from a surface a person operates (CLI, chat); an agent cannot hand itself an ask.',
    });
  }
  if (ctx.nowMs !== undefined && d.untilMs <= ctx.nowMs) {
    errors.push(invalid(d.path, `until ${new Date(d.untilMs).toISOString()} has already passed`,
      'Set until to a future instant, or delete the file to revoke.'));
  }
  for (const ask of d.asks) {
    const wf = ctx.workflows.get(ask.kind);
    if (wf === undefined) {
      errors.push(invalid(d.path, `asks names ${ask.kind}, which is not a settled workflow`,
        'Name a workflow that exists in this workspace (settle it first, or in the same settle).'));
      continue;
    }
    const step = wf.steps.find((s) => s.name === ask.step);
    if (step === undefined || step.kind !== 'ask' || !step.humanOnly) {
      errors.push(invalid(d.path, `step ${JSON.stringify(ask.step)} of ${ask.kind} is not a human-only ask`,
        'Name an ask step with humanOnly: true; any other step needs no delegation.'));
    }
  }
  return errors;
}
