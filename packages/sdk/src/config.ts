/**
 * Every default the engine ships with, in one place. These are DEFAULTS —
 * the per-call and per-boot overrides (EngineOptions, step fields) still
 * win; nothing here is a limit an override cannot move, except the agent
 * turn cap, which is deliberately not overridable (SPEC §11).
 */

/** Default ask expiry when a workflow step names none (SPEC §11): 24h. */
export const DEFAULT_ASK_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** Default connector-sync interval (SPEC §13): 6h. 0 disables the timer. */
export const DEFAULT_SYNC_EVERY_MS = 6 * 60 * 60 * 1000;

/** Default expired-ask sweep interval (SPEC §11's janitor): 60s. */
export const DEFAULT_ASK_SWEEP_MS = 60_000;

/** Hard cap on model turns per agent step (SPEC §11, hosts.ts loop protocol). */
export const AGENT_TURN_CAP = 8;

/** Default port for the CLI's RPC surface. */
export const DEFAULT_RPC_PORT = 3111;
