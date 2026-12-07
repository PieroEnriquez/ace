/**
 * The process a tool runs in. The engine forks this file once per call
 * under Node's permission model (tool-process.ts): no filesystem beyond
 * this file and the tool's bundle, no network, no child processes or
 * workers, no native addons, an empty environment. The tool module is
 * evaluated HERE, never in the engine, and its only way out is the
 * message channel: a client call the engine checks and performs, a log
 * line, and the answer.
 *
 * Import-free on purpose, and written in syntax Node runs as-is, so the
 * same file serves from src and from dist.
 */

type Request = { op: 'describe' } | { op: 'parse'; input: unknown } | { op: 'run'; input: unknown };
type Failure = { code?: string; message: string; hint?: string };

function failureOf(e: unknown): Failure {
  const duck = e as { code?: unknown; message?: unknown; hint?: unknown } | null;
  const message = typeof duck?.message === 'string' ? duck.message : String(e);
  return {
    message,
    ...(typeof duck?.code === 'string' ? { code: duck.code } : {}),
    ...(typeof duck?.hint === 'string' ? { hint: duck.hint } : {}),
  };
}

const send = (message: object): void => {
  process.send!(message);
};

const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
let calls = 0;

function clientCall(row: string, method: string, args: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = ++calls;
    waiting.set(id, { resolve, reject });
    send({ type: 'client', id, row, method, args });
  });
}

async function answer(req: Request): Promise<unknown> {
  let def: Record<string, any>;
  try {
    def = ((await import(process.argv[2]!)) as { default: Record<string, any> }).default;
  } catch (e) {
    throw { ...failureOf(e), stage: 'load' };
  }
  if (req.op === 'describe') {
    let inputSchema: unknown = {};
    try {
      inputSchema = def?.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
    } catch {
      // a schema that cannot be serialized still validates; the model just gets no shape
    }
    return {
      isObject: typeof def === 'object' && def !== null,
      name: def?.name,
      description: def?.description,
      scope: def?.scope,
      clients: def?.clients,
      runnable: typeof def?.run === 'function' && typeof def?.input?.safeParse === 'function',
      inputSchema,
    };
  }
  if (req.op === 'parse') {
    const parsed = def.input.safeParse(req.input);
    return parsed.success
      ? { success: true, data: parsed.data }
      : { success: false, message: parsed.error.message };
  }
  const clients: Record<string, (method: string, args: unknown) => Promise<unknown>> = {};
  for (const row of def.clients as string[]) {
    clients[row] = (method, args) => clientCall(row, method, args);
  }
  return def.run(req.input, {
    clients,
    log: (msg: unknown) => send({ type: 'log', msg: String(msg) }),
  });
}

process.on('message', (message: any) => {
  if (message.type === 'client.result') {
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.ok) call?.resolve(message.value);
    else call?.reject(Object.assign(new Error(message.error.message), message.error));
    return;
  }
  answer(message.request as Request).then(
    (value) => send({ type: 'done', ok: true, value }),
    (e) => send({ type: 'done', ok: false, error: failureOf(e), stage: (e as { stage?: string })?.stage }),
  ).catch((e) => send({ type: 'done', ok: false, error: failureOf(e) })); // an answer that cannot cross the channel
});
