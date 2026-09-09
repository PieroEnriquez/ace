/**
 * Reads a tool's authority OFF THE SOURCE TEXT — never by executing it
 * (SPEC §7, D10, D19). A pragmatic token scan, deliberately conservative:
 * comments and string interiors are blanked first, then regex passes flag
 * imports and a depth-tracking walk extracts the defineTool literals.
 *
 * Documented limits of the scanner:
 *   - regex literals are not lexed — a regex containing a quote or `//` can
 *     over-blank the rest of its line (a false refusal, or a hidden import
 *     that the compile-time import wall still refuses — never a false grant);
 *   - escape sequences in extracted literals are kept raw (`\n` → `n`);
 *   - a backtick inside a template's ${ } terminates the template early;
 *   - quoted/computed object keys are not recognized as fields (refusal).
 * Better a false refusal than a false pass; compileTool's esbuild wall is
 * the backstop for anything this scan misses.
 */

import type { LintError } from '../errors.js';

export interface ToolManifest {
  name: string;
  description: string;
  scope: string;
  clients: string[];
}

const ALLOWED_IMPORTS = new Set(['zod', 'ace/tool']);
const BANNED_IDENTIFIERS = /\b(process|fs|fetch)\b/g;

interface StringToken {
  /** Index of the opening quote. */
  start: number;
  /** Index of the closing quote (or the last interior char if unterminated). */
  end: number;
  value: string;
  template: boolean;
  hasExpr: boolean;
}

/** Blanks comments and string interiors (quotes kept, newlines kept), and
 *  records every string literal keyed by its opening-quote index. */
function tokenize(source: string): { code: string; strings: Map<number, StringToken> } {
  const out = source.split('');
  const strings = new Map<number, StringToken>();
  const blank = (at: number): void => {
    if (out[at] !== '\n') out[at] = ' ';
  };
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') {
        blank(i);
        i++;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        blank(i);
        i++;
      }
      if (i < n) {
        blank(i);
        blank(i + 1);
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const template = ch === '`';
      const start = i;
      let value = '';
      let hasExpr = false;
      i++; // the opening quote stays visible in code
      while (i < n) {
        const c = source[i]!;
        if (c === '\\' && i + 1 < n) {
          value += source[i + 1]!;
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        if (c === ch) break;
        if (!template && c === '\n') break; // unterminated — stop leniently
        if (template && c === '$' && source[i + 1] === '{') hasExpr = true;
        value += c;
        blank(i);
        i++;
      }
      const terminated = i < n && source[i] === ch;
      const end = terminated ? i : i - 1;
      if (terminated) i++; // the closing quote stays visible too
      strings.set(start, { start, end, value, template, hasExpr });
      continue;
    }
    i++;
  }
  return { code: out.join(''), strings };
}

/** From an opening ( [ { at `start`, the index of its matching closer —
 *  safe on tokenized code, where string interiors carry no brackets. */
function matchBracket(code: string, start: number): number | null {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return null;
}

/** Keys of the object literal spanning objStart..objEnd, at nesting depth 1
 *  only — `scope:` inside a nested z.object({...}) never counts. Maps each
 *  key to the index of its value's first character; last occurrence wins,
 *  mirroring object-literal semantics. */
function topLevelKeys(code: string, objStart: number, objEnd: number): Map<string, number> {
  const keys = new Map<string, number>();
  let depth = 0;
  let i = objStart;
  while (i <= objEnd) {
    const ch = code[i]!;
    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth--;
      i++;
      continue;
    }
    if (depth === 1 && /[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j <= objEnd && /[A-Za-z0-9_$]/.test(code[j]!)) j++;
      const ident = code.slice(i, j);
      let k = j;
      while (k <= objEnd && /\s/.test(code[k]!)) k++;
      if (code[k] === ':') {
        k++;
        while (k <= objEnd && /\s/.test(code[k]!)) k++;
        keys.set(ident, k);
      }
      i = j;
      continue;
    }
    i++;
  }
  return keys;
}

/**
 * Extracts the manifest a tool file claims, collecting EVERY lint finding —
 * no rule short-circuits. The manifest is returned whenever all four fields
 * are extractable, even alongside errors (tool_import, tool_filename), so a
 * caller can report a complete picture; it is null when the shape or the
 * literals make the claim unreadable.
 */
export function extractToolManifest(
  rel: string,
  source: string,
): { manifest: ToolManifest | null; errors: LintError[] } {
  const errors: LintError[] = [];
  const importErr = (message: string): void => {
    errors.push({
      code: 'tool_import',
      path: rel,
      message: `${rel}: ${message}`,
      hint: "A tool may import only 'zod' and 'ace/tool'; reach everything else through ctx.",
    });
  };
  const shapeErr = (message: string): void => {
    errors.push({
      code: 'tool_shape',
      path: rel,
      message: `${rel}: ${message}`,
      hint: 'Export exactly one defineTool({...}) as the default export (SPEC §7).',
    });
  };
  const literalsErr = (message: string): void => {
    errors.push({
      code: 'tool_literals',
      path: rel,
      message: `${rel}: ${message}`,
      hint: 'Inline name/description/scope/clients as plain literals; no variables (SPEC §7).',
    });
  };

  const { code, strings } = tokenize(source);

  // --- the import wall, statically ---
  for (const m of code.matchAll(/\b(?:from|import)\s*(['"])/g)) {
    const quoteAt = m.index! + m[0].length - 1;
    const spec = strings.get(quoteAt)?.value ?? '';
    if (!ALLOWED_IMPORTS.has(spec)) {
      importErr(`import of ${JSON.stringify(spec)} is not allowed`);
    }
  }
  const flagEach = (re: RegExp, message: string): void => {
    const count = code.match(re)?.length ?? 0;
    for (let k = 0; k < count; k++) importErr(message);
  };
  flagEach(/\bimport\s*\(/g, 'dynamic import() is not allowed');
  flagEach(/\bimport\s*\./g, 'import.meta is not allowed');
  flagEach(/\brequire\s*\(/g, 'require() is not allowed');
  for (const m of code.matchAll(BANNED_IDENTIFIERS)) {
    importErr(`the ${m[1]!} identifier is not allowed`);
  }

  // --- exactly one defineTool call, and it is the default export ---
  const calls = [...code.matchAll(/\bdefineTool\s*\(/g)];
  const exported = /\bexport\s+default\s+defineTool\s*\(/.exec(code);
  if (calls.length !== 1 || exported === null) {
    shapeErr(
      calls.length === 0
        ? 'no defineTool({...}) call found'
        : calls.length > 1
          ? `found ${calls.length} defineTool calls; a tool file has exactly one`
          : 'the defineTool call must be the default export',
    );
    return { manifest: null, errors };
  }

  const openParen = exported.index + exported[0].length - 1;
  let objStart = openParen + 1;
  while (objStart < code.length && /\s/.test(code[objStart]!)) objStart++;
  if (code[objStart] !== '{') {
    shapeErr('defineTool must be called with an object literal');
    return { manifest: null, errors };
  }
  const objEnd = matchBracket(code, objStart);
  if (objEnd === null) {
    shapeErr('unbalanced brackets in the defineTool argument');
    return { manifest: null, errors };
  }
  const keys = topLevelKeys(code, objStart, objEnd);

  // --- the authority fields must be plain literals ---
  const readString = (field: string): string | null => {
    const at = keys.get(field);
    if (at === undefined) {
      shapeErr(`the defineTool object lacks a ${field}: field`);
      return null;
    }
    const tok = strings.get(at);
    if (tok === undefined) {
      literalsErr(`${field} must be a plain string literal`);
      return null;
    }
    if (tok.template && tok.hasExpr) {
      literalsErr(`${field} is a template literal with \${ } — not a literal`);
      return null;
    }
    return tok.value;
  };

  const readClients = (): string[] | null => {
    const at = keys.get('clients');
    if (at === undefined) {
      shapeErr('the defineTool object lacks a clients: field');
      return null;
    }
    if (code[at] !== '[') {
      literalsErr('clients must be an array of string literals');
      return null;
    }
    const close = matchBracket(code, at);
    if (close === null) {
      shapeErr('unbalanced brackets in clients:');
      return null;
    }
    const items: string[] = [];
    let i = at + 1;
    while (i < close) {
      const ch = code[i]!;
      if (/[\s,]/.test(ch)) {
        i++;
        continue;
      }
      const tok = strings.get(i);
      if (tok === undefined || (tok.template && tok.hasExpr)) {
        literalsErr('clients must be an array of string literals');
        return null;
      }
      items.push(tok.value);
      i = tok.end + 1;
    }
    return items;
  };

  const name = readString('name');
  const description = readString('description');
  const scope = readString('scope');
  const clients = readClients();

  if (name !== null) {
    const stem = (rel.split('/').pop() ?? rel).replace(/\.ts$/, '');
    if (name !== stem) {
      errors.push({
        code: 'tool_filename',
        path: rel,
        message: `${rel}: tool name ${JSON.stringify(name)} must equal the filename stem ${JSON.stringify(stem)}`,
        hint: 'Rename the file or the tool so they match.',
      });
    }
  }

  const manifest: ToolManifest | null =
    name !== null && description !== null && scope !== null && clients !== null
      ? { name, description, scope, clients }
      : null;
  return { manifest, errors };
}
