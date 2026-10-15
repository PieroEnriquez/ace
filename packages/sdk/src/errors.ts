/**
 * Every engine error is { code, message, hint }: a stable machine-readable
 * code, a human sentence, and one line saying what to do about it.
 * Hints are part of the public contract — an AI integrator recovers from the
 * hint, not from a stack trace.
 */

export const ERROR_CODES = [
  // settle / lint
  'read_denied',
  'write_denied',
  'admin_denied',
  'admin_not_held',
  'missing_frontmatter',
  'invalid_frontmatter',
  'boundary_deleted',
  'not_text',
  'too_large',
  'generated_path',
  'unregistered_connector',
  'tool_filename',
  'tool_shape',
  'tool_literals',
  'tool_import',
  'tool_scope_exceeds_workspace',
  'tool_collision',
  'workflow_invalid',
  'workflow_template_unresolved',
  'workflow_name_mismatch',
  'workflow_scope_missing',
  'workflow_scope_not_held',
  'agent_tools_not_route',
  'model_literal',
  'model_class_unknown',
  'model_exceeds_workspace',
  'model_unknown',
  'model_unresolvable',
  'delegation_invalid',
  'delegation_not_yours',
  // engine
  'provider_not_configured',
  'unknown_kind',
  'scope_denied',
  'invalid_input',
  'invalid_principal',
  'client_not_allowlisted',
  'human_resume_only',
  'already_answered',
  'ask_expired',
  'fast_forward_required',
  'lint_failed',
  'host_missing',
  'connector_fetch_failed',
  'model_call_failed',
  'seed_invalid',
  'run_not_found',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** One lint finding. A settle collects EVERY finding before
 *  returning — no rule short-circuits. */
export interface LintError {
  code: ErrorCode;
  path: string;
  message: string;
  hint: string;
}

export class EngineError extends Error {
  readonly code: ErrorCode;
  readonly hint: string;

  constructor(code: ErrorCode, message: string, hint: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.hint = hint;
  }

  toJSON(): { code: ErrorCode; message: string; hint: string } {
    return { code: this.code, message: this.message, hint: this.hint };
  }
}
