# From proof of concept to the whole concept

ace is a proof of concept in the strict sense: it proves a concept. The
concept is in `THESIS.md`: an organization can be multiplayer across
humans and AI agents if, and only if, five things hold at once. This page
says what the proof consists of, what the proof deliberately leaves out,
how each missing piece attaches, what you could build on it today, and
in what order the rest should come.

## What is proven, and how

A proof here is a test that runs offline, from a fresh repo, and fails
if the claim stops holding. The storyboard in `tests/e2e/demo.test.ts`
is nineteen such beats over the default seed, in dispatch order, with
state flowing from beat to beat on purpose. Each of the five demands has
beats that exist only to break it; the unit tests under
`packages/sdk/test/` cover the rules the storyboard's one path does not
walk.

| demand | the beats that try to break it |
|---|---|
| One gate, for everyone | the seed lands through settle (①); bob's edit is `write_denied` while alice's lands (④); an MCP agent writes, diffs and settles as alice (⑬); its tool claiming an undeclared scope is refused like a typo and HEAD never moves (⑭); a file committed around the gate is named by reload, not silently dropped (⑯). Unit-tested: a contract cannot be rewritten to take over its own admin, a settler must hold every scope a workflow declares |
| Authority that cannot grow | bob sees no kinds because visible means callable (②); bob lacks the `answerScope` and `system:sync` is not a human (⑧); the rogue tool (⑭). Unit-tested: a cron run executes on exactly the scopes its settler held, an agent's tool call outside its list or to a workflow is refused, scopes only intersect |
| Decisions that stay human | the run parks (⑥); a whole new engine over the same directory still holds the ask (⑦); the wrong user and a system principal are refused (⑧); the agent parks the signoff, is refused wearing alice, and alice answers herself (⑮); a 1s ask expires and the run ends `expired` with no answer invented (⑩); a reject reaches the tool and the tool refuses (⑪); a waiting run cancels (⑫); alice delegates the step in a settled file and her agent answers under it, logged as a machine, while a system principal and a delegation in someone else's name are refused (⑱); deleting the file revokes it (⑲). Unit-tested: a delegation past its date grants nothing |
| Every change says who | `Asked-By` and `Acted-By` in git (④, ⑬); the approved run's event log tells the whole story, dispatcher to client call (⑨) |
| Rules that are reviewable text | drafts are private until settled (③); synced reports are readable, searchable and unwritable (⑤); a catalog refresh names the class that moved and the next run's log says what it ran on (⑰). Unit-tested: a bare model id, an undeclared class and an unapproved pin are refused at settle |

Two guardrail tests hold the shape of the code itself: dependency
direction inside the SDK, and no citation of a path that does not exist,
so the documents stay true to the tree.

What the proof is not: a load test, a security audit of the tool boundary,
a multi-tenant deployment, or a claim that the reference adapters are
production-grade. Those are the next sections.

## What a POC means here

The split is deliberate. The core is shaped as it will stay; the
infrastructure around it is reference-grade on purpose, so the core could
be read in an afternoon. Every production piece attaches at a seam that
already exists and already has a conformance story.

| part | in the POC | at scale | seam |
|---|---|---|---|
| identity | `.state/users.json` from the seed's `users:` block | SSO/OIDC, groups to scopes, revocation, service principals | `IdentityHost` (`resolveScopes`, `isRevoked`), asked live on every call |
| external actions | an in-process table of row functions; one `ci` row in the CLI | vault-held credentials, per-row audit, rate limits, sandboxed execution | `ClientsHost` (`describe`, `call`); tools see names, never secrets |
| model | Anthropic and OpenRouter called directly | a proxy with budgets, quotas, observability, fallbacks, all under the workspace's `models:` policy | `ModelProvider` (`complete`), one method, model id in every request |
| run storage | one JSON-lines file store, one process per repo | SQL or KV, many workers, horizontal runs | `RunStore` plus `assertRunStoreConformance` |
| content | one local git repo | hosted git, one repo per org unit, pull-request review of settles | `ContentRepo` over plain git; settle is already one fast-forward commit |
| search | grep over the overlay | an index behind the same read gate | the read path |
| sync | one fake `test-reports` connector | tickets, CI, incidents, documents, each a `Connector` | `Connector` (`source`, `fetch`) |
| surfaces | CLI, RPC, MCP, the Discord bot | Slack, review UI, dashboards, agent fleets | any client of `ace rpc`; a surface names the caller, nothing else |

The rule for every row: the right-hand column never touches the security
model. Intersection-only authority, one write path, human-only asks and
attribution on every commit live in the engine and in the text, not in
the adapters.

## Deliberately absent, and why that is safe

Each of these is missing on purpose, and each has a place to go.

- **Multi-process access to one repo.** The file run store is one process
  per directory, so the CLI is not run against a repo while `ace rpc`
  holds it. Attaches at `RunStore`: a store with real locking, proved by
  the conformance check, lifts the restriction without touching the
  runner.
- **Idempotency keys and cancel on the remote surfaces.** The engine's
  `dispatch` already takes an idempotency key and replays the prior run
  for a repeat; the RPC surface does not expose it or `cancel` yet.
  Attaches in the surface layer.
- **Narrowed delegations of authority.** `grant:` principals are
  reserved and refused. A delegation file today lifts one check for one
  person's own asks and changes no scope; a composite that hands an agent
  a *subset* of a person's scopes would be text in a workspace too,
  settled under the same gate and intersected like everything else. The
  reservation keeps the name free.
- **Secrets.** Credentials belong inside the client rows the host wrote,
  behind `ClientsHost`; a tool is handed names, never values. A tool
  runs in its own process with an empty environment and no filesystem,
  so the engine's keys are not there to read; the import wall and the
  identifier scan remain what makes an attempt visible in review.
- **Sandboxing.** Every tool call, and every evaluation of a tool at
  settle, runs in a fresh child process under Node's permission model:
  no files beyond its own bundle, no network, no child processes, no
  environment, nothing kept between calls; its one way out is a client
  call the engine checks. That is process isolation and it is the
  light version. The child still shares the host's kernel, clock and
  CPU, has no memory or time limit, and leans on a permission model
  Node itself does not offer as a security boundary against hostile
  code. The right home for a tool nobody reviewed is an isolated VM
  per run, speaking the same message protocol; it attaches behind
  `runtime/tool-process.ts` without the rest of the engine noticing.
- **Dashboards and notifications.** Everything they would show is
  already in the run store and the inbox; they are readers.
- **A search index.** Grep is correct at this size; an index attaches
  behind the read gate.
- **Workflow operators.** No `if:`, loops or expressions in YAML, and
  that one is not a gap. Routing logic lives in typed tools where review
  can read it. The seed's tag tool refuses a non-approve decision in code
  for exactly that reason.

## How to extend it today

Each recipe is small because the seam already exists.

**A new chat surface.** Copy the shape of the Discord bot in the sibling
`ace-discord` repo: one file of pure handlers (data in, reply out), one
file of platform wiring, one HTTP client of `ace rpc` where the bearer is
the engine user id. Map platform accounts to users in one file. Do not
add a permission check anywhere; the engine's refusals are the feature.

**A new connector.** Implement `Connector` (`source`, `fetch`), register
it in `Engine.create`, declare it in a workspace's `extractions:`. The
synced files are readable under the workspace's `read` scope and
searchable, and nothing can write them. The recipe with code is in
`docs/AUTHORING.md`, step 6.

**A new external action.** Add a row to your `ClientsHost` table. A tool
names the row in `clients:` and calls `ctx.clients.<row>(method, args)`.
Credentials stay in the row function; the engine logs the call as
`client.call`.

**A third model provider.** Implement `ModelProvider.complete` for ids
with a new prefix and compose it with `routeModels`. Add the provider
name to the SDK's provider list and its models to the catalog seed; the
classes and the resolver do not change.

**A real identity host.** Implement `resolveScopes` and `isRevoked`
against your directory. The engine asks live on every call and caches
nothing, so revocation takes effect at the next action.

**A durable run store.** Implement `RunStore`, then run
`assertRunStoreConformance` with `reopen`. The check encodes append
order, exactly-once `consume` under a race, expiry detection, and
persistence across restarts, which is what makes a parked human question
survive a deploy.

**A new primitive.** It is content, a lint, and a test, in that order:
the text format in `packages/sdk/src/content/` or
`packages/sdk/src/runtime/`, a refusal code with a hint in
`packages/sdk/src/errors.ts`, a rule that collects every violation, and a
storyboard beat that tries to break it.

## What you could build on it

Each of these is a seed directory and a handful of host rows, nothing
more. The primitives it leans on are in parentheses.

- **A release desk.** Shipped as the default seed: policy, synced test
  reports, an AI assessment, a human-only signoff, a tag through one
  client door. (documents, connector, agent step, ask, tool, schedule)
- **A support desk.** A ticket connector, a triage policy, an agent that
  proposes closes, a lead who decides with a four-hour deadline, a tool
  that closes. Worked end to end in `docs/AUTHORING.md`. (connector,
  agent, ask with `answerScope`, route)
- **Runbooks that act.** The document "how we rotate credentials" beside
  the tool that does it, both under one `write` scope, dispatched by a
  human or proposed by an agent and gated the same way. (documents,
  tools, scopes)
- **An approval backbone for an agent fleet.** Many agents over `ace mcp`,
  each as a named user, each able to draft and settle within that user's
  scopes and unable to answer any human-only ask the user has not
  delegated in text. (MCP surface, drafts, asks, delegations)
- **Finance and vendor approvals.** A workflow per spend class with an
  ask whose `answerScope` is the approver role and whose `expiresAfter`
  is the policy's SLA; the ledger entry is a tool. (ask, route, contract
  scopes)
- **Scheduled organizational chores.** Weekly policy reviews, monthly
  access reviews, on-call handovers: a cron workflow that parks a question
  in the right inbox, executing on scopes a named person held when it
  landed. (schedule, ask)
- **A research team of agents under one editor.** Agents draft documents
  in a workspace whose `write` scope they hold and whose contract they
  cannot change; a human settles the merge. (drafts, settle, admin)

## Steps forward

In order, each phase proves something the previous one left open, and
each adds a beat to the storyboard.

1. **Harden the core.** A locking or server-only run store so the CLI
   and `ace rpc` can share a repo; idempotency keys and cancel on RPC;
   cost beside the token counts each `agent.model_call` event already
   carries, so a workspace can carry a budget the way a step does and
   the way it carries a model policy.
   Proves: the engine survives real concurrency without a second write
   path.
2. **Real identity and secrets.** An SSO-backed `IdentityHost` with
   groups mapped to scopes and revocation exercised in the storyboard;
   a vault behind `ClientsHost`; service principals for connectors.
   Proves: a production directory can own the scopes and nothing in
   content ever sees a credential.
3. **Isolation.** Tools already run in a restricted child process per
   call; move that process into an isolated VM per run with memory, time
   and network limits, behind the same tool runtime, with the import
   wall staying as the static layer. Proves: a malicious tool that
   passed review still cannot reach past its clients, even with a
   runtime escape in hand.
4. **Surfaces.** Slack after Discord; a review UI for drafts and settles
   that shows a lint result like a CI check; a run dashboard; inbox
   notifications with the deadline. Proves: the same engine serves many
   faces without any face gaining authority.
5. **Scale.** A worker fleet pulling runs from the store; hosted git with
   one repo per org unit; a search index behind the read gate. Proves:
   the one-gate model holds across processes and repos.
6. **Content.** Narrowed delegations (`grant:`), workflow composition by
   route, richer connector targets. Each lands as a text format, a lint
   with a hint, and a beat.

What must not change, at any phase: one write path, intersection-only
authority, asks that only a person answers or has answered for in text,
and a name on every commit and every event. If a phase needs one of those to bend, the phase is wrong.
