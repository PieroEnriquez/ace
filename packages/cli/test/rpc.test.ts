// The RPC surface over a real seeded engine: a bearer names the user, the
// body says whether a machine is calling, and every refusal is the engine's
// own envelope with a 4xx — the same beats as the MCP tests, over HTTP.

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Engine,
  FileIdentityHost,
  FileRunStore,
  ScriptedModel,
  makeClientsHost,
  writeUsersFile,
} from '@ace-ai/sdk';
import { demoCiRows, releaseDemoScript, testReportsConnector } from '../src/demo.js';
import { createCliServer } from '../src/rpc.js';

const SEED_DIR = fileURLToPath(new URL('../../../seeds/default', import.meta.url));

let tmp: string;
let engine: Engine;
let server: Server;
let base: string;

interface Reply {
  status: number;
  body: unknown;
}

async function call(
  user: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (user !== null) headers['authorization'] = `Bearer ${user}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

async function parkSignoff(): Promise<string> {
  const { status, body } = await call('alice', 'POST', '/dispatch', {
    uri: 'qa://release-signoff',
    input: { version: '1.4.0' },
  });
  expect(status).toBe(200);
  const dispatched = body as { status: string; ask: { askId: string } };
  expect(dispatched.status).toBe('waiting');
  return dispatched.ask.askId;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'ace-rpc-'));
  const repoDir = join(tmp, 'repo');
  await mkdir(repoDir, { recursive: true });
  const usersFile = await writeUsersFile(join(tmp, 'host'), [
    { id: 'alice', scopes: ['qa', 'admin'] },
    { id: 'bob', scopes: [] },
  ]);
  engine = await Engine.create({
    repoPath: repoDir,
    hosts: {
      identity: new FileIdentityHost(usersFile),
      clients: makeClientsHost(demoCiRows()),
      model: new ScriptedModel(releaseDemoScript()),
      runs: new FileRunStore(join(tmp, 'runstore')),
    },
    connectors: [testReportsConnector()],
    syncEveryMs: 0,
  });
  await engine.applySeed(SEED_DIR, 'user:alice');

  server = createCliServer(engine);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await engine.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('ace rpc', () => {
  it('a missing bearer is the invalid_principal envelope, 401', async () => {
    const { status, body } = await call(null, 'GET', '/asks');
    expect(status).toBe(401);
    expect(body).toMatchObject({ code: 'invalid_principal' });
    expect((body as { hint: string }).hint).toContain('Bearer');
  });

  it('GET /asks is the caller inbox: alice holds the parked ask, bob holds nothing', async () => {
    const askId = await parkSignoff();

    const alice = await call('alice', 'GET', '/asks');
    expect(alice.status).toBe(200);
    const asks = (alice.body as { asks: { askId: string; step: string; humanOnly: boolean }[] }).asks;
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ askId, step: 'approve', humanOnly: true });

    expect(await call('bob', 'GET', '/asks')).toEqual({ status: 200, body: { asks: [] } });
  });

  it('a resume is a machine\'s unless the surface says a person sent it: silence is refused on a human-only ask, which stays pending', async () => {
    const askId = await parkSignoff();

    for (const declared of [{}, { via: 'machine', agent: 'release-bot' }]) {
      const refused = await call('alice', 'POST', '/resume', { askId, answer: { decision: 'approve' }, ...declared });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 'human_resume_only' });
    }
    expect((await call('alice', 'POST', '/resume', { askId, answer: {}, via: 'person' })).status).toBe(400);

    const inbox = (await call('alice', 'GET', '/asks')).body as { asks: { askId: string }[] };
    expect(inbox.asks.map((a) => a.askId)).toEqual([askId]);

    const done = await call('alice', 'POST', '/resume', { askId, answer: { decision: 'approve' }, via: 'human' });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'done' });
  });

  it('PUT then POST /settle lands for alice; bob gets 422 lint_failed with write_denied', async () => {
    const rel = 'qa/release-policy.md';
    const before = (await engine.read('user:alice', rel))!;
    const after = `${before}\nHotfixes ship only with a second reviewer.\n`;

    expect(await call('alice', 'PUT', `/files/${rel}`, { content: after })).toEqual({
      status: 200,
      body: { written: rel },
    });
    const diff = (await call('alice', 'GET', '/diff')).body as { files: { rel: string; shared: string | null }[] };
    expect(diff.files).toEqual([{ rel, shared: before, content: after, conflicted: false }]);

    const settled = await call('alice', 'POST', '/settle', {
      message: 'tighten hotfix rule',
      workspaces: ['qa'],
    });
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ ok: true, committed: [rel] });
    expect(await engine.read('user:alice', rel)).toBe(after);

    expect(await call('bob', 'PUT', `/files/${rel}`, { content: 'bob was here\n' })).toEqual({
      status: 200,
      body: { written: rel },
    });
    const refused = await call('bob', 'POST', '/settle', { message: 'bob edit', workspaces: ['qa'] });
    expect(refused.status).toBe(422);
    const result = refused.body as { ok: boolean; code: string; errors: { code: string }[] };
    expect(result).toMatchObject({ ok: false, code: 'lint_failed' });
    expect(result.errors.map((e) => e.code)).toContain('write_denied');
    expect(await engine.read('user:bob', rel)).toBe('bob was here\n');
    expect(await engine.read('user:alice', rel)).toBe(after);
  });
});
