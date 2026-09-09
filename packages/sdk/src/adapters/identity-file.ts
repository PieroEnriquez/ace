/**
 * Demo identity from a JSON user list (SPEC §15, §17). The file is the
 * single source of truth and is re-read ON EVERY LOOKUP — §9 says scopes and
 * revocation are checked uncached on every action, and the reference host
 * honors that literally: edit the file, and the very next action sees it.
 *
 * Failure never grants: an unreadable file, garbage JSON, or an unknown id
 * all resolve to the empty scope set (§9 — "there is no error path that
 * grants anything").
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IdentityHost } from '../hosts.js';

export interface SeedUser {
  id: string;
  scopes: string[];
  revoked?: boolean;
}

export const USERS_FILE = 'users.json';

function isSeedUser(v: unknown): v is SeedUser {
  if (typeof v !== 'object' || v === null) return false;
  const u = v as Record<string, unknown>;
  return (
    typeof u['id'] === 'string' &&
    Array.isArray(u['scopes']) &&
    (u['scopes'] as unknown[]).every((s) => typeof s === 'string') &&
    (u['revoked'] === undefined || typeof u['revoked'] === 'boolean')
  );
}

/** Persists a seed's `users:` block as `<dir>/users.json` and returns the
 *  file's path — what `ace init` points a FileIdentityHost at. */
export async function writeUsersFile(dir: string, users: SeedUser[]): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, USERS_FILE);
  await writeFile(path, `${JSON.stringify(users, null, 2)}\n`, 'utf8');
  return path;
}

export class FileIdentityHost implements IdentityHost {
  constructor(private readonly filePath: string) {}

  /** The current file contents as valid user rows; anything unreadable or
   *  malformed is the empty list — a denial, never a throw. */
  private async load(): Promise<SeedUser[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch {
      return [];
    }
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(doc)) return [];
    return doc.filter(isSeedUser);
  }

  private async find(userId: string): Promise<SeedUser | undefined> {
    return (await this.load()).find((u) => u.id === userId);
  }

  /** Scopes for `user:<id>`. Unknown user → empty set, never a throw. */
  async resolveScopes(userId: string): Promise<Set<string>> {
    const user = await this.find(userId);
    if (user === undefined || user.revoked === true) return new Set();
    return new Set(user.scopes);
  }

  async isRevoked(userId: string): Promise<boolean> {
    const user = await this.find(userId);
    return user?.revoked === true;
  }
}
