/**
 * Content reload: walk HEAD, compile every workspace's tools and
 * workflows into kinds, and report every problem as a collected LintError —
 * a broken file yields no kind but never aborts the load. The caller
 * (engine.ts) hands the returned set to `registry.replaceAll`.
 *
 * The tool-scope ceiling (`tool_scope_exceeds_workspace`): "a scope
 * the workspace may not grant" is read as membership in the OWNING
 * workspace's declared scope values — {read, write, admin} minus undefined.
 * A tool cannot demand an authority its workspace never mentions.
 */

import { boundaryFor, findBoundaries, type Boundary } from '../content/boundaries.js';
import type { WorkspaceContract } from '../content/frontmatter.js';
import type { ContentRepo } from '../content/git.js';
import { isWorkspaceMd } from '../content/lint.js';
import { EngineError, type LintError } from '../errors.js';
import { lintDelegationFile, parseDelegationFile, type Delegation } from './delegation-file.js';
import { extractToolManifest } from './static-extract.js';
import { compileTool } from './tool-compile.js';
import { parseWorkflowFile, type WorkflowFile } from './workflow-file.js';
import type { Kind } from './registry.js';

export const TOOL_REL = /^tools\/[^/]+\.ts$/;
export const WORKFLOW_REL = /^workflows\/[^/]+\.ya?ml$/;
export const DELEGATION_REL = /^delegations\/[^/]+\.ya?ml$/;

/** The scope values a workspace's contract may grant: read/write/admin,
 *  minus the undefined ones. */
export function workspaceGrantCeiling(contract: WorkspaceContract): ReadonlySet<string> {
  const ceiling = new Set<string>();
  if (contract.read !== undefined) ceiling.add(contract.read);
  if (contract.write !== undefined) ceiling.add(contract.write);
  ceiling.add(contract.admin);
  return ceiling;
}

export function toolScopeExceedsError(
  rel: string,
  scope: string,
  contract: WorkspaceContract,
): LintError {
  const ceiling = [...workspaceGrantCeiling(contract)].sort();
  return {
    code: 'tool_scope_exceeds_workspace',
    path: rel,
    message: `${rel} declares scope ${JSON.stringify(scope)}, which workspace ${JSON.stringify(contract.name)} may not grant (its declared scopes are: ${ceiling.join(', ')})`,
    hint: "Narrow the tool's scope to one of the workspace's read/write/admin scopes.",
  };
}

/** The path inside its owning boundary, or null when `rel` has no boundary. */
function relInBoundary(rel: string, boundary: Boundary | null): string | null {
  if (boundary === null || !rel.startsWith(boundary.dir + '/')) return null;
  return rel.slice(boundary.dir.length + 1);
}

/**
 * Compiles HEAD into the full kind set, plus the delegations that read
 * against it. Errors are collected per file; `tool_collision` is checked
 * across the whole set (sorted path order: the earlier file keeps a
 * contested URI, the later one gets the error).
 */
export async function loadKinds(
  repo: ContentRepo,
  opts: { cacheDir: string; toolModulePath: string },
): Promise<{ kinds: Kind[]; delegations: Delegation[]; errors: LintError[] }> {
  const errors: LintError[] = [];
  const head = await repo.headSha();
  const rels = (await repo.listFiles(head)).sort();

  const wsFiles = new Map<string, string>();
  for (const rel of rels) {
    if (!isWorkspaceMd(rel)) continue;
    const content = await repo.readAt(head, rel);
    if (content !== null) wsFiles.set(rel, content);
  }
  const { boundaries, errors: boundaryErrors } = findBoundaries(wsFiles);
  errors.push(...boundaryErrors);

  const kinds: Kind[] = [];
  const delegationRels: string[] = [];
  const claimed = new Map<string, string>(); // uri -> rel that claimed it
  const claim = (uri: string, rel: string): boolean => {
    const holder = claimed.get(uri);
    if (holder !== undefined) {
      errors.push({
        code: 'tool_collision',
        path: rel,
        message: `${rel} would register ${uri}, which ${holder} already claims`,
        hint: 'Rename one of the two; every kind URI is unique across the repo.',
      });
      return false;
    }
    claimed.set(uri, rel);
    return true;
  };

  for (const rel of rels) {
    const boundary = boundaryFor(rel, boundaries);
    const inWs = relInBoundary(rel, boundary);
    if (boundary === null || inWs === null) continue;

    if (DELEGATION_REL.test(inWs)) {
      delegationRels.push(rel);
      continue;
    }

    if (TOOL_REL.test(inWs)) {
      const source = (await repo.readAt(head, rel)) ?? '';
      const { manifest, errors: fileErrors } = extractToolManifest(rel, source);
      errors.push(...fileErrors);
      if (manifest === null || fileErrors.length > 0) continue;

      if (!workspaceGrantCeiling(boundary.contract).has(manifest.scope)) {
        errors.push(toolScopeExceedsError(rel, manifest.scope, boundary.contract));
        continue;
      }

      let tool: Awaited<ReturnType<typeof compileTool>>;
      try {
        tool = await compileTool(rel, source, opts);
      } catch (e) {
        if (e instanceof EngineError) {
          errors.push({ code: e.code, path: rel, message: e.message, hint: e.hint });
          continue;
        }
        throw e;
      }
      const uri = `${boundary.contract.name}://${manifest.name}`;
      if (!claim(uri, rel)) continue;
      kinds.push({
        type: 'route',
        uri,
        description: manifest.description,
        scope: [manifest.scope],
        tool,
      });
      continue;
    }

    if (WORKFLOW_REL.test(inWs)) {
      const content = (await repo.readAt(head, rel)) ?? '';
      const { workflow, errors: fileErrors } = parseWorkflowFile(rel, content);
      errors.push(...fileErrors);
      if (workflow === null) continue;
      const uri = `${boundary.contract.name}://${workflow.name}`;
      if (!claim(uri, rel)) continue;
      kinds.push({
        type: 'workflow',
        uri,
        description: workflow.description,
        scope: workflow.scope,
        workflow,
        ...(boundary.contract.models !== undefined ? { models: boundary.contract.models } : {}),
      });
    }
  }

  // Delegations read against the compiled workflows, so they load last.
  const workflows = new Map<string, WorkflowFile>();
  for (const kind of kinds) if (kind.type === 'workflow') workflows.set(kind.uri, kind.workflow);
  const delegations: Delegation[] = [];
  for (const rel of delegationRels) {
    const content = (await repo.readAt(head, rel)) ?? '';
    const { delegation, errors: fileErrors } = parseDelegationFile(rel, content);
    errors.push(...fileErrors);
    if (delegation === null) continue;
    const lintErrors = lintDelegationFile(delegation, { workflows });
    errors.push(...lintErrors);
    if (lintErrors.length === 0) delegations.push(delegation);
  }

  return { kinds, delegations, errors };
}
