/**
 * The `${{ }}` template resolver (SPEC §8). Plain substitution only:
 * `inputs.*`, `steps.<name>.output.*`, `steps.<name>.answer.*`. No
 * operators, no conditionals, no functions — a ref is a dotted path or it
 * is nothing.
 */

import { EngineError } from '../errors.js';

export interface TemplateBag {
  inputs: Record<string, unknown>;
  steps: Record<string, { output?: unknown; answer?: unknown }>;
}

const REF = /\$\{\{([^}]*)\}\}/g;
const WHOLE_REF = /^\$\{\{([^}]*)\}\}$/;
/** A ref is dotted identifier segments — anything else (spaces, operators,
 *  brackets) is not a ref at all. */
const REF_PATH = /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;

/** Every `${{ … }}` occurrence in `text`, inner content trimmed, in order.
 *  No validation — invalid refs come back too, for the lint to name. */
export function findRefs(text: string): string[] {
  const refs: string[] = [];
  for (const match of text.matchAll(REF)) refs.push(match[1]!.trim());
  return refs;
}

/** Walks a dotted path over the bag. `undefined` anywhere means unresolved. */
function resolve(ref: string, bag: TemplateBag): unknown {
  let current: unknown = { inputs: bag.inputs, steps: bag.steps };
  for (const segment of ref.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function resolveOrThrow(ref: string, bag: TemplateBag): unknown {
  const value = resolve(ref, bag);
  if (value === undefined) {
    throw new EngineError(
      'workflow_template_unresolved',
      `\${{ ${ref} }} resolved to nothing`,
      'Point the reference at a declared input or a completed step output/answer.',
    );
  }
  return value;
}

/**
 * Substitutes refs throughout a value. A string that is EXACTLY one
 * `${{ ref }}` resolves to the referenced value (any type); a string with
 * embedded refs interpolates via String(...); objects and arrays recurse.
 * A ref resolving to undefined throws `workflow_template_unresolved` —
 * the settle lint should have caught it.
 */
export function substitute(value: unknown, bag: TemplateBag): unknown {
  if (typeof value === 'string') {
    const whole = WHOLE_REF.exec(value);
    if (whole !== null) return resolveOrThrow(whole[1]!.trim(), bag);
    return value.replace(REF, (_, inner: string) => String(resolveOrThrow(inner.trim(), bag)));
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, bag));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = substitute(item, bag);
    return out;
  }
  return value;
}

/**
 * Grammar check for one ref against the workflow's declarations:
 *   inputs.<name>[.…]
 *   steps.<step>.output[.…]   — route and agent steps
 *   steps.<step>.answer[.…]   — ask steps
 */
export function refIsValid(
  ref: string,
  inputs: Set<string>,
  steps: Map<string, 'route' | 'agent' | 'ask'>,
): boolean {
  if (!REF_PATH.test(ref)) return false;
  const segments = ref.split('.');
  if (segments[0] === 'inputs') {
    return segments.length >= 2 && inputs.has(segments[1]!);
  }
  if (segments[0] === 'steps') {
    if (segments.length < 3) return false;
    const kind = steps.get(segments[1]!);
    if (kind === undefined) return false;
    if (segments[2] === 'output') return kind === 'route' || kind === 'agent';
    if (segments[2] === 'answer') return kind === 'ask';
    return false;
  }
  return false;
}
