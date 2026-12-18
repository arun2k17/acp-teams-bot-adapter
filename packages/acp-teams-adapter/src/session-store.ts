import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Metadata only. Prompts, replies, tool payloads, approvals and agent errors are never persisted.
export type PersistedSession = {
  conversationId: string;
  userId: string; // lower-cased AAD object id of the user who started the session
  sessionId: string; // opaque ACP session id
  cwd: string;
  updatedAt: string; // ISO timestamp
};

// Host-injected. Optional: without a store the adapter behaves as before (no resume after restart).
export type SessionStore = {
  get: (conversationId: string) => Promise<PersistedSession | undefined> | PersistedSession | undefined;
  set: (entry: PersistedSession) => Promise<unknown> | unknown;
};

const MAX_ID = 512;
const MAX_PATH = 4096;
const CONTROL = /[\u0000-\u001f\u007f]/;
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !CONTROL.test(v);

// Returns a normalized copy, or undefined when the value is not a well-formed entry.
export function parsePersistedSession(value: unknown): PersistedSession | undefined {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return undefined;
  if (!text(v.conversationId, MAX_ID) || !text(v.userId, MAX_ID) || !text(v.sessionId, MAX_ID) ||
      !text(v.cwd, MAX_PATH) || typeof v.updatedAt !== "string" || v.updatedAt.length > 64) return undefined;
  return { conversationId: v.conversationId, userId: v.userId, sessionId: v.sessionId, cwd: v.cwd, updatedAt: v.updatedAt };
}

// Small default store: one JSON file, owner-only permissions, atomic replace. Corrupt or unreadable
// content is treated as empty and never surfaced in errors.
export class JsonFileSessionStore implements SessionStore {
  #file: string;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.#file = path.resolve(file);
  }

  async get(conversationId: string) {
    return (await this.#read()).find((e) => e.conversationId === conversationId);
  }

  set(entry: PersistedSession): Promise<void> {
    const clean = parsePersistedSession(entry);
    if (!clean) return Promise.reject(new Error("Invalid session entry"));
    const task = this.#writes.then(async () => {
      const entries = (await this.#read()).filter((e) => e.conversationId !== clean.conversationId);
      entries.push(clean);
      await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const tmp = `${this.#file}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify({ version: 1, sessions: entries }), { mode: 0o600 });
        await rename(tmp, this.#file);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    });
    this.#writes = task.catch(() => {});
    return task;
  }

  async #read(): Promise<PersistedSession[]> {
    try {
      const data = JSON.parse(await readFile(this.#file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.sessions)) return [];
      return data.sessions.map(parsePersistedSession).filter((e: PersistedSession | undefined): e is PersistedSession => !!e);
    } catch {
      return [];
    }
  }
}
