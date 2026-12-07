# Building an org in ace

`docs/EMBEDDING.md` is for the app that hosts the engine. This page is for
the people (and agents) who write what the engine runs: workspaces,
documents, tools, workflows, model policy, synced sources, seeds. It walks
one new workspace from empty directory to a scheduled, human-gated
workflow, then lists every field and every refusal code.

Everything here is content in a git repo and lands through one gate,
settle. Nothing you write is trusted; everything is checked on the diff.
That is why the formats are small and the rules are strict.

## The shape of a repo

```
<repo>/
  <workspace>/
    WORKSPACE.md              the contract: YAML frontmatter + prose
    *.md, any UTF-8 text      knowledge; read-gated by the contract
    tools/<name>.ts           one typed tool per file; name = file stem
    workflows/<name>.yaml     one workflow per file; name = file stem
    delegations/<user>.yaml   one person's standing "my agent may answer
                              this for me"; settled only by that person
    extracted/<source>/...    written by connector sync only; read-only
  .state/                     host state, never content: demo users,
                              the model catalog, sync etags
```

Every file lives inside a workspace: a directory with a `WORKSPACE.md`.
Nested workspaces are fine; the nearest `WORKSPACE.md` above a file owns
it. Files are UTF-8 text of at most 1 MiB; binaries are refused
(`not_text`). The `extracted/` tree is served from `.generated/` and no
settle can touch it (`generated_path`).

The example below builds a `support` workspace: a triage policy, a
connector that mirrors open tickets, a tool that closes one, and a
workflow where an AI proposes, a lead decides, and the tool executes.

## Step 1: the contract

`support/WORKSPACE.md`:

```markdown
---
name: support
description: Ticket triage policy, the close-ticket tool, and a mirror of open tickets.
admin: admin
write: support
extractions:
  - source: tickets
    targets: ["open"]
    exclude: ["spam"]
models:
  approved:
    - anthropic:claude-sonnet-5-5
    - anthropic:claude-haiku-5-5
  classes:
    triage:
      require: { tools: true }
      prefer: [cost]
      binding: follow-line
---

# Support

Anyone may read this workspace. Writing takes `support`; this contract
moves only with `admin`. Open tickets are mirrored read-only under
`extracted/tickets/` by the `tickets` connector.
```

| field | required | meaning |
|---|---|---|
| `name` | yes | must equal the directory's leaf name |
| `description` | yes | one line, at most 200 characters |
| `admin` | yes | the scope that may change or delete this file; creating it requires holding it (`admin_not_held`) |
| `read` | no | the scope needed to read anything in the workspace, including through `engine://read` and search; absent means org-wide |
| `write` | no | the scope needed to settle any non-contract file; absent means only `admin` holders may write |
| `extractions` | no | list of `{ source, targets, include?, exclude? }`; `source` must name a registered connector (`unregistered_connector`); `include`/`exclude` are substring filters on paths |
| `models` | no | the model policy; required by any workflow in this workspace with an agent step. Grammar in step 5 |

Unknown keys are ignored. A wrong type on a known key is
`invalid_frontmatter`, and every problem in the file is reported at once.

Three rules make the contract a lock rather than a label:

- Changing an existing `WORKSPACE.md` needs the admin scope that is in git
  now, not the one in your edit (`admin_denied`). You cannot take over a
  lock by rewriting it.
- A tool may only declare a scope its workspace can grant: its `read`,
  `write` or `admin` value (`tool_scope_exceeds_workspace`).
- Deleting a `WORKSPACE.md` without recreating the workspace in the same
  settle is refused (`boundary_deleted`), so files never fall outside a
  contract.

## Step 2: knowledge

`support/triage-policy.md` is plain markdown:

```markdown
# Triage policy

- A ticket closes only when the reporter confirmed, or 14 days passed
  with no reply after a resolution was posted.
- Severity-1 tickets never auto-close; a lead closes them by hand.
- Every close names the ticket, the reason, and who approved it.
```

That is the whole document format. An agent step reads it with the
built-in `engine://read` tool at the run's authority, so a document a
caller may not read is a document the AI acting for them may not read
either. `ace search <query>` greps everything the current user can read,
synced files included.

## Step 3: a tool

`support/tools/close-ticket.ts`:

```ts
import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'close-ticket',
  description: 'Close a ticket after a lead approved it, per the triage policy.',
  scope: 'support',
  clients: ['tickets'],
  input: z.object({
    ticketId: z.string(),
    decision: z.string(),
    reason: z.string(),
  }),
  async run(input, ctx) {
    const { ticketId, decision, reason } = input as {
      ticketId: string
      decision: string
      reason: string
    }
    // The check lives with the side effect: no workflow can route around it.
    if (decision !== 'approve') {
      throw {
        code: 'invalid_input',
        message: `close refused: the decision was ${JSON.stringify(decision)}`,
        hint: 'Nothing was closed. Dispatch again if the decision changes.',
      }
    }
    ctx.log(`closing ${ticketId}`)
    return ctx.clients.tickets('close', { ticketId, reason })
  },
})
```

The rules, each read off the source text before the module is ever
executed:

- Exactly one `defineTool({...})` as the default export (`tool_shape`).
- `name`, `description`, `scope` and `clients` are inline literals, never
  variables (`tool_literals`), and `name` equals the file stem
  (`tool_filename`).
- Only `zod` and `ace/tool` may be imported; `process`, `fs` and `fetch`
  are refused as identifiers (`tool_import`). Everything outside the
  engine is reached through `ctx.clients`, the rows the host app exposes
  (`describe()` in the clients host). Calling a row not in `clients` is
  `client_not_allowlisted` at call time. The reference CLI exposes one
  row, `ci`; a `tickets` row is an embedding's business.
- A tool runs in its own short-lived process, one per call, with no
  files, no network and no environment. So what it takes, returns and
  passes to a client must be plain JSON, and nothing in module scope
  survives from one call to the next: keep state behind a client.
- A tool that declines says so the way the engine does: throw
  `{ code, message, hint }` and the run fails with exactly that. A bare
  `Error` is reported as `tool_shape`, a broken tool, which is the wrong
  thing to tell whoever answered "reject".
- `scope` must be one of the workspace's declared scopes
  (`tool_scope_exceeds_workspace`).
- Two tools or workflows resolving to one URI is `tool_collision`.

The settled tool is the route `support://close-ticket`. Dispatching it
directly needs the `support` scope; a workflow lists it in `route:`; an
agent lists it in `tools:`.

## Step 4: a workflow

`support/workflows/stale-ticket-close.yaml`:

```yaml
name: stale-ticket-close
description: Propose closing a stale ticket, let a lead decide, then close it.
scope: [support]
inputs:
  ticketId: { type: string }
steps:
  propose:
    agent:
      model: { class: triage }
      effort: low
      prompt: >
        Read support/triage-policy.md, then read the mirrored ticket at
        support/extracted/tickets/${{ inputs.ticketId }}.md if present.
        Should ticket ${{ inputs.ticketId }} be closed as stale? Answer
        with JSON: recommendation (close or keep) and reason (one sentence
        citing the policy).
      tools: []
      output:
        type: json_schema
        schema:
          type: object
          properties:
            recommendation: { enum: [close, keep] }
            reason: { type: string }
          required: [recommendation, reason]
  decide:
    ask:
      humanOnly: true
      answerScope: [support-lead]
      expiresAfter: 4h
      schema:
        type: object
        properties:
          decision: { enum: [approve, reject] }
        required: [decision]
    depends: [propose]
  close:
    route: support://close-ticket
    with:
      ticketId: "${{ inputs.ticketId }}"
      decision: "${{ steps.decide.answer.decision }}"
      reason: "${{ steps.propose.output.reason }}"
    depends: [decide]
```

Top level:

| field | required | meaning |
|---|---|---|
| `name` | yes | equals the file stem (`workflow_name_mismatch`) |
| `description` | yes | shown by `ace list` |
| `scope` | yes | scopes a caller needs to dispatch; `[]` means anyone, said explicitly (`workflow_scope_missing`). Whoever settles the file must hold every scope listed (`workflow_scope_not_held`) |
| `trigger.cron` | no | a standard cron expression; see "Schedules" below |
| `inputs` | no | `name: { type: <string> }`; referenced as `${{ inputs.name }}` |
| `steps` | yes | a map; order of execution is the `depends` graph, file order among independents; a cycle or an unknown dependency is `workflow_invalid` |

Each step is exactly one of three kinds:

| kind | fields |
|---|---|
| `route` | `route: <ws>://<tool>`, `with: {…}` (templated arguments), `depends?` |
| `agent` | `agent.model` (step 5), `agent.effort?` (`low`..`xhigh`), `agent.prompt`, `agent.tools?` (route URIs only; a workflow URI is `agent_tools_not_route`), `agent.budget?` (`turns` and/or `tokens`, whole numbers; default 8 turns, no token ceiling), `agent.output` (`type: json_schema` plus a schema), `depends?` |
| `ask` | `ask.schema` (what the answer must match), `ask.humanOnly?`, `ask.answerScope?` (defaults to the workflow's `scope`), `ask.expiresAfter?` (`<n>ms|s|m|h`; default 24h, a host option), `depends?` |

Templates: `${{ inputs.<name> }}`, `${{ steps.<step>.output.<path> }}`
for route and agent steps, `${{ steps.<step>.answer.<path> }}` for ask
steps. They are allowed in a route's `with` and an agent's `prompt`, and
every reference must point at something declared
(`workflow_template_unresolved`).

What runs when you dispatch it:

- **An agent step** resolves its model once (recorded as
  `agent.model_resolved`), then loops inside its budget: a fixed
  toolbox of the listed routes plus `engine://read`, `engine://list` and
  `engine://search` over the files the run may see, every call checked
  against the run's scopes, results and errors fed back to the model as
  data, never as instructions. On the last turn of the budget the model
  is told to answer with what it has; a tool call there fails the step.
  The output is validated against the schema with one retry, and where
  the catalog says the model enforces a schema the provider is handed it
  too. Each `agent.model_call` event carries the tokens the call used.

A schema, on an agent's `output` or on an `ask`, is a promise the engine
keeps, so it may only say what the engine checks: `type`, `properties`,
`required`, `additionalProperties` (true or false), `enum`, `const` and
`items`, with `title` and `description` for the reader. Anything else
(`minimum`, `pattern`, `oneOf`, …) is `workflow_invalid` at settle; say
it in the prompt instead.
- **An ask step** parks the run. The ask carries the step name, the
  schema, `answerScope`, `humanOnly` and an expiry, and it survives a
  process restart because it lives in the run store. `ace inbox` lists the
  asks whose `answerScope` the current user holds. `ace resume <askId>
  -i '{…}'` answers it; a wrong principal is `scope_denied`, a second
  answer is `already_answered`, a late one is `ask_expired` and the run
  ends `expired`. With `humanOnly: true`, a `system:` principal and any
  machine surface (`ace mcp` always, and every RPC caller whose body
  does not say `via: "human"`) are refused with `human_resume_only`,
  whoever they act for,
  unless the person it acts for has settled a delegation naming that
  step (see "Delegations" below). Every `ask.answered` event records
  `via: human` or `via: machine`, and the delegation path when one applied.
- **A route step** calls the tool with the templated arguments at the
  run's scopes, which were captured at dispatch and never widen.

Intentionally missing: `if:`, loops, expressions. The decision in the
example lives in the tool, in typed code, where review can see it.

### Schedules

Add to the top level:

```yaml
trigger:
  cron: "0 8 * * 1-5"
```

A schedule exists exactly while a settled workflow carries `trigger.cron`.
Runs dispatch as `system:cron` on the workflow's declared `scope` list,
which is authority the settle lint proved a named person held. Three
consecutive failed runs disarm the schedule; re-settling the file re-arms
it. A scheduled workflow with an ask step parks a question in the inbox
of whoever holds `answerScope`, which is how a weekly chore becomes a
human decision with a deadline.

### Delegations

A human-only ask is answered by a person. The person may also answer it
in advance, in text, for the asks they name and until a date:

```yaml
# support/delegations/carol.yaml
from: carol
until: 2027-06-01T00:00:00Z
asks:
  - { kind: support://stale-ticket-close, step: decide }
```

While that file is settled, an agent connected as carol through
`ace mcp` (or any surface that declares `via: machine`) may answer the
`decide` step of that workflow as her. The file is named after the user
and may only be settled by that user, from a surface a person operates:
the same agent settling it through `ace mcp` is refused, so an agent
cannot hand itself an ask (`delegation_not_yours`); `until`
is an absolute instant that has not passed; each ask names a workflow in
the same workspace and a step that is a `humanOnly` ask
(`delegation_invalid`). Delete the file and settle to revoke. Nothing
else changes: the machine answers as carol, on the scopes carol holds at
that moment, for those steps only; a `system:` principal is still refused;
`ace inbox` and the MCP inbox mark each ask `delegated` or not; and the
run log says `via: machine` under which file, never that a person clicked.

## Step 5: model policy

The `models:` block in the contract:

```yaml
models:
  approved:                       # <provider>:<id>, best first; no repeats
    - anthropic:claude-opus-5-5
    - anthropic:claude-sonnet-5-5
    - openrouter:x-ai/grok-4.7
  classes:
    <name>:
      require:                    # optional; all must hold
        tools: true               # the model calls tools
        effort: high              # the model accepts this effort level
        context: ">=200k"         # context window floor; k or m
        line: sonnet              # the model's line, as the catalog names it
        provider: anthropic       # anthropic or openrouter
      prefer: [capability]        # ranking keys, in order:
                                  # capability = position in approved:
                                  # cost = cheapest, newest = release date,
                                  # context = largest window
      binding: approved           # approved: the ranked winner, moves only
                                  # when the list does
                                  # follow-line: the newest active model of
                                  # the winner's line, approved or not
```

A step selects with one of two forms:

```yaml
model: { class: triage }
model: { pinned: 'anthropic:claude-opus-5-5', reason: 'the policy is subtle; use the best' }
```

A bare string is `model_literal`. A class the contract does not declare
is `model_class_unknown`. A pin outside `approved:` is
`model_exceeds_workspace`; a pin the catalog does not know is
`model_unknown`. A class no approved model satisfies is
`model_unresolvable`. All five are settle-time refusals, so a workflow
that cannot name its model never lands. Changing `models:` is a contract
change, which takes `admin`.

Resolution happens when the step starts, from the contract and the
catalog at `.state/models/catalog.json` alone. The catalog is a snapshot
of provider facts (lines, context, effort levels, cost, lifecycle) seeded
from the SDK and rewritten only by `ace models refresh`, which prints
every class whose resolution moved. `ace models` shows what each class
resolves to today. Which provider keys the host holds never changes the
answer: a class that resolves to a provider without a key fails the step
as `provider_not_configured`, naming the variable.

## Step 6: synced sources

The contract's `extractions:` names a connector; the host registers it:

```ts
const tickets: Connector = {
  source: 'tickets',
  async fetch({ target, etags }) {
    const open = await ticketSystem.list({ state: target });
    return {
      entries: open.map((t) => ({
        path: `${t.id}.md`,
        content: `# ${t.title}\n\nseverity: ${t.severity}\n\n${t.body}`,
        etag: t.updatedAt,
      })),
    };
  },
};
```

Sync runs as `system:sync`, on a timer (6h by default) or `ace sync`. The
entries land at `support/extracted/tickets/<path>`, readable and
searchable under the workspace's `read` scope, unwritable by anyone. The
fetch result is the whole truth for its target: entries that stop coming
back are deleted. Etags are passed back on the next fetch so a connector
can skip unchanged items. A connector that throws fails that target's
step (`connector_fetch_failed`) and the run goes on.

## Step 7: seeds

A seed is a directory holding workspaces plus a manifest:

```
my-org/
  seed.yaml
  support/
    WORKSPACE.md
    triage-policy.md
    tools/close-ticket.ts
    workflows/stale-ticket-close.yaml
```

```yaml
# my-org/seed.yaml
name: my-org
description: Support triage with a human-gated close.
users:                  # consumed only by the reference host's demo identity
  - id: alice
    scopes: [support, support-lead, admin]
  - id: bob
    scopes: [support]
```

`ace init <dir> --seed ./my-org` creates a repo and applies it;
`ace seed ./my-org` applies it to an existing repo. Applying is one
settle, one commit, through the same gate as a hand edit: the applier
must hold every scope the seed's contracts demand, every lint runs, and a
refused seed leaves nothing behind. Re-applying an applied seed stages
nothing. The `users:` block becomes `.state/users.json` for the demo
identity host and is ignored by the engine.

## The edit loop

```
ace read support/triage-policy.md       # the file as you see it: draft over shared
ace edit support/triage-policy.md       # $EDITOR on your private draft copy
ace diff                                # what your draft would change
ace settle -m "tighten auto-close"      # lint everything, then one commit
ace check                               # lint HEAD; explains any kind that failed to load
```

Settle stages your draft entries inside the named workspaces (all of them
by default), runs every lint and returns all findings at once, or lands
one fast-forward commit with `Asked-By` and `Acted-By` trailers. If HEAD
moved under you, the answer is `fast_forward_required`: reconcile and
settle again; nothing is retried for you. Drafts are private to the
principal; no one, and no agent step, can read another principal's draft.

Through `ace mcp` an agent does the same loop with the same verbs, as the
user it runs for, and gets the same refusals. Its commits say so:
`Acted-By: agent:<name> (as user:<id>)`, where the name is `--agent
<name>` if the host passed one and otherwise what the client calls
itself.

## Running it

```
ace --as alice dispatch support://stale-ticket-close -i '{"ticketId":"T-1042"}'
                                   # the AI proposes; the run parks on `decide`
ace --as bob inbox                 # empty: bob lacks support-lead
ace --as bob resume <askId> -i '{"decision":"approve"}'     # scope_denied
ace --as alice resume <askId> -i '{"decision":"approve"}'   # the tool closes T-1042
ace runs show <runId>              # who asked, what the AI said, who decided, what ran
ace cancel <runId>                 # ends a running or waiting run; its ask stops being answerable
```

One thing to know before the first dispatch: without a provider key the
reference CLI answers with a scripted model that only knows the default
seed's signoff step. Set `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`
on the engine host, in the environment or in a `.env` at the checkout
root, for any agent step of your own; the policy decides the model, the
key only opens the provider.

Every line of that log is a typed event in the run store: `run.started`,
`step.started`, `agent.model_resolved`, each `agent.model_call`,
`step.output`, `ask.parked`, `ask.answered` or `ask.expired`, the
`client.call` the tool made, its `tool.log` lines, `run.finished`. That is
the audit trail, and there is no other.

## Every refusal

Settle-time (returned together as `lint_failed`):

| code | means |
|---|---|
| `read_denied` | a staged file sits in a workspace whose `read` scope you lack |
| `write_denied` | you lack the workspace's `write` scope, or it has none and you lack `admin` |
| `admin_denied` | changing or deleting a `WORKSPACE.md` without the admin scope currently in git |
| `admin_not_held` | creating a `WORKSPACE.md` whose `admin` you do not hold |
| `missing_frontmatter` | a `WORKSPACE.md` without a valid YAML block |
| `invalid_frontmatter` | a wrong type or value in the contract, or a file outside any workspace |
| `boundary_deleted` | a `WORKSPACE.md` deleted without recreating the workspace in the same settle |
| `not_text` | not UTF-8 text |
| `too_large` | over 1 MiB |
| `generated_path` | a write under `extracted/` |
| `unregistered_connector` | `extractions.source` names no registered connector |
| `tool_filename` | tool `name` differs from the file stem |
| `tool_shape` | not exactly one `defineTool({...})` default export; also a tool throwing a plain `Error` at run time, which the log reports as the tool's defect, not the caller's |
| `tool_literals` | `name`/`description`/`scope`/`clients` not inline literals |
| `tool_import` | an import other than `zod` or `ace/tool`, or a banned identifier |
| `tool_scope_exceeds_workspace` | tool `scope` is not one the workspace declares |
| `tool_collision` | two kinds would share one URI |
| `workflow_invalid` | the YAML does not match the shape, a bad cron, a cycle, an unknown `depends` |
| `workflow_template_unresolved` | a `${{ }}` reference points at nothing declared |
| `workflow_name_mismatch` | workflow `name` differs from the file stem |
| `workflow_scope_missing` | no `scope:` list |
| `workflow_scope_not_held` | the settler lacks a scope the workflow declares |
| `agent_tools_not_route` | an agent's `tools:` lists a workflow |
| `model_literal` | `model:` is a bare string |
| `model_class_unknown` | the class is not in the workspace's `models.classes` |
| `model_exceeds_workspace` | a pin outside `models.approved` |
| `model_unknown` | a pin the catalog does not list |
| `model_unresolvable` | no approved model satisfies the class |
| `delegation_invalid` | a delegation file whose `from` is not the file stem, whose `until` is not a future ISO instant, or that names a kind outside its workspace, an unsettled workflow, or a step that is not a `humanOnly` ask |
| `delegation_not_yours` | settling a delegation for someone other than yourself, or settling your own through a machine surface |

Run-time (thrown from `resume`, returned as `status: failed` from
`dispatch`, or printed by the CLI):

| code | means |
|---|---|
| `provider_not_configured` | the resolved model's provider has no key on this host |
| `unknown_kind` | no route or workflow at that URI |
| `scope_denied` | the caller lacks the kind's scope, the ask's `answerScope`, or a tool's scope inside a run |
| `invalid_input` | input or answer does not match the schema, a bad JSON flag, a draft conflict, an agent step out of budget or missing its schema twice, or a provider rejecting the request (bad key, unknown id) |
| `invalid_principal` | not `user:<id>` or `system:<name>`; `grant:` is reserved and refused |
| `client_not_allowlisted` | a tool called a client row outside its `clients` |
| `human_resume_only` | a non-user principal answering a `humanOnly` ask, or a machine surface doing so without a live delegation from the user it wears |
| `already_answered` | the ask was consumed |
| `ask_expired` | the deadline passed; the run ended `expired` |
| `fast_forward_required` | HEAD moved since your draft was reconciled |
| `lint_failed` | the settle result that carries the list above |
| `host_missing` | `Engine.create` without all four hosts, or no `git` on PATH |
| `connector_fetch_failed` | a connector threw during sync |
| `model_call_failed` | the provider was unreachable or answered 429/5xx; retry |
| `seed_invalid` | no `seed.yaml`, or one without `name` and `description` |
| `run_not_found` | no such run or ask |

Every one of these arrives as `{ code, message, hint }`, and the hint
says what to do next. If a hint ever fails to, that is a bug worth
reporting.
