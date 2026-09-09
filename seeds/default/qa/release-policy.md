# Release policy

- A release ships only when **every critical suite is green** on the exact
  commit being tagged — a green run on a nearby commit does not count.
- Zero open severity-1 bugs against the release candidate. Severity-2 and
  below ship with a written note in the signoff, never silently.
- The flaky rate across the candidate's test runs stays **under 2%**. A
  suite quarantined to get under the bar counts as a failing suite.
- Every release needs an explicit human signoff recorded in the run — a
  recommendation alone never tags a release, and the signer is named.
- A hold is not a failure: when in doubt, hold, write down why, and re-run
  the signoff once the blocker is resolved.
