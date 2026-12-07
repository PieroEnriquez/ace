# ace

A TypeScript library that gives a team one place to keep its knowledge and
its automations, safe enough to let people and AI work in it together.

It is the deliberately small first realization of a bigger idea: run an
organization out of a git repo. Not the org's code — the org itself. What
the team knows, what the team can *do*, and who may do it, all living as
reviewable text in one place, changed through one gate. The idea, and why
multiplayer AI is the point of it, is in `THESIS.md`.

## The idea

Most teams scatter themselves across tools: knowledge in a wiki,
automations in a CI system, permissions in an admin panel, approvals in
chat threads. Each has its own login, its own audit trail, its own way of
rotting. And when AI agents arrive, they get bolted onto each tool with a
different safety story every time.

This library collapses that into one substrate:

- **Knowledge is markdown files in a git repo.** Workspaces are
  directories; each declares its own access contract in its
  `WORKSPACE.md` frontmatter. Search, history, review — git already
  does all of it.
- **Automations are declared in that same repo.** Typed tools are
  TypeScript files; workflows are YAML DAGs; both live next to the
  documents they act on. Publishing a capability is a reviewed text
  change, not a deploy.
- **There is exactly one way to change anything shared in the repo** —
  settle — and it checks the caller's permissions and lints the content
  every time, no matter who (or what) is calling. The only other writer
  is connector sync, which lands read-only extracted files beside the
  content plane; nothing can edit those through it.
- **Authority only shrinks as it is passed along.** Every action runs at
  the intersection of what the asker holds and what the code declares.
  Nobody — not an admin, not a workflow, not an AI — can exercise or
  publish authority they don't personally hold.
- **When a workflow needs a human decision, it stops and waits** —
  durably, across restarts — and no machine can answer in the human's
  place unless that human put it there, in a settled file, for named
  steps, until a date. Approval is a first-class primitive, not a chat
  message someone hopefully sees.

The consequence that matters: an AI agent can be given real write access
to real shared state, because the rules are enforced below it, not
prompted into it. The agent drafts; the gate decides. A hallucinated
scope is refused the same way a human's typo is refused.

## What you can build with it

The engine doesn't know what your org does — it holds the rules while
you decide the content. Some shapes it takes:

- **A QA/release desk** (the built-in demo): policy documents, synced
  test reports, an AI assessment step, and a human-only approval gate,
  end to end in one auditable run log.
- **A team knowledge base that acts.** Runbooks that are also
  executable: the document describing "how we rotate credentials" sits
  next to the typed tool that does it, both governed by the same scopes.
- **An approval backbone for AI agents.** Let agents propose anything,
  execute the safe subset, and park the rest as asks that only the right
  human can answer — surviving restarts, expiring (24h by default,
  per-step overridable).
- **Scheduled organizational chores.** Workflows on cron-like schedules,
  published the same way as everything else: a text change in the repo.
- **A synced mirror of external systems.** Connectors pull external
  state (tickets, reports, incidents) into read-only extracted files, so
  documents and workflows can cite live reality without anyone owning a
  copy-paste job.
- **Any surface you like.** The engine has no UI opinion. A CLI, an RPC
  server, and an MCP server ship as references; the Discord face in the
  sibling `ace-discord` repo is ~400 lines and inherits every rule for
  free — a surface only decides who you are, never what you may do.
  `ace mcp` connects any MCP-speaking agent to the engine as one user:
  it reads, drafts, settles, and dispatches with that user's authority,
  exactly — and a human-only ask refuses it even while it wears the
  user's name, because the surface declares itself a machine.

## A small core, by design

ace is a vision with a working core, not an endgame library. Running an
organization this way *for real* — hundreds of people, thousands of runs
a day, secrets, sandboxing, chat surfaces, dashboards — implies a much
bigger system, and that system is planned for. But every part of it
orbits the same small core, so the core is what ships first, small
enough to read in an afternoon and embed in a weekend.

What the core insists on:

- **Four host interfaces instead of an infrastructure.** Identity,
  external clients, model, run storage (`packages/sdk/src/hosts.ts`).
  Implement those four small contracts and point `Engine.create` at a
  repo — that's an embedding. Reference implementations ship in
  `packages/sdk/src/adapters/`.
- **One repo, one engine, one write path.** No federation, no queues,
  no daemon fleet. Persistence is files; durability is the event log.
- **A small, closed primitive set.** Workspaces, documents, tools,
  workflows, asks, schedules, connectors, seeds. Workflow templates
  deliberately have no operators and no `if:` — routing logic belongs in
  typed code where it can be reviewed, not in YAML where it can't.
- **Everything checkable is checked.** The lint has stable codes with
  fix hints; tools' declared scopes are read from source and
  byte-checked against the compiled module; guardrail tests hold the
  dependency direction and forbid dead path citations from the first
  commit.

What ships today:

```mermaid
flowchart LR
    subgraph surfaces [surfaces — who you are, never what you may do]
        CLI[ace CLI]
        RPC[ace rpc<br/>HTTP]
        MCP[ace mcp<br/>agents]
        DIS[ace-discord<br/>chat, over rpc]
    end
    subgraph engine [the engine]
        GATE[settle — the one write path<br/>permissions + lint, every time]
        RUN[runner — workflows, AI steps,<br/>asks, schedules, event log]
    end
    subgraph hosts [your four host interfaces]
        ID[identity]
        CL[clients]
        MO[model]
        RS[run storage]
    end
    REPO[(content repo<br/>knowledge + tools + workflows<br/>+ access contracts, as text)]
    CONN[connectors] -->|sync runs as system:sync<br/>read-only extracted/| RUN
    CLI --> engine
    RPC --> engine
    MCP --> engine
    DIS --> RPC
    engine --> ID & CL & MO & RS
    GATE --> REPO
    RUN --> REPO
```

Where it's headed — the production-scale shape the core is designed to
grow into, each piece attaching at a seam that already exists:

```mermaid
flowchart TB
    subgraph today [the core, unchanged]
        ENG[engine: settle gate + runner]
        REPO[(content repos<br/>one per org unit)]
        ENG --> REPO
    end
    subgraph surfaces [more faces, same rules]
        CHAT[more chat faces: Slack, ...]
        DASH[dashboards & review UI]
        AGENTS[agent fleet over MCP]
    end
    subgraph platform [platform services behind the host seams]
        SSO[real identity: SSO,<br/>revocation, service principals]
        VAULT[secret vault<br/>credentials never in content]
        SBX[sandboxed tool execution<br/>isolation per run]
        PROXY[model proxy: routing,<br/>budgets, observability]
        WORK[worker fleet + scheduler<br/>horizontal runs]
        SRCH[search index<br/>beyond grep]
    end
    CONNS[connector fleet:<br/>tickets, CI, incidents, docs] --> ENG
    CHAT --> ENG
    DASH --> ENG
    AGENTS --> ENG
    ENG -.identity seam.-> SSO
    ENG -.clients seam.-> VAULT
    ENG -.clients seam.-> SBX
    ENG -.model seam.-> PROXY
    ENG -.run-storage seam.-> WORK
    ENG -.read path.-> SRCH
```

The dotted lines are the point: every planned piece lands behind one of
the four host interfaces or in front of an existing surface seam. None
of them touch the security model — intersection-only authority,
human-only asks, the single write path, attribution on every commit.
That is the part that must not change as the system grows, which is why
it is the part that exists first.

Deliberately not here, so the core stays readable in an afternoon:
multi-process access to one repo (the file run store is one process per
directory, so the CLI is not run against a repo while `ace rpc` holds
it), idempotency keys and cancel on the remote surfaces, narrowed
delegations of authority (`grant:` principals are reserved and refused),
secrets, sandboxing, dashboards, a search index. Each is an arrow in the second
diagram, attaching at a seam that already exists.

## See it hold

```
pnpm install && pnpm typecheck
alias ace="node $PWD/packages/cli/dist/main.js"

ace init demo && cd demo
ace list                    # alice sees the signoff tool and both workflows…
ace --as bob list           # …bob sees nothing: visible = callable
ace sync                    # pull the fake test reports
ace search release          # finds your policy AND a synced test report
ace dispatch qa://release-signoff -i '{"version":"1.4.0"}'
                            # the AI reads the policy and PRINTS its
                            # recommendation, then the run PARKS at a
                            # human-only approval
ace inbox                   # alice's pending asks; bob's inbox is empty
ace --as bob resume <askId> -i '{"decision":"approve"}'   # scope_denied
ace resume <askId> -i '{"decision":"approve"}'            # alice may
ace runs show <runId>       # who asked, what the AI said, who approved,
                            # what executed — the whole story, one log
ace check                   # HEAD lints clean; a broken file is explained
ace models                  # execution -> gpt-6-luna, reasoning -> the newest sonnet, utility -> the cheapest
ace models refresh          # the providers' lists today; every class that moved, named
```

Kill the process between dispatch and resume — the question survives.

Now let an agent in. `ace mcp` serves the same engine to any MCP-speaking
agent, as alice. Through it the agent edits the release policy and
settles: the commit lands, with `Asked-By: user:alice` and
`Acted-By: agent:<its name> (as user:alice)`, so git can tell her agent's
commit from her own. It
writes a tool claiming a scope the workspace never declared and settles:
`tool_scope_exceeds_workspace`, the same refusal a typo gets, and HEAD
does not move. It dispatches the signoff and tries to approve its own
ask: `human_resume_only`, because MCP is a machine surface and says so,
whoever the agent is wearing. Alice approves from the CLI, or from
Discord.

Unless alice has said otherwise, in text. A delegation is a file in the
workspace, settled by the one person it names, from a surface a person
operates; the agent that writes itself one is refused at settle:

```yaml
# qa/delegations/alice.yaml
from: alice
until: 2027-06-01T00:00:00Z
asks:
  - { kind: qa://release-signoff, step: approve }
```

While it is settled, her agent may approve signoffs as her; the run log
says `via: machine` under that file, never that she clicked. A system
principal is still refused, bob's agent is still refused, and deleting
the file revokes it, with her name on the commit either way. Those beats
are the tail of `tests/e2e/demo.test.ts`, and they run offline.

Which model an AI step runs on is text, too. The workspace contract
carries a `models:` block: an `approved:` list in the order the team
stands behind, and classes such as `execution` that say what a step needs
(`require`), how to rank what qualifies (`prefer`), and how a newer model
is adopted (`binding: approved` moves only when the list does;
`follow-line` takes the newest model of the approved winner's line). A
step names a class, or pins an approved model with a reason; a bare id,
an undeclared class, or a pin the workspace never approved is refused at
settle, the same way a tool claiming a scope is. The class resolves
against a catalog of provider facts when the step starts, and the run log
records which model, via which selector, from a catalog of which date.
The catalog never refreshes on its own: `ace models` shows what every
class resolves to today, `ace models refresh` pulls the providers' lists
and names every class whose resolution moved.

The demo runs offline on a deterministic scripted model. Put
`ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY` in the environment, or in a
`.env` at the root of this checkout (the CLI loads it at start; a real
environment variable always wins), and the matching provider goes live;
a class that resolves to a provider you did not configure fails the step
by name rather than quietly running elsewhere. Those two providers are the ones this POC is tested against;
the model seam takes any other.

## Layout

| package | what it is |
|---|---|
| `packages/sdk` | the library: scopes + principals + providers (`src/`); the model catalog and classes (`src/models/`); workspaces, drafts, settle + lint, access contracts (`src/content/`); registry, dispatch, workflows, tools, AI steps, asks, schedules, sync, seeds (`src/runtime/`); reference implementations of the four host interfaces (`src/adapters/`) |
| `packages/cli` | `ace` — the reference CLI, its RPC and MCP surfaces, and the demo payload |
| `seeds/default` | the demo org, applied through the same gate as any human edit |

Three guides, one per reader:

- **`docs/AUTHORING.md`**, for whoever writes the org: every format
  (contract, document, tool, workflow, model policy, synced source,
  seed) built up through one worked workspace, and every refusal code.
- **`docs/EMBEDDING.md`**, for the app that hosts the engine: the four
  interfaces, the model loop, run storage, the traps a first integration
  hits (the default seed wants one connector named `test-reports`; the
  lint holds you to it).
- **`docs/ROADMAP.md`**, for anyone asking what this proves and what is
  next: what each storyboard beat breaks, what a POC means here, the
  seam every missing piece attaches at, what you could build today, and
  the phases ahead.

Guardrails in `tests/guardrails/` hold from the first commit: dependency
direction (`cli → sdk`, nothing back, plus the layering inside
`packages/sdk/src`) and zero dead path citations. There is no separate
spec: `THESIS.md` says why, the code states each rule where it enforces
it, and the tests prove the rules hold.

## Develop

```
pnpm install
pnpm typecheck   # tsc project references (also builds dist/)
pnpm test        # unit, lint-code coverage, guardrails, e2e storyboard
```
