# For AI agents working in this repo

Two audiences, two paths. **Integrating this library into an app?** Read
`docs/EMBEDDING.md` first — it is a complete, trap-annotated walkthrough
written from a real first-integration, and `docs/SPEC.md` is the ruling
contract behind it. **Changing this repo itself?** The rest of this file.

## Orientation

- Dependency direction: `packages/cli` → `packages/sdk`; nothing depends
  back. Inside the sdk, `adapters/` and `content/` never import `runtime/`,
  and `adapters/` never imports `content/`. `tests/guardrails/` enforces this and the
  no-dead-citations rule — if your change breaks a guardrail, fix the
  change, never the guardrail.
- `docs/SPEC.md` is the authority. If code and spec disagree, one of them is
  wrong — surface it explicitly; never silently pick one. Every deliberate
  deviation so far has been reconciled; keep it at zero.
- The four host interfaces in `packages/sdk/src/hosts.ts` are FROZEN
  CONTRACTS — changing them is a spec conversation, not a refactor. The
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
| `sdk` (`src/content/`) | git plane, workspace contracts, drafts/overlay, settle + lint |
| `sdk` (`src/runtime/`) | registry, runner (dispatch/asks/agent loop), workflow + tool compilers, reload, scheduler, sync, seeds |
| `sdk` (`src/adapters/`) | reference hosts: both model adapters + ScriptedModel, file identity, file run store, clients router |
| `sdk` (src root) | the shared vocabulary (errors/principal/scopes), the four host interfaces, the engine facade, defaults, RunStore conformance check |
| `cli` | `ace` (SPEC §17), its RPC surface, and the demo payload |
| `seeds/default` | the demo org — kept lintable by the cli's own tests |
| `tests/e2e` | the twelve-beat storyboard; the demo's promises, executable |

## Verify

```
pnpm typecheck   # tsc project references (also builds dist/ — e2e imports it)
pnpm test        # vitest: unit + guardrails + e2e
```

Both must pass before any commit. Run them sequentially, never in parallel.
Durability law: run-continuation state lives in RunStore events only —
anything you add to the runner must survive a process restart, and the e2e
restart beat will catch you if it doesn't.
