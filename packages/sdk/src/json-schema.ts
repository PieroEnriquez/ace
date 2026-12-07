/**
 * The JSON Schema subset the engine enforces on ask answers and agent
 * outputs: `type`, `properties` + `required`, `additionalProperties`
 * (true/false), `enum` and `const` (strict equality on scalars), `items`.
 * Nothing else is enforced, so nothing else is accepted: a workflow whose
 * schema leans on a keyword outside the subset is refused at settle
 * (`unenforcedKeywords`) instead of being half-checked at run time.
 */

const ENFORCED = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'const', 'items']);
const ANNOTATIONS = new Set(['title', 'description', 'default', 'examples', '$schema']);
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every place the schema says something the engine would not check, as
 *  `<path>: <what>` — empty when the schema is fully enforceable. */
export function unenforcedKeywords(schema: object, at = '$'): string[] {
  const s = schema as Record<string, unknown>;
  const found: string[] = [];
  for (const key of Object.keys(s)) {
    if (!ENFORCED.has(key) && !ANNOTATIONS.has(key)) found.push(`${at}: ${key}`);
  }
  if ('type' in s && !(typeof s['type'] === 'string' && TYPES.has(s['type']))) {
    found.push(`${at}: type ${JSON.stringify(s['type'])}`);
  }
  if ('additionalProperties' in s && typeof s['additionalProperties'] !== 'boolean') {
    found.push(`${at}: additionalProperties as a schema`);
  }
  if (isRecord(s['properties'])) {
    for (const [key, sub] of Object.entries(s['properties'])) {
      if (isRecord(sub)) found.push(...unenforcedKeywords(sub, `${at}.${key}`));
    }
  }
  if (isRecord(s['items'])) found.push(...unenforcedKeywords(s['items'], `${at}[]`));
  return found;
}

export function validateAgainstSchema(schema: object, value: unknown, at = '$'): string[] {
  const s = schema as Record<string, unknown>;
  const errors: string[] = [];

  const type = s['type'];
  if (typeof type === 'string') {
    const ok =
      type === 'object'
        ? isRecord(value)
        : type === 'array'
          ? Array.isArray(value)
          : type === 'string'
            ? typeof value === 'string'
            : type === 'number'
              ? typeof value === 'number'
              : type === 'integer'
                ? typeof value === 'number' && Number.isInteger(value)
                : type === 'boolean'
                  ? typeof value === 'boolean'
                  : type === 'null'
                    ? value === null
                    : true;
    if (!ok) {
      errors.push(`${at}: expected ${type}`);
      return errors;
    }
  }

  const allowed = s['enum'];
  if (Array.isArray(allowed) && !allowed.includes(value)) {
    errors.push(`${at}: must be one of ${JSON.stringify(allowed)}`);
  }
  if ('const' in s && value !== s['const']) {
    errors.push(`${at}: must be ${JSON.stringify(s['const'])}`);
  }

  if (isRecord(value)) {
    const required = Array.isArray(s['required']) ? (s['required'] as unknown[]) : [];
    for (const key of required) {
      if (typeof key === 'string' && !(key in value)) errors.push(`${at}.${key}: required`);
    }
    const props = isRecord(s['properties']) ? s['properties'] : {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in value && isRecord(sub)) {
        errors.push(...validateAgainstSchema(sub, value[key], `${at}.${key}`));
      }
    }
    if (s['additionalProperties'] === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`${at}.${key}: not a declared property`);
      }
    }
  }

  const items = s['items'];
  if (Array.isArray(value) && isRecord(items)) {
    value.forEach((v, i) => errors.push(...validateAgainstSchema(items, v, `${at}[${i}]`)));
  }

  return errors;
}

/**
 * The same schema in the closed form providers compile for native
 * structured output: every object lists its properties and admits no
 * others. Null when the schema cannot be said that way (an open object, an
 * untyped value, or — where the provider demands it — an optional
 * property); the caller then asks for JSON in the prompt instead.
 */
export function closedSchema(schema: object, opts: { optionalProperties: boolean }): object | null {
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['type', 'enum', 'const', 'description', 'title']) {
    if (key in s) out[key] = s[key];
  }
  // Strict compilers want a type on every node; an all-string enum has one.
  if (!('type' in s) && Array.isArray(s['enum']) && s['enum'].every((v) => typeof v === 'string')) {
    out['type'] = 'string';
  }
  if (s['type'] === 'object') {
    if (!isRecord(s['properties']) || s['additionalProperties'] === true) return null;
    const required = Array.isArray(s['required']) ? (s['required'] as unknown[]) : [];
    const properties: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(s['properties'])) {
      if (!opts.optionalProperties && !required.includes(key)) return null;
      const closed = isRecord(sub) ? closedSchema(sub, opts) : null;
      if (closed === null) return null;
      properties[key] = closed;
    }
    return { ...out, properties, required, additionalProperties: false };
  }
  if (s['type'] === 'array') {
    const items = isRecord(s['items']) ? closedSchema(s['items'], opts) : null;
    return items === null ? null : { ...out, items };
  }
  return typeof s['type'] === 'string' || 'enum' in s || 'const' in s ? out : null;
}
