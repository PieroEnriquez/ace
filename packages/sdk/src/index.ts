// The one public barrel: everything an embedding app may touch.

export { EngineError, ERROR_CODES, type ErrorCode, type LintError } from './errors.js';
export {
  parsePrincipal,
  formatPrincipal,
  actedBy,
  type Surface,
  isUser,
  SYSTEM_SYNC,
  SYSTEM_CRON,
  type Principal,
} from './principal.js';
export { intersect, intersectAll, meets, EMPTY_SCOPES, type ScopeSet } from './scopes.js';
export {
  DEFAULT_ASK_EXPIRY_MS,
  DEFAULT_SYNC_EVERY_MS,
  DEFAULT_ASK_SWEEP_MS,
  AGENT_TURN_CAP,
  DEFAULT_RPC_PORT,
} from './config.js';
export type {
  IdentityHost,
  ClientsHost,
  ClientRow,
  ClientRowMethod,
  CallCtx,
  ModelProvider,
  ModelRequest,
  ModelMsg,
  ModelToolDef,
  ModelTurn,
  RunStore,
  RunStatus,
  RunEvent,
  RunEventType,
  RunSummary,
  RunFilter,
  ParkedAsk,
  ConsumeResult,
  Connector,
  ConnectorEntry,
  Hosts,
  EngineOptions,
} from './hosts.js';
export { assertRunStoreConformance, type ConformanceOptions } from './conformance.js';

export { stateRoot, generatedRoot, draftsDir, isGeneratedPath } from './content/paths.js';
export { ContentRepo, type CommitInput } from './content/git.js';
export {
  parseWorkspaceMd,
  type WorkspaceContract,
  type ExtractionDecl,
} from './content/frontmatter.js';
export {
  findBoundaries,
  boundaryFor,
  boundaryByName,
  type Boundary,
} from './content/boundaries.js';
export { checkContent, MAX_FILE_BYTES } from './content/content-rules.js';
export { DraftStore, type DraftEntry } from './content/draft.js';
export { Overlay } from './content/overlay.js';
export { lintSettle, isWorkspaceMd, type StagedFile, type LintCtx } from './content/lint.js';
export {
  settle,
  type SettleInput,
  type SettleDeps,
  type SettleResult,
} from './content/settle.js';

export {
  parseWorkflowFile,
  lintWorkflowFile,
  type WorkflowFile,
  type WorkflowStep,
  type WorkflowLintCtx,
} from './runtime/workflow-file.js';
export { findRefs, substitute, refIsValid, type TemplateBag } from './runtime/template.js';
export { defineTool, type ToolDefinition, type ToolCtx } from './runtime/tool-runtime.js';
export { extractToolManifest, type ToolManifest } from './runtime/static-extract.js';
export { compileTool, type CompileOpts } from './runtime/tool-compile.js';
export type { LoadedTool } from './runtime/tool-process.js';
export { KindRegistry, type Kind } from './runtime/registry.js';
export {
  Runner,
  type RunnerDeps,
  type DispatchResult,
  type ResumeOptions,
  type InboxAsk,
} from './runtime/runner.js';
export { loadKinds } from './runtime/reload.js';
export {
  parseDelegationFile,
  lintDelegationFile,
  type Delegation,
  type DelegationLintCtx,
} from './runtime/delegation-file.js';
export { Scheduler } from './runtime/scheduler.js';
export { runSync } from './runtime/sync.js';
export { applySeed } from './runtime/seeds.js';
export { Engine, type DraftFile, type ModelsReport, type RefreshCatalogResult } from './engine.js';

export {
  EFFORT_LEVELS,
  PROVIDERS,
  splitModelId,
  type EffortLevel,
  type Provider,
} from './providers.js';
export {
  seedCatalog,
  loadCatalog,
  saveCatalog,
  fetchAnthropicModels,
  fetchOpenRouterModels,
  openRouterTwin,
  mergeCatalog,
  type Catalog,
  type CatalogEntry,
  type FetchLike,
} from './models/catalog.js';
export {
  parseModelsBlock,
  parseModelSelector,
  parseContextFloor,
  resolveClass,
  resolveSelector,
  clampEffort,
  diffResolutions,
  PREFER_KEYS,
  type ModelsBlock,
  type ModelClass,
  type ModelRequire,
  type ModelSelector,
  type PreferKey,
  type ResolvedModel,
  type ResolutionChange,
} from './models/classes.js';

export {
  FileIdentityHost,
  writeUsersFile,
  USERS_FILE,
  type SeedUser,
} from './adapters/identity-file.js';
export {
  makeClientsHost,
  type ClientRows,
  type ClientRowImpl,
  type ClientMethodImpl,
} from './adapters/clients.js';
export {
  AnthropicModel,
  toolNameMap,
  jsonOnlySuffix,
  textToOutput,
  stripProvider,
  type AnthropicModelOptions,
} from './adapters/model-anthropic.js';
export { OpenRouterModel, type OpenRouterModelOptions } from './adapters/model-openrouter.js';
export { routeModels } from './adapters/model-router.js';
export { ScriptedModel } from './adapters/model-scripted.js';
export { FileRunStore } from './adapters/runstore-files.js';
