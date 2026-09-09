// The engine's commands over MCP — every tool call acts as ONE fixed principal.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { EngineError, type Engine } from '@ace-ai/sdk';
import { z } from 'zod';

const SERVER_INFO = { name: 'ace', version: '0.0.1' };

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(body: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
}

// An engine refusal is a RESULT the agent should read, not a protocol failure.
function refusal(e: unknown): ToolResult {
  const envelope =
    e instanceof EngineError
      ? e.toJSON()
      : { code: 'invalid_input', message: e instanceof Error ? e.message : String(e), hint: '' };
  return { content: [{ type: 'text', text: JSON.stringify(envelope, null, 2) }], isError: true };
}

function guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  return fn().catch((e: unknown) => refusal(e));
}

// Builds the MCP server over an engine; `principal` is who every call acts as.
export function createMcpServer(engine: Engine, principal: string): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    'read',
    {
      description:
        `Read one file as ${principal} (draft over shared). Unreadable and absent look the same.`,
      inputSchema: { path: z.string().describe('repo-relative path, e.g. qa/release-policy.md') },
    },
    ({ path }) =>
      guarded(async () => {
        const content = await engine.read(principal, path);
        if (content === null) {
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
    { description: `List every file ${principal} can read.`, inputSchema: {} },
    () => guarded(async () => ok({ files: await engine.listFiles(principal) })),
  );

  server.registerTool(
    'search',
    {
      description: `Search file contents ${principal} can read; returns path/line hits.`,
      inputSchema: { query: z.string().describe('substring to look for') },
    },
    ({ query }) => guarded(async () => ok({ hits: await engine.search(principal, query) })),
  );

  server.registerTool(
    'list_kinds',
    {
      description: `List the tools and workflows ${principal} may dispatch — visible = callable.`,
      inputSchema: {},
    },
    () => guarded(async () => ok({ kinds: await engine.list(principal) })),
  );

  server.registerTool(
    'dispatch',
    {
      description:
        `Run a tool or workflow as ${principal}. May finish, fail, or PARK on a human ask — ` +
        'a waiting result carries the askId and the answer schema.',
      inputSchema: {
        uri: z.string().describe('kind uri, e.g. qa://release-signoff'),
        input: z.record(z.string(), z.unknown()).optional().describe('input for the kind'),
      },
    },
    ({ uri, input }) =>
      guarded(async () => ok(await engine.dispatch(uri, input ?? {}, principal))),
  );

  server.registerTool(
    'resume',
    {
      description:
        `Answer a waiting ask as ${principal}. A human-only ask refuses machine principals; ` +
        'an ask meant for someone else refuses you.',
      inputSchema: {
        askId: z.string().describe('the askId from a waiting dispatch'),
        answer: z.record(z.string(), z.unknown()).optional().describe('answer matching the ask schema'),
      },
    },
    ({ askId, answer }) =>
      guarded(async () => ok(await engine.resume(askId, answer ?? {}, principal))),
  );

  server.registerTool(
    'runs',
    { description: 'List all runs (id, kind, status, who asked).', inputSchema: {} },
    () => guarded(async () => ok({ runs: await engine.runs() })),
  );

  server.registerTool(
    'run_events',
    {
      description: 'The full event log of one run — the whole story, one log.',
      inputSchema: { runId: z.string().describe('run id from dispatch or runs') },
    },
    ({ runId }) => guarded(async () => ok({ runId, events: await engine.runEvents(runId) })),
  );

  return server;
}
