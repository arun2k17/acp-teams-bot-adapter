import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AcpChat, acpConfigFromEnv, type ChatReply } from "../src/chat.ts";
import { JsonFileSessionStore, type PersistedSession, type SessionStore } from "../src/session-store.ts";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-resume-")));
const project = path.join(root, "project");
mkdirSync(project);
const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-resume-out-")));

// argv[2]: "ok" supports loadSession and replays history on load; "nocap" lacks the capability;
// "fail" advertises it but errors with a secret-looking message.
const agent = path.join(root, "agent.mjs");
writeFileSync(agent, `
import { createInterface } from "node:readline";
const mode = process.argv[2];
const out = (o) => console.log(JSON.stringify({ jsonrpc: "2.0", ...o }));
const chunk = (sessionId, text) => out({ method: "session/update", params: { sessionId,
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") out({ id: m.id, result: { agentCapabilities: { loadSession: mode !== "nocap" } } });
  else if (m.method === "session/new") out({ id: m.id, result: { sessionId: "sess-1" } });
  else if (m.method === "session/load") {
    if (mode === "fail") return out({ id: m.id, error: { code: -1, message: "SECRET /etc/token" } });
    chunk(m.params.sessionId, "REPLAYED-HISTORY");
    out({ id: m.id, result: {} });
  } else if (m.method === "session/prompt") {
    chunk(m.params.sessionId, "reply " + m.params.sessionId + " cwd " + process.cwd());
    out({ id: m.id, result: { stopReason: "end_turn" } });
  }
});`);

const config = (mode: string, extra = {}) => ({
  ...acpConfigFromEnv({ ACP_ALLOWED_AAD_IDS: "User-1,user-2", ACP_ALLOWED_ROOTS: root, ACP_COMMAND: `node ${agent} ${mode}` })!, ...extra });
const msg = (text: string, userId = "user-1", conversationId = "c1") => ({ text, userId, personal: true, conversationId });
function reply() {
  const sent: string[] = [], streamed: string[] = [];
  return { sent, streamed, r: {
    send: async (t: string) => void sent.push(t),
    stream: { emit: (t: string) => void streamed.push(t), update() {}, close() {} },
  } satisfies ChatReply };
}
const storeFile = () => path.join(mkdtempSync(path.join(tmpdir(), "acp-resume-store-")), "s.json");

async function started(file: string, mode = "ok") {
  const chat = new AcpChat(config(mode), undefined, { store: new JsonFileSessionStore(file) });
  await chat.handle(msg("/new " + project), reply().r);
  chat.closeAll();
}

test("restart: next message resumes via session/load, replay is not shown, and only metadata is stored", async (t) => {
  const file = storeFile();
  await started(file);
  assert.ok(!readFileSync(file, "utf8").includes("SECRET"));
  const chat = new AcpChat(config("ok"), undefined, { store: new JsonFileSessionStore(file) });
  t.after(() => chat.closeAll());
  const x = reply();
  assert.equal(await chat.handle(msg("my private prompt"), x.r), true);
  assert.equal(x.streamed.join(""), `reply sess-1 cwd ${project}`);
  assert.deepEqual(x.sent, []);
  assert.ok(!readFileSync(file, "utf8").includes("private prompt"));
  const y = reply();
  await chat.handle(msg("again"), y.r); // now live; no second load
  assert.match(y.streamed.join(""), /^reply sess-1/);
});

test("without a store a restart has no session and nothing is resumed", async (t) => {
  const chat = new AcpChat(config("ok"));
  t.after(() => chat.closeAll());
  const x = reply();
  await chat.handle(msg("hello"), x.r);
  assert.match(x.sent[0], /No active session/);
});

test("agents without loadSession or with a failing load direct the user to /new, never fork or leak", async (t) => {
  for (const mode of ["nocap", "fail"]) {
    const file = storeFile();
    await started(file);
    const chat = new AcpChat(config(mode), undefined, { store: new JsonFileSessionStore(file) });
    t.after(() => chat.closeAll());
    const x = reply();
    await chat.handle(msg("hello"), x.r);
    assert.deepEqual(x.streamed, []);
    assert.equal(x.sent.length, 1);
    assert.match(x.sent[0], /\/new/);
    assert.ok(!/SECRET|token|sess-1/.test(x.sent[0]));
    const stored = await new JsonFileSessionStore(file).get("c1");
    assert.equal(stored?.sessionId, "sess-1"); // unchanged: no silent replacement
  }
});

test("resume requires the same authenticated user and conversation", async (t) => {
  const file = storeFile();
  await started(file);
  const store = new JsonFileSessionStore(file);
  const chat = new AcpChat(config("ok"), undefined, { store });
  t.after(() => chat.closeAll());
  const other = reply();
  await chat.handle(msg("hi", "user-2"), other.r);
  assert.deepEqual(other.streamed, []);
  assert.match(other.sent[0], /\/new/);
  const elsewhere = reply();
  await chat.handle(msg("hi", "user-1", "c2"), elsewhere.r);
  assert.match(elsewhere.sent[0], /No active session/);
});

test("the stored directory is revalidated against allowed roots on every resume", async (t) => {
  const file = storeFile();
  const link = path.join(root, "swap");
  mkdirSync(path.join(root, "real"));
  symlinkSync(path.join(root, "real"), link);
  const store: SessionStore = new JsonFileSessionStore(file);
  await store.set({ conversationId: "c1", userId: "user-1", sessionId: "sess-1", cwd: link, updatedAt: new Date().toISOString() });
  renameSync(link, `${link}-old`);
  symlinkSync(outside, link); // the path now escapes the allowed roots
  const chat = new AcpChat(config("ok"), undefined, { store });
  t.after(() => chat.closeAll());
  const x = reply();
  await chat.handle(msg("hi"), x.r);
  assert.deepEqual(x.streamed, []);
  assert.match(x.sent[0], /\/new/);
  assert.ok(!x.sent[0].includes(outside));
});

test("store failures are reported generically and never block or leak", async (t) => {
  const broken: SessionStore = { get: () => { throw new Error("SECRET get"); }, set: () => Promise.reject(new Error("SECRET set")) };
  const chat = new AcpChat(config("ok"), undefined, { store: broken });
  t.after(() => chat.closeAll());
  const a = reply();
  await chat.handle(msg("/new " + project), a.r);
  assert.match(a.sent[0], /Started a Copilot session.*will not survive a restart/);
  assert.ok(!a.sent[0].includes("SECRET"));
  const live = reply();
  await chat.handle(msg("hi"), live.r); // live session still works
  assert.match(live.streamed.join(""), /^reply/);
  chat.closeAll();
  const b = reply();
  await chat.handle(msg("hi"), b.r);
  assert.ok(!b.sent.join("").includes("SECRET"));
  assert.match(b.sent[0], /\/new/);
});

test("/new after a failed resume replaces the stored session", async (t) => {
  const file = storeFile();
  await started(file);
  const store = new JsonFileSessionStore(file);
  const chat = new AcpChat(config("nocap"), undefined, { store });
  t.after(() => chat.closeAll());
  await chat.handle(msg("hi"), reply().r);
  const x = reply();
  await chat.handle(msg("/new " + project), x.r);
  assert.match(x.sent[0], /^Started a Copilot session/);
  const stored: PersistedSession | undefined = await store.get("c1");
  assert.equal(stored?.cwd, project);
  const y = reply();
  await chat.handle(msg("go"), y.r);
  assert.match(y.streamed.join(""), /^reply/);
});
