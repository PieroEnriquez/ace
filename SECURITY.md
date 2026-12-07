# Security

## Reporting a vulnerability

Report it privately through GitHub: the repository's **Security** tab,
**Report a vulnerability**. Please do not open a public issue for
something exploitable. Say what you did, what happened, and what you
expected the engine to refuse; a failing test is the best report there is.

## What the engine promises

These are the boundaries a report should be measured against. Each is
enforced in code and covered by tests under `tests/`.

- **One write path.** Shared state changes only through settle, which
  checks the settler's scopes and every lint rule, or through the engine's
  own sync commit.
- **Scopes only narrow.** A run holds the scopes its dispatcher held at
  dispatch; a tool or workflow never holds more than its workspace grants.
- **A human-only ask is answered by a person**, or by a machine that
  person delegated that exact step to, in a settled file.
- **A tool reaches the outside only through client rows** the host wired,
  and only the rows it lists.

## What it does not promise

- **Tool isolation is a process, not a VM.** A tool runs in a child
  process under Node's permission model with an empty environment: no
  files, no network, no child processes, nothing but client calls the
  engine checks. Node does not offer that model as a defence against
  hostile code, and the child shares the host's kernel and has no memory
  or time limit. So a tool can still burn the host's CPU, and a Node or
  V8 escape is an escape to the host. Review what settles under `tools/`,
  and run tools you cannot review inside an isolated VM.
- **The reference surfaces are a demo host.** `ace rpc` takes a bare user
  id as its bearer and listens on loopback for that reason. Put real
  authentication in front of it before it leaves the machine.
- **Model output is untrusted.** What a model reads from files or tools
  can try to steer it. The engine's answer is that a steered model still
  holds only the run's scopes and still cannot answer a human-only ask.
