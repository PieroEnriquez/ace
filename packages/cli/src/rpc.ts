// The engine's commands over HTTP — an RPC surface, bearer = demo user id.

import { Buffer } from 'node:buffer';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EngineError, type Engine } from '@ace-ai/sdk';

const MAX_BODY_BYTES = 1024 * 1024;
const BEARER = /^Bearer\s+([a-z0-9-]{1,64})$/;

interface ErrorEnvelope {
  code: string;
  message: string;
  hint: string;
}

// HTTP status for an engine error code — 4xx always; never a 5xx mask.
function statusFor(code: string): number {
  switch (code) {
    case 'invalid_principal':
      return 401;
    case 'scope_denied':
    case 'read_denied':
    case 'write_denied':
    case 'admin_denied':
    case 'human_resume_only':
      return 403;
    case 'unknown_kind':
    case 'run_not_found':
      return 404;
    case 'already_answered':
    case 'ask_expired':
      return 409;
    default:
      return 400;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res: ServerResponse, envelope: ErrorEnvelope): void {
  sendJson(res, statusFor(envelope.code), envelope);
}

function envelopeOf(e: unknown): ErrorEnvelope {
  if (e instanceof EngineError) return e.toJSON();
  return {
    code: 'invalid_input',
    message: e instanceof Error ? e.message : String(e),
    hint: 'The request could not be served; check the path and body against the routes.',
  };
}

// `Authorization: Bearer <demo user id>` → `user:<id>`, or null.
function principalFrom(req: IncomingMessage): string | null {
  const match = BEARER.exec(req.headers.authorization ?? '');
  return match === null ? null : `user:${match[1]!}`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new EngineError(
        'too_large',
        `request body exceeds ${MAX_BODY_BYTES} bytes`,
        'Send less; the whole system caps content at 1 MiB.',
      );
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return {};
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new EngineError(
      'invalid_input',
      'request body is not valid JSON',
      'POST a JSON object matching the route, e.g. {"uri":"...","input":{}}.',
    );
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new EngineError(
      'invalid_input',
      'request body must be a JSON object',
      'POST a JSON object matching the route, e.g. {"uri":"...","input":{}}.',
    );
  }
  return doc as Record<string, unknown>;
}

async function handle(
  engine: Engine,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const principal = principalFrom(req);
  if (principal === null) {
    sendError(res, {
      code: 'invalid_principal',
      message: 'missing or malformed Authorization header',
      hint: 'Send `Authorization: Bearer <demo user id>`, e.g. `Bearer alice`.',
    });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  const path = url.pathname;

  if (method === 'GET' && path.startsWith('/files/')) {
    const rel = decodeURIComponent(path.slice('/files/'.length));
    const content = await engine.read(principal, rel);
    if (content === null) {
      // Denied and absent are the same null; run_not_found is borrowed for its 404 mapping.
      sendError(res, {
        code: 'run_not_found',
        message: `no readable file at ${rel}`,
        hint: 'Unreadable and absent look the same; check the path and your scopes.',
      });
      return;
    }
    sendJson(res, 200, { path: rel, content });
    return;
  }

  if (method === 'GET' && path === '/list') {
    sendJson(res, 200, { files: await engine.listFiles(principal) });
    return;
  }

  if (method === 'GET' && path === '/search') {
    const q = url.searchParams.get('q');
    if (q === null || q === '') {
      throw new EngineError('invalid_input', 'search needs ?q=<query>', 'GET /search?q=release.');
    }
    sendJson(res, 200, { hits: await engine.search(principal, q) });
    return;
  }

  if (method === 'GET' && path === '/kinds') {
    sendJson(res, 200, { kinds: await engine.list(principal) });
    return;
  }

  if (method === 'POST' && path === '/dispatch') {
    const body = await readJsonBody(req);
    const uri = body['uri'];
    if (typeof uri !== 'string') {
      throw new EngineError(
        'invalid_input',
        'dispatch needs a string `uri`',
        'POST {"uri":"qa://approve-release","input":{...}}.',
      );
    }
    sendJson(res, 200, await engine.dispatch(uri, body['input'] ?? {}, principal));
    return;
  }

  if (method === 'POST' && path === '/resume') {
    const body = await readJsonBody(req);
    const askId = body['askId'];
    if (typeof askId !== 'string') {
      throw new EngineError(
        'invalid_input',
        'resume needs a string `askId`',
        'POST {"askId":"...","answer":{...}}; the askId came with the waiting dispatch.',
      );
    }
    sendJson(res, 200, await engine.resume(askId, body['answer'] ?? {}, principal));
    return;
  }

  if (method === 'GET' && path === '/runs') {
    sendJson(res, 200, { runs: await engine.runs() });
    return;
  }

  if (method === 'GET' && path.startsWith('/runs/')) {
    const runId = decodeURIComponent(path.slice('/runs/'.length));
    sendJson(res, 200, { runId, events: await engine.runEvents(runId) });
    return;
  }

  sendError(res, {
    code: 'invalid_input',
    message: `no route ${method} ${path}`,
    hint: 'Routes: GET /files/<rel>, /list, /search?q=, /kinds, /runs, /runs/<id>; POST /dispatch, /resume.',
  });
}

// The server, not yet listening — the caller picks the port and lifecycle.
export function createCliServer(engine: Engine): Server {
  return createServer((req, res) => {
    void handle(engine, req, res).catch((e: unknown) => {
      if (!res.headersSent) sendError(res, envelopeOf(e));
      else res.end();
    });
  });
}
