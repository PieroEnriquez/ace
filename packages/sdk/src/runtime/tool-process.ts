/**
 * The engine's side of the tool boundary. A tool never runs in the engine:
 * every describe, parse and run forks tool-host under Node's permission
 * model with an empty environment, and talks to it over the message
 * channel. What the child may read is its own two files; what it may do to
 * the world is ask this side for a client call, which goes through the
 * same ctx the runner built (allowlist, event log) as before.
 *
 * One process per call: a tool keeps nothing between calls, so nothing one
 * caller's run left behind is there for the next.
 *
 * This is process isolation, not a sandbox to stake a tenant boundary on:
 * the child shares the host's kernel, clock and CPU. A host that runs
 * tools it does not review should put this same protocol inside an
 * isolated VM.
 */

import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EngineError } from '../errors.js';
import type { ToolCtx } from './tool-runtime.js';

/** A compiled tool as the engine holds it: facts read from the module, and
 *  two ways to ask the module something, each in its own process. */
export interface LoadedTool {
  name: string;
  description: string;
  scope: string;
  clients: string[];
  /** JSON Schema of the input, for a model's tool definition. */
  inputSchema: object;
  parse(input: unknown): Promise<{ success: true; data: unknown } | { success: false; message: string }>;
  run(input: unknown, ctx: ToolCtx): Promise<unknown>;
}

export interface ToolFacts {
  isObject: boolean;
  name: unknown;
  description: unknown;
  scope: unknown;
  clients: unknown;
  runnable: boolean;
  inputSchema: object;
}

type Request = { op: 'describe' } | { op: 'parse'; input: unknown } | { op: 'run'; input: unknown };
type Failure = { code?: string; message: string; hint?: string };

function hostPath(): string {
  const js = fileURLToPath(new URL('./tool-host.js', import.meta.url));
  return existsSync(js) ? js : fileURLToPath(new URL('./tool-host.ts', import.meta.url));
}

/** One request to one fresh tool process. Rejects with what the tool threw
 *  (its code and hint kept), or `tool_shape` when the module would not
 *  load or the process died without answering. */
export function askTool(bundle: string, request: Request, ctx?: ToolCtx): Promise<unknown> {
  const host = hostPath();
  const child = fork(host, [pathToFileURL(bundle).href], {
    execArgv: [
      '--permission',
      `--allow-fs-read=${host}`,
      `--allow-fs-read=${bundle}`,
    ],
    env: {},
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      child.kill();
      fn();
    };

    child.on('message', (message: any) => {
      if (message?.type === 'log') {
        ctx?.log(String(message.msg));
        return;
      }
      if (message?.type === 'client') {
        const call = ctx?.clients[String(message.row)];
        const reply = (body: object): void => {
          if (child.connected) child.send({ type: 'client.result', id: message.id, ...body });
        };
        if (call === undefined) {
          reply({ ok: false, error: { code: 'client_not_allowlisted', message: `client row ${JSON.stringify(message.row)} is not in this tool's clients`, hint: 'List the row in the tool clients, and register it in the app.' } });
          return;
        }
        call(String(message.method), message.args).then(
          (value) => reply({ ok: true, value }),
          (e: unknown) => {
            const duck = e as Failure;
            reply({ ok: false, error: { code: duck?.code, message: duck?.message ?? String(e), hint: duck?.hint } });
          },
        );
        return;
      }
      if (message?.type !== 'done') return;
      if (message.ok === true) {
        finish(() => resolve(message.value));
        return;
      }
      const failure = message.error as Failure;
      finish(() =>
        reject(
          message.stage === 'load'
            ? new EngineError('tool_shape', `the tool module failed to evaluate: ${failure.message}`, 'The tool module must evaluate to a clean defineTool default export, without touching anything outside ctx.')
            : Object.assign(new Error(failure.message), failure),
        ),
      );
    });
    child.on('error', (e) => finish(() => reject(e)));
    child.on('exit', (code, signal) =>
      finish(() =>
        reject(
          new EngineError(
            'tool_shape',
            `the tool process ended before answering (${signal ?? `exit ${code}`})`,
            'A tool answers by returning from run; it may not end the process or outgrow its memory.',
          ),
        ),
      ),
    );
    child.send({ type: 'request', request });
  });
}

export function loadedTool(bundle: string, facts: ToolFacts & { name: string; description: string; scope: string; clients: string[] }): LoadedTool {
  return {
    name: facts.name,
    description: facts.description,
    scope: facts.scope,
    clients: facts.clients,
    inputSchema: facts.inputSchema,
    parse: (input) => askTool(bundle, { op: 'parse', input }) as ReturnType<LoadedTool['parse']>,
    run: (input, ctx) => askTool(bundle, { op: 'run', input }, ctx),
  };
}
