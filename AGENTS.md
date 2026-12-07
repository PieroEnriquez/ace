# For AI agents working in this repo

Three audiences, three paths. **Writing content for an org (workspaces,
tools, workflows)?** `docs/AUTHORING.md` has every format and every
refusal. **Integrating this library into an app?** Read
`docs/EMBEDDING.md` first — it is a complete, trap-annotated walkthrough
written from a real first-integration. **Changing this repo itself?**
Read `THESIS.md` for what the code is for, `docs/ROADMAP.md` for what is
proven and what comes next, then the rest of this file.

## Orientation

- Dependency direction: `packages/cli` → `packages/sdk`; nothing depends
  back. Inside the sdk, `models/` imports only the root; `adapters/` and
  `content/` never import `runtime/`, and `adapters/` never imports
  `content/`. `tests/guardrails/` enforces this and the no-dead-citations
  rule — if your change breaks a guardrail, fix the change, never the
  guardrail.
- There is no spec. `THESIS.md` says why; each rule is stated in a comment
  at the place that enforces it, and a test proves it. If a comment and
  its code disagree, one of them is wrong — surface it explicitly; never
  silently pick one. A rule nobody tests is not a rule yet.
- The four host interfaces in `packages/sdk/src/hosts.ts` are FROZEN
  CONTRACTS — changing them is a design decision, not a refactor. The
  ModelProvider loop protocol is documented on the interface itself.
- Every engine error is `{ code, message, hint }` with a code from
  `packages/sdk/src/errors.ts`; the hint must say what the caller should
  DO, in one line. The lint collects ALL violations before returning —
  never short-circuit on the first.
- Refusal shapes are deliberate: dispatch-side refusals RETURN
  `{ status: 'failed' }`, resume-side refusals THROW and leave the ask
  pending. Don't "unify" them.

## The map

| where | what lives there |
|---|---|
| `sdk` (`src/models/`) | the catalog (provider facts, seed snapshot, refresh and merge) and the classes (the `models:` contract block, the resolver, the change report) |
| `sdk` (`src/content/`) | git plane, workspace contracts, drafts/overlay, settle + lint |
| `sdk` (`src/runtime/`) | registry, runner (dispatch/asks/agent loop), workflow + tool compilers, the tool process boundary (tool-process, tool-host), delegation files, reload, scheduler, sync, seeds |
| `sdk` (`src/adapters/`) | reference hosts: both model adapters, the prefix router, ScriptedModel, file identity, file run store, clients router |
| `sdk` (src root) | the shared vocabulary (errors/principal/scopes/providers), the four host interfaces, the engine facade, defaults, RunStore conformance check |
| `cli` | `ace`, its RPC and MCP surfaces, and the demo payload |
| `seeds/default` | the demo org — kept lintable by the cli's own tests |
| `tests/e2e` | the storyboard; the demo's promises, executable |

## Verify

```
pnpm typecheck   # tsc project references (also builds dist/ — e2e imports it)
pnpm test        # vitest: unit + guardrails + e2e
```

Both must pass before any commit. Run them sequentially, never in parallel.
Durability law: run-continuation state lives in RunStore events only —
anything you add to the runner must survive a process restart, and the e2e
restart beat will catch you if it doesn't.
