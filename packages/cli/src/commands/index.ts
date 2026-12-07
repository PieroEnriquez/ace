// The `ace` dispatcher: parse argv, route to one command file, return the exit code.

import {
  ContentRepo,
  EngineError,
  findBoundaries,
  isWorkspaceMd,
  type Boundary,
  type DispatchResult,
  type LintError,
  type RunEvent,
} from '@ace-ai/sdk';
import { buildContext, resolveRepoPath, type CliContext } from '../context.js';
import { cmdCancel } from './cancel.js';
import { cmdCheck } from './check.js';
import { cmdDiff } from './diff.js';
import { cmdDispatch } from './dispatch.js';
import { cmdEdit } from './edit.js';
import { cmdInbox } from './inbox.js';
import { cmdInit } from './init.js';
import { cmdList } from './list.js';
import { cmdMcp } from './mcp.js';
import { cmdModels } from './models.js';
import { cmdRead } from './read.js';
import { cmdResume } from './resume.js';
import { cmdRpc } from './rpc.js';
import { cmdRuns } from './runs.js';
import { cmdSearch } from './search.js';
import { cmdSeed } from './seed.js';
import { cmdSettle } from './settle.js';
import { cmdSync } from './sync.js';

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

const consoleIo: Io = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

export const HELP = `ace — the ace reference CLI

usage: ace [--as <user>] <command> [args]

  init [dir] [--seed <name|dir>]  scaffold a repo by applying a seed (default: the demo)
  seed <dir>                      apply a seed to the existing repo
  read <path>                     print a file as the current user sees it (draft over shared)
  edit <path>                     open $EDITOR on the draft copy
  diff                            show the draft
  settle -m <msg> [ws..]          settle the draft
  check                           lint HEAD: every kind that failed to load, and why
  models [refresh]                each workspace's model classes and what they resolve to;
                                  refresh pulls the providers' lists and names what moved
  list                            kinds the current user can dispatch
  search <query>                  grep over what the current user can read
  sync [workspace]                run connector sync now (all workspaces if omitted)
  dispatch <uri> [-i '{json}']    run a kind; prints run id and status
  runs [show <id>]                list runs / print a run's event log
  resume <askId> [-i '{json}']    answer a waiting ask
  inbox                           asks waiting on the current user, soonest-expiring first
  cancel <runId>                  cancel a run
  rpc [--port <n>] [--host <a>]   the engine's commands over HTTP, on loopback unless --host says otherwise
  mcp [--agent <name>]            the engine's commands over MCP stdio, acting as the current user

The repo is the current directory, or ACE_REPO when set. --as picks a demo
user from the repo's user list (default: the first user; for init, the first
unrevoked user holding a scope).`;

export function invalidInput(message: string, hint: string): EngineError {
  return new EngineError('invalid_input', message, hint);
}

// Removes `<flag> <value>` from anywhere in the vector; a dangling flag is an error.
export function takeValue(
  argv: readonly string[],
  flag: string,
): { rest: string[]; value?: string } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== flag) {
      rest.push(argv[i]!);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      throw invalidInput(`${flag} needs a value`, `Pass ${flag} <value>, or drop the flag.`);
    }
    value = next;
    i++;
  }
  return value === undefined ? { rest } : { rest, value };
}

// `--as <id>`, accepted anywhere in the vector.
export function extractAs(argv: readonly string[]): { rest: string[]; as?: string } {
  const { rest, value } = takeValue(argv, '--as');
  return value === undefined ? { rest } : { rest, as: value };
}

export function takeJson(argv: readonly string[]): { rest: string[]; input: unknown } {
  const { rest, value } = takeValue(argv, '-i');
  if (value === undefined) return { rest, input: {} };
  try {
    return { rest, input: JSON.parse(value) as unknown };
  } catch (e) {
    throw invalidInput(
      `-i is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
      `Pass a JSON value, e.g. -i '{"orderId":"o-1"}'.`,
    );
  }
}

export function formatEngineError(e: { code: string; message: string; hint: string }): string {
  return `${e.code}: ${e.message} (${e.hint})`;
}

function formatLintError(e: LintError): string {
  return `${e.code} ${e.path}: ${e.message} (${e.hint})`;
}

// EVERY lint error prints, never just the first.
export function printLintErrors(errors: LintError[], io: Io): void {
  io.err(`lint failed — ${errors.length} error(s):`);
  for (const e of errors) io.err(formatLintError(e));
}

// The AI's judgment is the product: surface every agent step's output.
export function renderAiProgress(events: RunEvent[], afterLastAnswer = false): string[] {
  let from = 0;
  if (afterLastAnswer) {
    for (let i = 0; i < events.length; i++) if (events[i]!.type === 'ask.answered') from = i + 1;
  }
  const agentSteps = new Set(
    events.map((e) => (e.type === 'agent.model_call' ? String(e.data['step']) : '')).filter(Boolean),
  );
  const lines: string[] = [];
  for (const e of events.slice(from)) {
    if (e.type === 'step.output' && agentSteps.has(String(e.data['step']))) {
      lines.push(`AI ${String(e.data['step'])} → ${JSON.stringify(e.data['output'])}`);
    }
  }
  return lines;
}

export function printDispatchResult(result: DispatchResult, io: Io): number {
  if (result.status === 'done') {
    io.out(`run ${result.runId} done`);
    io.out(JSON.stringify(result.output, null, 2));
    return 0;
  }
  if (result.status === 'waiting') {
    io.out(`run ${result.runId} waiting`);
    io.out(`ask ${result.ask.askId} — answer schema: ${JSON.stringify(result.ask.schema)}`);
    io.out(`answer with: ace resume ${result.ask.askId} -i '<answer json>'`);
    return 0;
  }
  io.err(`run ${result.runId} ${result.status}`);
  io.err(formatEngineError(result.error));
  return 1;
}

export async function loadBoundaries(repo: ContentRepo): Promise<Boundary[]> {
  const head = await repo.headSha();
  const wsFiles = new Map<string, string>();
  for (const rel of await repo.listFiles(head)) {
    if (!isWorkspaceMd(rel)) continue;
    const content = await repo.readAt(head, rel);
    if (content !== null) wsFiles.set(rel, content);
  }
  return findBoundaries(wsFiles).boundaries;
}

export async function withContext(
  as: string | undefined,
  fn: (ctx: CliContext) => Promise<number>,
): Promise<number> {
  const ctx = await buildContext(resolveRepoPath(), as);
  try {
    return await fn(ctx);
  } finally {
    await ctx.engine.close();
  }
}

// The CLI: parse, execute, return the exit code — never process.exit.
export async function run(argv: readonly string[], io: Io = consoleIo): Promise<number> {
  try {
    const { rest, as } = extractAs(argv);
    const [cmd, ...args] = rest;

    // Bare `ace` is a person asking what this is — help, not an error.
    if (cmd === undefined) {
      io.out(HELP);
      return 0;
    }
    if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
      io.out(HELP);
      return 0;
    }

    switch (cmd) {
      case 'init':
        return await cmdInit(args, as, io);
      case 'seed':
        return await cmdSeed(args, as, io);
      case 'read':
        return await cmdRead(args, as, io);
      case 'edit':
        return await cmdEdit(args, as, io);
      case 'diff':
        return await cmdDiff(as, io);
      case 'settle':
        return await cmdSettle(args, as, io);
      case 'check':
        return await cmdCheck(as, io);
      case 'models':
        return await cmdModels(args, as, io);
      case 'list':
        return await cmdList(as, io);
      case 'search':
        return await cmdSearch(args, as, io);
      case 'sync':
        return await cmdSync(args, as, io);
      case 'dispatch':
        return await cmdDispatch(args, as, io);
      case 'runs':
        return await cmdRuns(args, as, io);
      case 'resume':
        return await cmdResume(args, as, io);
      case 'inbox':
        return await cmdInbox(as, io);
      case 'cancel':
        return await cmdCancel(args, as, io);
      case 'rpc':
        return await cmdRpc(args, as, io);
      case 'mcp':
        return await cmdMcp(args, as, io);
      default:
        io.err(`unknown command: ${cmd}`);
        io.out(HELP);
        return 1;
    }
  } catch (e) {
    if (e instanceof EngineError) {
      io.err(formatEngineError(e.toJSON()));
    } else {
      io.err(e instanceof Error ? e.message : String(e));
    }
    return 1;
  }
}
