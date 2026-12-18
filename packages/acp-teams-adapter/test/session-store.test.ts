import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { JsonFileSessionStore, type PersistedSession } from "../src/session-store.ts";

const dir = mkdtempSync(path.join(tmpdir(), "acp-store-"));
const entry = (over: Partial<PersistedSession> = {}): PersistedSession =>
  ({ conversationId: "c1", userId: "u1", sessionId: "s1", cwd: "/work", updatedAt: "2026-01-01T00:00:00.000Z", ...over });

test("entries persist across store instances with owner-only permissions and only metadata", async () => {
  const file = path.join(dir, "a", "sessions.json");
  await new JsonFileSessionStore(file).set({ ...entry(), prompt: "SECRET prompt" } as PersistedSession);
  const other = new JsonFileSessionStore(file);
  assert.deepEqual(await other.get("c1"), entry());
  assert.equal(await other.get("missing"), undefined);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, "utf8").includes("SECRET"));
  assert.deepEqual(readdirSync(path.dirname(file)), ["sessions.json"]); // no temp files left
});

test("concurrent sets are serialized and replace by conversation", async () => {
  const store = new JsonFileSessionStore(path.join(dir, "b.json"));
  await Promise.all([1, 2, 3, 4].map((n) => store.set(entry({ conversationId: `c${n}`, sessionId: `s${n}` }))));
  await store.set(entry({ conversationId: "c2", sessionId: "new" }));
  assert.equal((await store.get("c2"))?.sessionId, "new");
  for (const n of [1, 3, 4]) assert.equal((await store.get(`c${n}`))?.sessionId, `s${n}`);
});

test("corrupt files and malformed entries read as empty; invalid entries are rejected", async () => {
  const file = path.join(dir, "c.json");
  writeFileSync(file, "{not json SECRET");
  const store = new JsonFileSessionStore(file);
  assert.equal(await store.get("c1"), undefined);
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [{ conversationId: "c1", userId: 5 }, entry({ sessionId: "bad\nid" })] }));
  assert.equal(await store.get("c1"), undefined);
  await assert.rejects(store.set(entry({ cwd: "" })), (e: Error) => e.message === "Invalid session entry");
  await store.set(entry()); // recovers by rewriting
  assert.equal((await store.get("c1"))?.sessionId, "s1");
});
