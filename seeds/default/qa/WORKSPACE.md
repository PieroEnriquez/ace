---
name: qa
description: The QA team's release policy, signoff tooling, and synced test reports.
admin: admin
write: qa
extractions:
  - source: test-reports
    targets: ["runs:latest"]
models:
  approved:
    - openrouter:openai/gpt-6-luna
    - anthropic:claude-sonnet-5-5
    - anthropic:claude-opus-5-5
  classes:
    reasoning:
      require: { tools: true, line: sonnet }
      prefer: [capability]
      binding: follow-line
    execution:
      require: { tools: true }
      prefer: [capability]
      binding: approved
    utility:
      require: { tools: true }
      prefer: [cost]
      binding: follow-line
---

# QA

Every project needs QA, and everything the QA team works from lives here:
the release policy the team (and its agents) must follow, the
`approve-release` tool that tags an approved release through the CI client,
and the `release-signoff` workflow that ties assessment, human approval, and
execution together. The `weekly-policy-review` workflow is the scheduled
chore: every Monday at 09:00 the engine dispatches it as `system:cron`, and
it parks a human-only ask that `qa` holders find in their inbox — approve
means the policy still holds, reject means it needs revision.

Reading is org-wide — anyone can look up the policy. Writing requires the
`qa` scope; this contract itself moves only with `admin`.

The `models:` block is the team's model policy. `approved:` is the order the
team stands behind, first is the default. Each class says what a kind of step
needs and how a newer model is adopted: `execution`, the class the signoff
runs on, takes the first approved model and moves only when the list does;
`reasoning` follows the sonnet line, so the next sonnet is taken the day the
catalog lists it; `utility` is the cheapest approved model that calls tools.
A workflow step names a class, or pins an approved model with a reason; it
cannot name anything else.

The latest test reports are synced read-only into `extracted/test-reports/`
— edit them in the CI system, never here.
