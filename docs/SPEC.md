# Spec

> The ruling spec: the built thing is checked against this file. If code
> and spec disagree, one of them is wrong — surface it. `Dnn` marks refer
> to numbered design decisions made during development; they are kept for
> traceability and carry no meaning beyond "this was decided, on purpose".

Everything here is a contract: if the built thing differs from this file, one
of the two is wrong and we fix it explicitly. Words used exactly as defined
in the glossary.

## 1. Glossary

| word | meaning |
|---|---|
| workspace | a directory in the content repo with a `WORKSPACE.md` at its root; the unit of access control |
| draft | a user's private set of edits, layered over the shared content when they read; nothing in it is shared |
| settle | the one operation that turns draft edits into a shared git commit, after checks pass |
| lint | the checks that run on a settle; a failed check names the problem and how to fix it |
| scope | a permission label (a plain string like `qa`); users hold sets of them |
| principal | the name of whoever is acting: a user or the system |
| kind | anything dispatchable, named `<workspace>://<name>`; either a route or a workflow |
| route | a typed function: validated input, validated output |
| tool | a route defined in a `.ts` file inside the content repo |
| workflow | a YAML file describing steps and their order |
| run | one execution of a kind: an id, a status, and an event log |
| ask | a step where the run stops and waits for a human answer |
| schedule | a workflow that starts itself on a cron expression |
| connector | an app-provided adapter that pulls content from an outside system into a workspace's `extracted/` area |
| extracted | the read-only area where synced content lives; visible in reads and search, impossible to settle |
| seed | a directory of ready-made content applied through settle to stand up or extend a repo |

## 2. Content repo layout

```
<repo>/
  <workspace>/
    WORKSPACE.md          required — the boundary and access contract
    *.md, any text files  the knowledge
    tools/*.ts            routes defined as content (one tool per file)
    workflows/*.yaml      workflows (one per file)
    extracted/<source>/…  synced content — visible here, but stored outside
                          git and owned by sync; drafts and settles refuse it
```

- Workspaces can nest. A file belongs to the nearest `WORKSPACE.md` above it.
- Workspace names (the directory name) are unique across the whole repo.
- Only UTF-8 text is accepted; max 1 MiB per file. No binaries, ever (D23).
- Engine-managed state lives beside the repo, never inside git:
  `<repo>/.generated/` holds synced `extracted/` bytes, `<repo>/.state/`
  holds drafts. Both survive restarts; neither is ever committed.

## 3. WORKSPACE.md frontmatter

```yaml
name: qa             # required; must equal the directory name
description: One line saying what lives here.   # required; ≤200 chars
admin: admin         # required; scope needed to edit THIS file
read: qa             # optional; scope needed to read the workspace.
                     #   omitted = anyone can read
write: qa            # optional; scope needed to write in the workspace.
                     #   omitted = only holders of the admin scope can write
extractions:         # optional; what sync pulls into extracted/
  - source: test-reports       # must match a registered connector
    targets: ["runs:latest"]   # connector-specific target strings
    include: ["release"]       # optional substring filters on entry paths
    exclude: []                # optional; applied after include
```

Rules:
- Changing the frontmatter requires the admin scope **currently in git**, not
  the one in your edit — you can't take over a workspace by rewriting its lock.
- **Creating a new workspace requires holding the admin scope its frontmatter
  declares** (D28-③). You can't mint a lock you couldn't open.
- The `extractions:` block is part of the frontmatter, so the same rule
  covers it: only the workspace's admin can add, change, or remove synced
  sources, and the change is reviewed like any other settle.
- Deleting a `WORKSPACE.md` is refused unless the same workspace is recreated
  in the same settle (i.e. a move). Retirement is a future feature, not v1.
- Prose below the frontmatter is free-form; it's for humans and AI to read.

## 4. Drafts

- Each principal has one draft, spanning all workspaces, persisted under
  `<repo>/.state/drafts/` — it survives restarts like everything else.
- Reads return draft-over-shared: your edited files win, your deletions hide,
  everything else is the shared version.
- Writing a file whose bytes equal the shared version removes it from the
  draft (an edit that changes nothing is not an edit).
- Each drafted file remembers which shared version it was edited against.
  When the shared content has moved on, the draft is merged file-by-file with
  `git merge-file`; a conflict marks the file conflicted in the draft and
  never touches shared content.
- Writes under `extracted/` are refused at the draft layer — there is
  nothing to draft against; the source system is where that content is
  edited.

## 5. Settle

```ts
settle({ principal, workspaces, files, message }) →
  { ok: true, sha }
| { ok: false, code: 'lint_failed', errors: LintError[] }
| { ok: false, code: 'fast_forward_required', sha }   // shared moved; merge draft, retry
```

- `workspaces` declares what this settle is about; only drafted files inside
  those workspaces are committed. The rest stay in the draft.
- All lint errors are collected and returned together — never one at a time.
- The commit is one commit, fast-forward only, with two recorded names: who
  asked for it and which principal performed it.
- After a successful settle, committed files leave the draft (unless re-edited
  meanwhile) and the engine reloads content (§10).

## 6. Lint codes

Every code comes with a message naming the file and a one-line fix.

| code | fires when | fix |
|---|---|---|
| `read_denied` | settle touches a workspace you can't read | drop those files or get the scope |
| `write_denied` | settle touches a workspace you can't write | same |
| `admin_denied` | frontmatter edit without the current admin scope | same |
| `admin_not_held` | creating a workspace whose declared admin scope you don't hold | declare a scope you hold |
| `missing_frontmatter` | WORKSPACE.md has no valid YAML block | add the three required fields |
| `invalid_frontmatter` | fields missing, wrong types, name ≠ directory | correct the fields |
| `boundary_deleted` | WORKSPACE.md deleted without recreation | restore it or move the workspace whole |
| `not_text` | file isn't UTF-8 text | remove it; binaries don't ship (D23) |
| `too_large` | file over 1 MiB | split or trim it |
| `generated_path` | settle touches `extracted/…` | sync owns those paths; edit the source system instead |
| `unregistered_connector` | `extractions:` names a source no connector implements | register the connector in the app, or remove the entry |
| `tool_filename` | tool's `name` ≠ its filename | rename one of them |
| `tool_shape` | file doesn't export exactly one valid `defineTool({...})` | match §7 |
| `tool_literals` | `scope` / `clients` aren't plain literals | inline them; no variables |
| `tool_import` | imports anything beyond `zod` and the SDK tool module | remove the import; use `ctx` |
| `tool_scope_exceeds_workspace` | tool declares a scope the workspace may not grant | narrow it |
| `tool_collision` | two kinds would get the same URI | rename one |
| `workflow_invalid` | YAML doesn't match §8 | match §8 |
| `workflow_template_unresolved` | a `${{ }}` points at nothing | fix the reference |
| `workflow_name_mismatch` | workflow's `name` ≠ its filename | rename one |
| `workflow_scope_missing` | workflow lacks the required `scope:` list | declare who may run it (`[]` = anyone, explicitly) |
| `workflow_scope_not_held` | settler doesn't hold every scope the workflow declares | narrow the list or get the scopes (D28-①) |
| `agent_tools_not_route` | an agent step's `tools:` names a workflow kind | list routes/tools only (D28-④) |

## 7. Tool files

```ts
import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'approve-release',        // = filename without .ts
  description: 'Tag a release after an explicit human approval.',
  scope: 'qa',                    // literal string; caller must hold it
  clients: ['ci'],                // literal array; the only app doors this tool may call
  input: z.object({ version: z.string(), reason: z.string() }),
  async run(input, ctx) {
    // ctx.clients.ci(method, args) — checked against `clients` at call time
    // ctx.log(msg)                 — writes into the run's event log
    return { tagged: true }
  },
})
```

- Only two imports allowed: `zod` and the SDK's `defineTool`. Nothing else
  resolves — no Node builtins, no packages, no network, no filesystem.
  Everything a tool can affect goes through `ctx`.
- `scope` and `clients` must be literals. They are read from the source text
  before the file is ever executed, and the loaded module is checked against
  what the source said. A tool cannot claim one thing and do another.
- A tool's `scope` must be one of its workspace's declared scope values
  (the `read` / `write` / `admin` strings in the WORKSPACE.md header) — that
  set is the workspace grant ceiling behind `tool_scope_exceeds_workspace`.
- Registered as `<workspace>://<name>`.

## 8. Workflow files

```yaml
name: release-signoff            # = filename without .yaml
description: Assess, get a human yes, then tag the release.
scope: [qa]                      # REQUIRED. Who may dispatch it; what a
                                 # scheduled run gets; the default answerer
                                 # requirement for its asks. The settler must
                                 # HOLD every scope listed (D28-①).
                                 # `[]` means "anyone", said explicitly.
trigger:
  cron: "0 9 * * 1"              # optional; makes this a schedule
inputs:
  version: { type: string }
steps:
  assess:
    agent:
      prompt: >
        Read qa/release-policy.md and recommend whether version
        ${{ inputs.version }} should ship.
      tools: [qa://suite-status]             # ROUTES/TOOLS ONLY (D28-④) —
                                             # a workflow kind here is refused
      output:
        type: json_schema
        schema: { type: object, properties: { recommendation: { enum: [ship, hold] },
                  summary: { type: string } }, required: [recommendation, summary] }
  approve:
    ask:
      humanOnly: true                        # no programmatic answer accepted
      answerScope: [qa]                      # optional; defaults to the
                                             # workflow's `scope:` (D28-②)
      expiresAfter: 24h                      # default anyway; shown for clarity
      schema: { type: object, properties: { decision: { enum: [approve, reject] } },
                required: [decision] }
    depends: [assess]
  execute:
    route: qa://approve-release
    with:
      version: ${{ inputs.version }}
      decision: ${{ steps.approve.answer.decision }}
      reason: ${{ steps.assess.output.summary }}
    depends: [approve]
```

- Three step types: `route`, `agent`, `ask`. That's all of v1.
- `${{ }}` is plain substitution — `inputs.*`, `steps.<name>.output.*`,
  `steps.<name>.answer.*`. No operators, no conditionals, no functions.
- There is deliberately no `if:`. A route that must respect a human decision
  receives the decision as input and refuses inside — the check lives with
  the side effect, not in template logic.
- Steps without `depends` between them run in parallel.
- An `agent` step either returns something matching its schema or the step
  fails. It calls only the kinds in its `tools:` list — routes and tools
  only, never workflows, so no agent ever reaches another agent, even
  indirectly — with the smaller of the run's permissions and that list.
- Every agent step also gets one built-in read tool (`engine://read`): it
  reads repo files through the same read gates at the run's authority, so
  the AI can consult the knowledge it reasons about. Engine-provided, not a
  kind; it grants nothing beyond reading.

## 9. Principals and scopes

- Two name shapes in v1: `user:<id>` and `system:<name>`, where the
  `id`/`name` match `[a-z0-9-]{1,64}`. Anything else is rejected at the
  door. (`grant:` composites — stored delegations — are a production concept
  deliberately NOT in v1; the SDK reserves the prefix and rejects it. D28.)
- System names the engine itself uses: `system:sync` for connector syncs,
  `system:cron` for scheduled runs.
- The embedding app supplies the caller's name (it did the login). The engine
  validates the shape, then asks `IdentityHost` for that user's scopes and
  revocation status — on every action, uncached.
- Where two authorities combine — an AI step acting inside someone's run —
  the engine intersects them in process (run ∩ step declaration). There is
  no union operator anywhere.
- Unknown name, revoked user, failing IdentityHost → empty scope set → denial.
  There is no error path that grants anything.

## 10. Dispatch, runs, reload

```ts
engine.dispatch(uri, input, principal) →
  { runId, status: 'done', output }        // finished synchronously
| { runId, status: 'waiting', ask }        // stopped at an ask
| { runId, status: 'failed', error }
```

- Dispatching requires holding the kind's requirement: a tool's `scope`, a
  workflow's `scope:` list. One registry; `list(principal)` returns exactly
  the kinds that principal could dispatch — same check, so visible =
  callable, always.
- Run statuses: `running`, `waiting`, `done`, `failed`, `expired`, `cancelled`.
- Every run appends typed events to `RunStore`:
  `run.started`, `step.started`, `step.output`, `step.failed`,
  `agent.model_call`, `client.call`, `tool.log`, `ask.parked`,
  `ask.answered`, `ask.expired`, `sync.applied`, `run.finished`. The CLI's `runs show` is
  just this log, printed.
- A refusal BEFORE a run exists (unknown kind, denied scope, bad principal
  or input) returns `failed` with no events — nothing ran, so there is
  nothing to audit. A refusal while ANSWERING an ask throws instead and
  leaves the ask pending; only expiry transitions the run.
- When the caller supplies an idempotency key: same kind + same input + same
  key returns the prior run instead of re-executing. Without a key, every
  dispatch is a fresh run.
- Content reload: full compile + register at boot, and again after every
  successful settle. One engine process per content repo.

## 11. Asks (human-in-the-loop)

- An `ask` parks the run: the pending question, its schema, its answerer
  requirement, and its expiry go into `RunStore`. A parked ask survives
  restarts.
- `engine.resume(pauseId, answer, principal)` — the answerer must hold the
  ask's `answerScope` (default: the workflow's `scope:` list) (D28-②); being
  human is necessary for `humanOnly`, never sufficient. The answer is
  validated against the parked schema; first valid answer wins, a second is
  a no-op with `already_answered`. If the ask is `humanOnly`, the resuming
  principal must additionally be a `user:` — a workflow, tool, or agent
  calling resume is refused.
- Expiry: 24h default, per-ask override. An expired ask resolves to
  `{ expired: true }`, the step fails, the run ends `expired`. No answer is
  ever invented. Enforced twice: on touch (an expired ask resolves the
  moment anyone reaches it) and by a background sweep (default every 60s,
  `askSweepMs`, 0 = off) — so an untouched zombie still ends and `runs
  list` stays honest.

## 12. Schedules

- A schedule exists exactly while a settled workflow carries `trigger.cron`.
  After every reload the engine diffs declarations against its timers:
  new → armed, gone → disarmed.
- Scheduled runs execute as `system:cron` with the workflow's declared
  `scope:` list — which the lint verified the settler actually HELD when the
  schedule was created (D28-①), in the same reviewed diff.
- Three consecutive failing runs disarm the schedule. Re-settling the file
  (any change) re-arms it and resets the count.

## 13. Connectors & sync

```ts
interface Connector {
  source: string                  // the name workspaces declare, e.g. 'test-reports'
  description?: string
  fetch(req: {
    target: string                          // one entry from the declaration's targets
    etags?: Record<string, string>          // path → etag from the previous sync
  }): Promise<{
    entries: { path: string; content: string; etag?: string }[]
  }>
}
```

- Connectors are registered at boot (`Engine.create({ ..., connectors })`) and
  are **optional** — with none registered, sync never runs and nothing else
  changes. Credentials live inside the app's connector code; the engine
  passes none and holds none.
- **Sync is a run.** It executes as `system:sync` (summary kind `sync`),
  appears in `runs list`,
  and its event log says exactly what changed. Triggers: a fixed interval
  (engine option, default 6h), and `ace sync [workspace]` on demand.
- For each declared `(source, target)`: call `fetch`, apply the declaration's
  `include`/`exclude` filters, **validate every entry** — path must be
  relative, contain no `..` segments, and be ≤512 chars; content must be
  UTF-8 text ≤1 MiB (sync doesn't pass the settle lint, so it enforces the
  same content rules itself; a violating entry is dropped, not written) —
  then write survivors to `<workspace>/extracted/<source>/<path>` in the
  generated root. Byte-identical content is skipped; entries the connector
  no longer returns for that target are deleted (the fetch result is the
  whole truth for its target). The run's `sync.applied` event records
  `{ changed, deleted, rejected, total }` per target.
- A connector may use `etags` to skip re-producing unchanged entries; one
  that ignores them just does more work, not wrong work.
- A connector throwing marks that target's step failed
  (`connector_fetch_failed`) and the sync run continues with the next
  target — one broken source never blocks the others.
- Latest version only: no history of synced content is kept. The source
  system has the history.
- Synced content is readable and searchable through the normal permission
  gates of its workspace, and structurally unwritable: drafts refuse
  `extracted/` paths (§4) and the lint refuses them again (§6,
  `generated_path`). It is never compiled, registered, or executed — a
  `.ts` file arriving through a connector is just text.

## 14. Seeds

A seed is a directory of ready-made content plus a manifest:

```
<seed>/
  seed.yaml
  <workspace>/WORKSPACE.md
  <workspace>/…                  any files, exactly as they'd land in the repo
```

```yaml
# seed.yaml
name: default
description: The release-signoff demo org.
users:                 # consumed ONLY by the reference host's demo identity;
  - id: alice          # a real app brings its own IdentityHost and ignores this
    scopes: [qa, admin]
  - id: bob
    scopes: []
```

- `engine.applySeed(dir, principal)` stages every file into the caller's
  draft and settles them in one commit, message `seed: <name>`. It is the
  same gate as any human edit: the caller must hold every scope the seed's
  workspaces demand, and every lint rule applies. A seed cannot smuggle in
  anything its applier couldn't have written by hand.
- **Idempotent by construction**: files identical to what's already shared
  drop out of the draft (§4), so re-applying a fully-applied seed settles
  nothing and returns `{ applied: false, reason: 'already_applied' }`.
- All-or-nothing: one settle; if any file fails lint, nothing lands and the
  errors come back as usual.
- A seed may not contain `extracted/` paths (`generated_path`) and its
  `seed.yaml` must parse with `name` + `description` (`seed_invalid`).
- Seeds layer: applying a second seed adds its workspaces beside existing
  ones; overlapping files are ordinary edits and pass the same write gates.
- Uses: `ace init` applies the default seed to a fresh repo; `ace seed <dir>`
  applies one to an existing repo; the unit-test fixtures and the D24 acceptance
  test start from seeds; example orgs ship as seed directories in the repo.

## 15. Host interfaces

```ts
interface IdentityHost {
  resolveScopes(userId: string): Promise<Set<string>>  // scopes for user:<id>
  isRevoked(userId: string): Promise<boolean>
}
interface ClientsHost {
  describe(): ClientRow[]        // { row, methods: { name, description }[] }
  call(row: string, method: string, args: unknown, ctx: CallCtx): Promise<unknown>
}
interface ModelProvider {
  complete(req: { system: string; messages: Msg[]; tools?: ToolDef[];
                  outputSchema?: object }): Promise<ModelTurn>
}
interface RunStore {
  append(runId: string, event: RunEvent): Promise<void>
  read(runId: string): Promise<RunEvent[]>
  list(filter?: RunFilter): Promise<RunSummary[]>
  put(summary: RunSummary): Promise<void>          // create/refresh the run's summary row
  get(runId: string): Promise<RunSummary | null>
  park(ask: ParkedAsk): Promise<void>
  ask(askId: string): Promise<ParkedAsk | null>    // the engine re-reads a parked ask to validate answers
  asks(filter?: { runId?: string; pending?: boolean }): Promise<ParkedAsk[]>
  consume(askId: string, answer: unknown): Promise<'consumed' | 'already_answered' | 'expired'>
}
```

`Engine.create({ repoPath, hosts: { identity, clients, model, runs },
connectors? })` throws if any of the four hosts is missing; `connectors` is
optional (§13); `syncEveryMs`, `askDefaultExpiryMs`, and `askSweepMs` tune
the timers. The reference hosts (the SDK's `adapters/`) implement all four; the demo
test-reports connector and the default seed complete the picture: single user list in a JSON
file, clients as plain functions, runs as JSON files in a directory. Both
model adapters (Anthropic, OpenAI-compatible — D12) live in `adapters/` as
importable `ModelProvider` implementations.

## 16. Errors

Every engine error is `{ code, message, hint }` — a stable machine-readable
code, a human sentence, and one line saying what to do about it. No error is
a bare string. The full code list is the union of §6 plus:
`unknown_kind`, `scope_denied`, `invalid_input`, `invalid_principal`,
`client_not_allowlisted`, `human_resume_only`, `already_answered`,
`ask_expired`, `fast_forward_required`, `host_missing`,
`connector_fetch_failed`, `model_call_failed`, `seed_invalid`,
`run_not_found`.

## 17. CLI (the reference host)

```
ace init [dir] [--seed <name|dir>]   scaffold a repo by applying a seed (default: the demo)
ace seed <dir>              apply a seed to the existing repo
ace --as <user> ...         act as a user from the demo user list (default: first)
ace read <path>             print a file as the current user sees it (draft over shared)
ace edit <path>             open $EDITOR on the draft copy
ace diff                    show the draft
ace settle -m <msg> [ws..]  settle the draft
ace list                    kinds the current user can dispatch
ace search <query>          grep over what the current user can read
ace sync [workspace]        run connector sync now (all workspaces if omitted)
ace dispatch <uri> [-i json]  run a kind; prints run id and status
ace runs [show <id>]        list runs / print a run's event log
ace resume <askId> [-i json]  answer a waiting ask
ace cancel <runId>          cancel a run
ace rpc                     the engine's commands over HTTP (bearer = demo user)
ace mcp                     the engine's commands over MCP stdio, acting as the current user
```

## 18. Acceptance (what the suite proves)

- **Rules**: every §6 lint code has a test that triggers it; the §9 algebra has
  property tests (intersection never grows, empty on unknown); a settle race
  produces `fast_forward_required`, never a lost write; a draft write and a
  settle against `extracted/` are both refused; settling a workflow whose
  scopes the settler doesn't hold is refused; an answer from a user without
  the ask's answerScope is refused; a sync applies, deletes an orphan,
  rejects a `..` path, and survives one connector throwing; a seed applies
  once, re-applies as a no-op, and fails whole when one file fails lint.
- **Demo**: the demo script runs from a clean clone, including the
  kill-and-restart proof, the expired-ask beat, and the sync beat (search
  finds a synced test report; editing it is refused).
- **Stranger test**: an AI agent given only the published repo wires all
  four hosts, applies the default seed, and reaches the demo end-state
  without human help (D24).
