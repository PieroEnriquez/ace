/**
 * WORKSPACE.md frontmatter. The YAML block between the leading
 * '---' fences is the workspace's access contract; everything below it is
 * prose for humans and AI.
 *
 * Unknown top-level keys are allowed and ignored (forward compatibility);
 * wrong TYPES on known keys are `invalid_frontmatter`. Every problem is
 * collected — the caller sees all of them at once, never one at a time.
 */

import { parse as parseYaml } from 'yaml';
import type { LintError } from '../errors.js';
import { parseModelsBlock, type ModelsBlock } from '../models/classes.js';

export interface ExtractionDecl {
  source: string;
  targets: string[];
  include?: string[];
  exclude?: string[];
}

export interface WorkspaceContract {
  name: string;
  description: string;
  admin: string;
  read?: string;
  write?: string;
  extractions?: ExtractionDecl[];
  /** Which models this workspace's workflows may run, and in what order of
   *  preference. Part of the contract: changing it takes the admin scope. */
  models?: ModelsBlock;
}

const MAX_DESCRIPTION_CHARS = 200;

/** Extracts the text between the leading '---' fences, or null when the file
 *  doesn't open with one. */
function frontmatterBlock(content: string): string | null {
  const lines = content.split('\n');
  const first = lines[0]?.trimEnd();
  if (first !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trimEnd();
    if (line === '---' || line === '...') return lines.slice(1, i).join('\n');
  }
  return null;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** Validates one `extractions:` entry, appending a LintError per problem.
 *  Returns the typed declaration only when the entry is wholly valid. */
function parseExtraction(
  rel: string,
  raw: unknown,
  index: number,
  errors: LintError[],
): ExtractionDecl | null {
  const at = `extractions[${index}]`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(invalid(rel, `${at} must be a mapping with source and targets`,
      'Write each extraction as { source: <connector>, targets: [<target>, ...] }.'));
    return null;
  }
  const entry = raw as Record<string, unknown>;
  let ok = true;
  if (typeof entry['source'] !== 'string') {
    errors.push(invalid(rel, `${at}.source must be a string naming a registered connector`,
      'Set source to the connector name, e.g. source: test-reports.'));
    ok = false;
  }
  if (!isStringArray(entry['targets'])) {
    errors.push(invalid(rel, `${at}.targets must be an array of strings`,
      'List the connector-specific target strings, e.g. targets: ["tickets:open"].'));
    ok = false;
  }
  if (entry['include'] !== undefined && !isStringArray(entry['include'])) {
    errors.push(invalid(rel, `${at}.include must be an array of strings when present`,
      'Use substring filters like include: ["release"], or omit the key.'));
    ok = false;
  }
  if (entry['exclude'] !== undefined && !isStringArray(entry['exclude'])) {
    errors.push(invalid(rel, `${at}.exclude must be an array of strings when present`,
      'Use substring filters like exclude: ["spam"], or omit the key.'));
    ok = false;
  }
  if (!ok) return null;
  const decl: ExtractionDecl = {
    source: entry['source'] as string,
    targets: entry['targets'] as string[],
  };
  if (entry['include'] !== undefined) decl.include = entry['include'] as string[];
  if (entry['exclude'] !== undefined) decl.exclude = entry['exclude'] as string[];
  return decl;
}

function invalid(path: string, message: string, hint: string): LintError {
  return { code: 'invalid_frontmatter', path, message, hint };
}

/**
 * Parses and validates the frontmatter of one WORKSPACE.md. `rel` is the
 * repo-relative path ('<dir>/WORKSPACE.md'); the workspace name must equal
 * the LEAF of <dir>. Returns a contract iff no error was produced.
 */
export function parseWorkspaceMd(
  rel: string,
  content: string,
): { contract: WorkspaceContract | null; errors: LintError[] } {
  const errors: LintError[] = [];

  const block = frontmatterBlock(content);
  let doc: unknown;
  if (block !== null) {
    try {
      doc = parseYaml(block);
    } catch {
      doc = undefined;
    }
  }
  if (block === null || typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    errors.push({
      code: 'missing_frontmatter',
      path: rel,
      message: `${rel} has no valid YAML frontmatter block`,
      hint: 'Open the file with a ---/--- fenced YAML block declaring name, description, and admin.',
    });
    return { contract: null, errors };
  }
  const fm = doc as Record<string, unknown>;

  // name must equal the directory LEAF; a root-level WORKSPACE.md has no
  // directory to name, so it can never satisfy this rule.
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const segments = dir.split('/');
  const leaf = segments[segments.length - 1] ?? '';

  for (const key of ['name', 'description', 'admin'] as const) {
    if (typeof fm[key] !== 'string') {
      errors.push(invalid(rel, `${key} is required and must be a string`,
        `Add ${key}: <value> to the frontmatter.`));
    }
  }
  if (typeof fm['name'] === 'string' && fm['name'] !== leaf) {
    errors.push(invalid(
      rel,
      `name ${JSON.stringify(fm['name'])} must equal the directory name ${JSON.stringify(leaf)}`,
      'Rename the workspace directory or change name: to match it.',
    ));
  }
  if (typeof fm['description'] === 'string' && fm['description'].length > MAX_DESCRIPTION_CHARS) {
    errors.push(invalid(rel, `description is ${fm['description'].length} chars; max is ${MAX_DESCRIPTION_CHARS}`,
      'Trim the description to one line of at most 200 characters.'));
  }
  for (const key of ['read', 'write'] as const) {
    if (fm[key] !== undefined && typeof fm[key] !== 'string') {
      errors.push(invalid(rel, `${key} must be a string scope when present`,
        `Set ${key}: to a single scope name, or omit the key.`));
    }
  }

  let extractions: ExtractionDecl[] | undefined;
  if (fm['extractions'] !== undefined) {
    if (!Array.isArray(fm['extractions'])) {
      errors.push(invalid(rel, 'extractions must be an array when present',
        'Write extractions: as a YAML list of { source, targets } entries, or omit the key.'));
    } else {
      const parsed: ExtractionDecl[] = [];
      fm['extractions'].forEach((raw, i) => {
        const decl = parseExtraction(rel, raw, i, errors);
        if (decl !== null) parsed.push(decl);
      });
      extractions = parsed;
    }
  }

  let models: ModelsBlock | undefined;
  if (fm['models'] !== undefined) {
    const { block, problems } = parseModelsBlock(fm['models']);
    for (const problem of problems) {
      errors.push(invalid(rel, problem,
        'Write models: { approved: [<provider>:<id>, ...], classes: { <name>: { require?, prefer, binding } } }.'));
    }
    if (block !== null) models = block;
  }

  if (errors.length > 0) return { contract: null, errors };

  const contract: WorkspaceContract = {
    name: fm['name'] as string,
    description: fm['description'] as string,
    admin: fm['admin'] as string,
  };
  if (typeof fm['read'] === 'string') contract.read = fm['read'];
  if (typeof fm['write'] === 'string') contract.write = fm['write'];
  if (extractions !== undefined) contract.extractions = extractions;
  if (models !== undefined) contract.models = models;
  return { contract, errors };
}
