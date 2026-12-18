import assert from "node:assert/strict";
import test from "node:test";
import { AcpChat, type AcpChatConfig } from "../src/chat.ts";
import type { AcpSession, AcpUpdate } from "../src/client.ts";
import { DEFAULT_ICONS, ToolRun, renderTitle } from "../src/tool-progress.ts";

const config: AcpChatConfig = {
  allowedUsers: new Set(["u"]), allowedRoots: [], launch: { command: "x", args: [] }, allowPermissions: false,
};
const msg = (text: string) => ({ text, userId: "u", personal: true, conversationId: "c" });

async function turn(updates: AcpUpdate[], opts: { withPlan?: boolean; failAfter?: boolean } = {}) {
  const log: string[] = [];
  const fake = { alive: true, close() {}, async prompt(_t: string, on: (u: AcpUpdate) => void) {
    updates.forEach(on);
    if (opts.failAfter) throw new Error("boom");
    return "end_turn";
  } } as unknown as AcpSession;
  const chat = new AcpChat({ ...config, allowedRoots: ["/"] }, async () => fake);
  const fmt = (s: any[]) => s.map((x) => `${x.id}@${x.version}:${x.status}:${x.title}`).join(",");
  const tick = () => Promise.resolve();
  const reply = {
    send: async () => {},
    stream: { emit: (t: string) => void log.push(`text:${t}`), update: (t: string) => void log.push(`update:${t}`),
      close: async () => { await tick(); log.push("close"); } },
    ...(opts.withPlan === false ? {} : { plan: {
      start: async (s: any[]) => { await tick(); log.push(`start:${fmt(s)}`); },
      update: async (s: any[]) => { await tick(); log.push(`update:${fmt(s)}`); },
      complete: async (t: string) => { await tick(); log.push(`complete:${t}`); },
      error: async () => void log.push("plan-error"),
    } }),
  };
  await chat.handle(msg("/new /"), reply);
  log.length = 0;
  await chat.handle(msg("go"), reply);
  return log;
}

const text = (t: string): AcpUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
const tool = (id: string, kind: string, title: string, status = "pending"): AcpUpdate =>
  ({ sessionUpdate: "tool_call", toolCallId: id, kind, title, status, rawInput: { secret: "x" } });
const upd = (id: string, status: string, extra = {}): AcpUpdate =>
  ({ sessionUpdate: "tool_call_update", toolCallId: id, status, rawOutput: "SECRET", content: [{ type: "content" }], ...extra });

test("text and tool runs alternate in order; stream and plan never overlap", async () => {
  const log = await turn([
    text("I'll look. "), tool("t1", "read", "Read a.ts"), upd("t1", "completed"),
    tool("t2", "execute", "Run tests", "in_progress"), upd("t2", "completed"),
    text("Found it. "), tool("t3", "edit", "Edit a.ts"), upd("t3", "failed"),
    text("Done."),
  ]);
  assert.deepEqual(log, [
    "text:I'll look. ", "close",
    "start:t1@1:proposed:📄 Read a.ts",
    "update:t1@2:completed:📄 Read a.ts",
    "update:t2@1:active:▶️ Run tests",
    "update:t2@2:completed:▶️ Run tests",
    "complete:2 tool calls completed",
    "text:Found it. ", "close",
    "start:t3@1:proposed:✏️ Edit a.ts",
    "update:t3@2:completed:❌ ✏️ Edit a.ts",
    "complete:1 tool call completed, 1 failed",
    "text:Done.", "close",
  ]);
  assert.ok(!log.join("\n").includes("SECRET") && !log.join("\n").includes("secret"));
});

test("unknown kind falls back, repeated updates bump versions, unfinished steps complete at turn end", async () => {
  const log = await turn([
    tool("a", "teleport", "Beam up", "in_progress"), upd("a", "in_progress", { title: "Beam up now" }),
  ]);
  assert.deepEqual(log, [
    "start:a@1:active:🔧 Beam up",
    "update:a@2:active:🔧 Beam up now",
    "update:a@3:completed:🔧 Beam up now",
    "complete:1 tool call completed",
    "text:(no text reply; stop reason: end_turn)", "close",
  ]);
});

test("update for an unseen tool id creates a step; terminal status is sticky", async () => {
  const log = await turn([upd("z", "completed", { kind: "search", title: "Grep" }), upd("z", "in_progress"), text("ok")]);
  assert.equal(log[0], "start:z@1:completed:🔍 Grep");
  assert.equal(log[1], "update:z@2:completed:🔍 Grep");
});

test("errors close an open plan before error text", async () => {
  const log = await turn([text("a"), tool("t", "fetch", "Get")], { failAfter: true });
  assert.deepEqual(log, ["text:a", "close", "start:t@1:proposed:🌐 Get", "plan-error", "text:\n\nCopilot session error: boom", "close"]);
});

test("text-only turns and hosts without a plan sink keep M1 behavior", async () => {
  assert.deepEqual(await turn([text("hi "), text("there")]), ["text:hi ", "text:there", "close"]);
  assert.deepEqual(await turn([tool("t", "read", "Read"), text("hi")], { withPlan: false }), ["update:Working: Read", "text:hi", "close"]);
});

test("icons cover every kind and titles are trimmed to 80 chars", () => {
  assert.deepEqual(Object.keys(DEFAULT_ICONS).sort(),
    ["delete", "edit", "execute", "fetch", "move", "other", "read", "search", "switch_mode", "think"]);
  assert.equal([...renderTitle("📄", "x".repeat(200))].length, 80);
});

test("a waiting step keeps the plan open, shows 🔐, and reverts on the next real update", async () => {
  const log: string[] = [];
  const sink = { start: async (s: any[]) => void log.push(`start:${s[0].version}:${s[0].title}`),
    update: async (s: any[]) => void log.push(`update:${s[0].version}:${s[0].title}`),
    complete: async (t: string) => void log.push(`complete:${t}`) };
  const run = new ToolRun(sink);
  await run.setWaiting("t", true, "Run rm");
  assert.ok(run.open);
  await run.setWaiting("t", false);
  await run.setWaiting("t", false); // no-op
  assert.deepEqual(log, ["start:1:🔐 Waiting for approval: Run rm", "update:2:🔧 Run rm"]);
});
