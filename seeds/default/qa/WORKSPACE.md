---
name: qa
description: The QA team's release policy, signoff tooling, and synced test reports.
admin: admin
write: qa
extractions:
  - source: test-reports
    targets: ["runs:latest"]
---

# QA

Every project needs QA, and everything the QA team works from lives here:
the release policy the team (and its agents) must follow, the
`approve-release` tool that tags an approved release through the CI client,
and the `release-signoff` workflow that ties assessment, human approval, and
execution together.

Reading is org-wide — anyone can look up the policy. Writing requires the
`qa` scope; this contract itself moves only with `admin`.

The latest test reports are synced read-only into `extracted/test-reports/`
— edit them in the CI system, never here.
