// The engine's commands over MCP — every tool call acts as ONE fixed principal,
// and the surface declares itself a machine: the engine refuses a machine's
// answer to a human-only ask no matter whose name the call wears.

import { McpServer } from '@modelcontextprotocol/server';
import { EngineError, type Engine, type Surface } from '@ace-ai/sdk';
import { z } from 'zod';

const SERVER_INFO = { name: 'ace', version: '0.0.1' };

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};

// The same body twice: structured for clients that read it, and as compact
// JSON text for the ones that only show the model `content`.
function ok(body: object): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: { ...body } };
}

// An engine refusal is a RESULT the agent should read, not a protocol failure.
function refusal(e: unknown): ToolResult {
  const envelope =
    e instanceof EngineError
      ? e.toJSON()
      : { code: 'invalid_input', message: e instanceof Error ? e.message : String(e), hint: '' };
  return { ...ok(envelope), isError: true };
}

function guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  return fn().catch((e: unknown) => refusal(e));
}

// Builds the MCP server over an engine; `principal` is who every call acts
// as. `agent` names the machine for the record; unset, it is whatever the
// connecting client calls itself.
export function createMcpServer(engine: Engine, principal: string, agent?: string): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      `Every call acts as ${principal}, with exactly that user's authority, and is recorded as an agent acting for them. Edits go to a private ` +
      'draft (write, delete) and reach shared state only through settle, which checks scopes and ' +
      'lints, and lists every refusal at once. dispatch may park on a human ask: tell the user, ' +
      'who answers it from a surface a person operates; resume here only when pending_asks shows ' +
      '`delegated: true`. A result with isError carries { code, message, hint }; the hint says what to do.',
  });

  const surface = (): Surface => {
    const declared = agent ?? server.server.getClientVersion()?.name;
    const name = declared?.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    return { via: 'machine', ...(name !== undefined && name !== '' ? { agent: name } : {}) };
  };

  // What each tool may touch, said the way clients ask: nothing here reaches
  // past the engine (openWorld false); dispatch and resume may run tools
  // with real side effects, so they are the two that are not merely additive.
  const reads = { readOnlyHint: true, openWorldHint: false } as const;
  const drafts = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
  const acts = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

  server.registerTool(
    'read',
    {
      annotations: reads,
      description:
        `Read one file as ${principal} (draft over shared). Unreadable and absent look the same.`,
      inputSchema: z.object({ path: z.string().describe('repo-relative path, e.g. qa/release-policy.md') }),
    },
    ({ path }) =>
      guarded(async () => {
        const content = await engine.read(principal, path);
        if (content === null) {
          // read_denied here, run_not_found over HTTP (for its 404): both mean
          // "nothing readable at that path" and neither says which.
          return refusal(
            new EngineError(
              'read_denied',
              `no readable file at ${path}`,
              'Unreadable and absent look the same; check the path and your scopes.',
            ),
          );
        }
        return ok({ path, content });
      }),
  );

  server.registerTool(
    'list_files',
    { annotations: reads, description: `List every file ${principal} can read.`, inputSchema: z.object({}) },
    () => guarded(async () => ok({ files: await engine.listFiles(principal) })),
  );

  server.registerTool(
    'search',
    {
      annotations: reads,
      description: `Search file contents ${principal} can read; returns path/line hits.`,
      inputSchema: z.object({ query: z.string().describe('substring to look for') }),
    },
    ({ query }) => guarded(async () => ok({ hits: await engine.search(principal, query) })),
  );

  server.registerTool(
    'write',
    {
      annotations: drafts,
      description:
        `Write one file into ${principal}'s private draft. Nothing is shared until settle, ` +
        'where write authority is checked.',
      inputSchema: z.object({
        path: z.string().describe('repo-relative path, e.g. qa/release-policy.md'),
        content: z.string().describe('the whole file, replacing what the draft held'),
      }),
    },
    ({ path, content }) =>
      guarded(async () => {
        await engine.write(principal, path, content);
        return ok({ written: path });
      }),
  );

  server.registerTool(
    'delete',
    {
      annotations: drafts,
      description: `Mark one file for deletion in ${principal}'s draft; settle makes it real.`,
      inputSchema: z.object({ path: z.string().describe('repo-relative path') }),
    },
    ({ path }) =>
      guarded(async () => {
        await engine.delete(principal, path);
        return ok({ deleted: path });
      }),
  );

  server.registerTool(
    'diff',
    {
      annotations: reads,
      description:
        `${principal}'s draft: each path with the shared content beside the drafted one ` +
        '(shared null = new file, content null = deletion).',
      inputSchema: z.object({}),
    },
    () => guarded(async () => ok({ files: await engine.draft(principal) })),
  );

  // A lint refusal is a RESULT the agent must read and fix, so it is flagged
  // isError but carries every finding — same philosophy as refusal().
  server.registerTool(
    'settle',
    {
      annotations: acts,
      description:
        `Settle ${principal}'s draft into one commit for the named workspaces. The one write ` +
        'path: scopes are checked per workspace and every lint rule runs; a refusal lists ALL ' +
        'findings at once.',
      inputSchema: z.object({
        message: z.string().describe('commit message, one line on what this change is about'),
        workspaces: z.array(z.string()).describe('workspace leaf names to settle, e.g. ["qa"]'),
        files: z.array(z.string()).optional().describe('rel-path allowlist; default all drafted'),
      }),
    },
    ({ message, workspaces, files }) =>
      guarded(async () => {
        const r = await engine.settle({
          principal,
          workspaces,
          message,
          ...surface(),
          ...(files !== undefined ? { files } : {}),
        });
        return r.ok ? ok(r) : { ...ok(r), isError: true };
      }),
  );

  server.registerTool(
    'list_kinds',
    {
      annotations: reads,
      description: `List the tools and workflows ${principal} may dispatch — visible = callable.`,
      inputSchema: z.object({}),
    },
    () => guarded(async () => ok({ kinds: await engine.list(principal) })),
  );

  server.registerTool(
    'dispatch',
    {
      annotations: acts,
      description:
        `Run a tool or workflow as ${principal}. May finish, fail, or PARK on a human ask — ` +
        'a waiting result carries the askId and the answer schema.',
      inputSchema: z.object({
        uri: z.string().describe('kind uri, e.g. qa://release-signoff'),
        input: z.record(z.string(), z.unknown()).optional().describe('input for the kind'),
      }),
    },
    ({ uri, input }) =>
      guarded(async () => ok(await engine.dispatch(uri, input ?? {}, principal, surface()))),
  );

  server.registerTool(
    'pending_asks',
    {
      annotations: reads,
      description:
        `The asks ${principal} holds the answer scope for, soonest-expiring first. ` +
        'A human-only ask is listed so you can tell the user about it; you may answer it ' +
        'yourself only when `delegated` is true.',
      inputSchema: z.object({}),
    },
    () => guarded(async () => ok({ asks: await engine.asks(principal) })),
  );

  server.registerTool(
    'resume',
    {
      annotations: acts,
      description:
        `Answer a waiting ask as ${principal}. This is a machine surface: a human-only ask ` +
        'refuses every answer sent through it unless the user has settled a delegation ' +
        'naming that step (pending_asks shows `delegated: true`) — otherwise the user ' +
        'answers it from the CLI or chat. An ask meant for someone else refuses you.',
      inputSchema: z.object({
        askId: z.string().describe('the askId from a waiting dispatch'),
        answer: z.record(z.string(), z.unknown()).optional().describe('answer matching the ask schema'),
      }),
    },
    ({ askId, answer }) =>
      guarded(async () =>
        ok(await engine.resume(askId, answer ?? {}, principal, surface())),
      ),
  );

  server.registerTool(
    'runs',
    { annotations: reads, description: 'List all runs (id, kind, status, who asked).', inputSchema: z.object({}) },
    () => guarded(async () => ok({ runs: await engine.runs() })),
  );

  server.registerTool(
    'run_events',
    {
      annotations: reads,
      description: 'The full event log of one run — the whole story, one log.',
      inputSchema: z.object({ runId: z.string().describe('run id from dispatch or runs') }),
    },
    ({ runId }) => guarded(async () => ok({ runId, events: await engine.runEvents(runId) })),
  );

  return server;
}
