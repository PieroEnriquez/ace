/**
 * The whole socket: the four interfaces an embedding app
 * implements, plus optional connectors. FROZEN CONTRACTS — every
 * module in every package builds against these shapes; changing them is a
 * design decision, not a refactor.
 *
 * One deliberate extension over the minimal RunStore (append/read/list/
 * put/get/park/consume): the engine must re-read a parked ask to validate
 * an answer (schema, answerScope, humanOnly, expiry), so the store exposes
 * `ask()` and `asks()`.
 */

import type { EffortLevel } from './providers.js';

export interface IdentityHost {
  /** Scopes for `user:<id>`. Unknown user → empty set, never a throw. */
  resolveScopes(userId: string): Promise<Set<string>>;
  isRevoked(userId: string): Promise<boolean>;
}

export interface ClientRowMethod {
  name: string;
  description: string;
}
export interface ClientRow {
  row: string;
  methods: ClientRowMethod[];
}
export interface CallCtx {
  runId: string;
  /** Formatted principal name of the run, e.g. `user:alice`. */
  principal: string;
  /** URI of the tool making the call, e.g. `qa://approve-release`. */
  tool: string;
}
export interface ClientsHost {
  /** Unlisted = nonexistent; never reflection. */
  describe(): ClientRow[];
  call(row: string, method: string, args: unknown, ctx: CallCtx): Promise<unknown>;
}

/** The transcript of one agent step, in the roles providers speak: what
 *  the step asked, what the model returned, what a tool answered. A tool
 *  result is never a user message — the model must be able to tell data it
 *  fetched from an instruction it was given. */
export type ModelMsg =
  | { role: 'user'; content: string }
  /** A turn exactly as complete() returned it, `replay` included. */
  | { role: 'assistant'; turn: ModelTurn }
  /** The result of the tool_call turn with the same callId: the tool's
   *  output as JSON, or `{ code, message, hint }` when isError. */
  | { role: 'tool'; callId: string; uri: string; content: string; isError: boolean };
export interface ModelToolDef {
  uri: string;
  description: string;
  inputSchema: object;
}
export interface ModelRequest {
  /** `<provider>:<id>`, resolved by the engine from the step's selector and
   *  the workspace's model classes. A provider the host cannot serve is
   *  `provider_not_configured`, never a substitution. */
  model: string;
  /** Already clamped to the levels the catalog says the model accepts. */
  effort?: EffortLevel;
  system: string;
  messages: ModelMsg[];
  tools?: ModelToolDef[];
  /** When set, the model must finish with an `output` turn matching it. */
  outputSchema?: object;
  /** The catalog says this model enforces a JSON schema natively. Use the
   *  provider's structured output when the schema can be expressed there;
   *  the engine validates the output either way. */
  structured?: boolean;
  /** 'none' on the step's last turn: answer now, a tool call will not run. */
  toolChoice?: 'none';
}
export interface ModelUsage {
  /** Everything the call read, cached or not. */
  inputTokens: number;
  /** Everything the call wrote, reasoning included. */
  outputTokens: number;
}
export interface ModelToolCall {
  uri: string;
  input: unknown;
  callId?: string;
}
/** One model turn: either tool calls the engine executes and feeds back,
 *  or the final output (validated against outputSchema by the engine). */
export type ModelTurn = (
  | ({ kind: 'tool_call'; more?: ModelToolCall[] } & ModelToolCall)
  | { kind: 'output'; output: unknown }
) & {
  /** What the call cost, when the provider says. Recorded on the run. */
  usage?: ModelUsage;
  /** The adapter's own copy of the provider's reply (reasoning blocks and
   *  all), handed back untouched in the next request so the model keeps its
   *  thread. The engine never reads it and never stores it. */
  replay?: unknown;
};
/**
 * THE LOOP PROTOCOL (what an adapter must speak — the engine drives it):
 *   1. The engine calls complete() with the step prompt as the first user
 *      message. Return a tool_call turn to use a tool, or an output turn to
 *      finish. A model that asks for several tools at once has the rest
 *      in `more`; the engine runs them in the order given.
 *   2. After a tool_call, the engine calls complete() again with your turn
 *      appended as an assistant message and one tool message per call,
 *      each carrying that call's callId (the engine names a call you did
 *      not). Tool errors come back the same way with isError set — feed
 *      them to the model; they are data, not exceptions.
 *   3. A step has a budget: turns (8 unless the workflow says otherwise)
 *      and, when the workflow sets one, tokens summed from `usage`. The
 *      last turn arrives with `toolChoice: 'none'` and a user message
 *      saying so; a tool call there fails the step.
 *   4. An output turn is validated against `outputSchema`; the FIRST
 *      mismatch is retried once (the validation errors arrive as one more
 *      user message), the second fails the step. Return the parsed object
 *      in `output`, never a JSON string.
 *   5. A reply the model did not finish (refused, truncated) is a thrown
 *      `model_call_failed` naming why — never an output turn.
 */
export interface ModelProvider {
  complete(req: ModelRequest): Promise<ModelTurn>;
}

export type RunStatus = 'running' | 'waiting' | 'done' | 'failed' | 'expired' | 'cancelled';
export type RunEventType =
  | 'run.started'
  | 'step.started'
  | 'step.output'
  | 'step.failed'
  | 'agent.model_resolved'
  | 'agent.model_call'
  | 'client.call'
  | 'tool.log'
  | 'ask.parked'
  | 'ask.answered'
  | 'ask.expired'
  | 'sync.applied'
  | 'run.finished';
export interface RunEvent {
  ts: string; // ISO
  type: RunEventType;
  data: Record<string, unknown>;
}
export interface RunSummary {
  runId: string;
  kind: string;
  status: RunStatus;
  principal: string;
  startedAt: string;
  finishedAt?: string;
  idempotencyKey?: string;
}
export interface RunFilter {
  status?: RunStatus;
  kind?: string;
  limit?: number;
}
export interface ParkedAsk {
  askId: string;
  runId: string;
  step: string;
  /** JSON Schema the answer must match, captured at park time. */
  schema: object;
  /** Scopes the answerer must hold. */
  answerScope: string[];
  humanOnly: boolean;
  expiresAt: string; // ISO
}
export type ConsumeResult = 'consumed' | 'already_answered' | 'expired';

export interface RunStore {
  append(runId: string, event: RunEvent): Promise<void>;
  read(runId: string): Promise<RunEvent[]>;
  list(filter?: RunFilter): Promise<RunSummary[]>;
  /** Create/refresh the run's summary row. */
  put(summary: RunSummary): Promise<void>;
  get(runId: string): Promise<RunSummary | null>;
  park(ask: ParkedAsk): Promise<void>;
  ask(askId: string): Promise<ParkedAsk | null>;
  asks(filter?: { runId?: string; pending?: boolean }): Promise<ParkedAsk[]>;
  /** Exactly-once: the first consume wins; later calls report why they lost. */
  consume(askId: string, answer: unknown): Promise<ConsumeResult>;
}

export interface ConnectorEntry {
  path: string;
  content: string;
  etag?: string;
}
export interface Connector {
  /** The name workspaces declare in `extractions:`, e.g. 'test-reports'. */
  source: string;
  description?: string;
  fetch(req: {
    target: string;
    etags?: Record<string, string>;
  }): Promise<{ entries: ConnectorEntry[] }>;
}

export interface Hosts {
  identity: IdentityHost;
  clients: ClientsHost;
  model: ModelProvider;
  runs: RunStore;
}

export interface EngineOptions {
  repoPath: string;
  hosts: Hosts;
  connectors?: Connector[];
  /** Sync interval; default 6h. 0 disables the timer (on-demand only). */
  syncEveryMs?: number;
  /** Default ask expiry; default 24h. */
  askDefaultExpiryMs?: number;
  /** Expired-ask sweep interval — the janitor that keeps `runs list` free
   *  of zombies; default 60s. 0 disables the timer (expiry
   *  still resolves on touch). */
  askSweepMs?: number;
}
