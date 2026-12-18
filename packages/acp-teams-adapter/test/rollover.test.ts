import assert from "node:assert/strict";
import test from "node:test";
import { AcpChat, type AcpChatConfig, type ChatReply } from "../src/chat.ts";
import type { AcpSession, AcpUpdate } from "../src/client.ts";

const config: AcpChatConfig = {
  allowedUsers: new Set(["u"]), allowedRoots: ["/"], launch: { command: "x", args: [] }, allowPermissions: false,
};
const bytes = (s: string) => new TextEncoder().encode(s).length;
const chunk = (text: string): AcpUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

// Fake session: `script` feeds updates; a mutable clock lets tests advance time between chunks.
function run(script: (feed: (u: AcpUpdate) => Promise<void>, clock: { t: number }) => Promise<void> | void, cfg: Partial<AcpChatConfig> = {}, plan = false) {
  const log: string[] = [];
  const clock = { t: 0 };
  const session = { alive: true, close() {}, cancel() {}, cwd: "/", sessionId: "s",
    async prompt(_t: string, onUpdate: (u: AcpUpdate) => void) {
      // Yield after each update so queued work runs before the test moves the clock.
      await script(async (u) => { onUpdate(u); await new Promise((r) => setImmediate(r)); }, clock);
      return "end_turn";
    } } as unknown as AcpSession;
  const chat = new AcpChat({ ...config, ...cfg }, async () => session, { now: () => clock.t });
  const reply: ChatReply = {
    send: async (t) => void log.push(`send:${t}`),
    stream: { emit: (t) => void log.push(`text:${t}`), update() {}, close: async () => void log.push("close") },
    ...(plan ? { plan: {
      start: async () => void log.push("plan:start"), update: async () => {},
      complete: async () => void log.push("plan:done"),
    } } : {}),
  };
  return { log, go: async () => {
    await chat.handle({ text: "/new /", userId: "u", personal: true, conversationId: "c" }, reply);
    log.length = 0;
    await chat.handle({ text: "go", userId: "u", personal: true, conversationId: "c" }, reply);
  } };
}
const texts = (log: string[]) => log.filter((l) => l.startsWith("text:")).map((l) => l.slice(5));

test("a stream rolls over at 9 minutes, preserving order and exact text", async () => {
  const x = run(async (feed, clock) => {
    await feed(chunk("a"));
    clock.t = 539_999; await feed(chunk("b"));
    clock.t = 540_000; await feed(chunk("c"));
    clock.t = 540_001; await feed(chunk("d"));
  });
  await x.go();
  assert.deepEqual(x.log, ["text:a", "text:b", "close", "text:c", "text:d", "close"]);
});

test("the rollover age restarts with each new stream", async () => {
  const x = run(async (feed, clock) => {
    await feed(chunk("a")); clock.t = 540_000; await feed(chunk("b")); // rolls over; new stream opened at 540_000
    clock.t = 1_000_000; await feed(chunk("c"));
  });
  await x.go();
  assert.deepEqual(x.log, ["text:a", "close", "text:b", "text:c", "close"]);
});

test("large and multibyte replies are split by UTF-8 bytes without altering text", async () => {
  const max = 1_024;
  const sample = "héllo 🚀 世界 ".repeat(400); // 2-, 3- and 4-byte characters
  const x = run(async (feed) => { await feed(chunk(sample)); await feed(chunk("tail")); }, { maxStreamBytes: max });
  await x.go();
  const parts: string[] = [];
  let current = "";
  for (const l of x.log) {
    if (l.startsWith("text:")) current += l.slice(5);
    else if (l === "close") { parts.push(current); current = ""; }
  }
  assert.equal(parts.join(""), `${sample}tail`);
  assert.ok(parts.length > 2);
  for (const p of parts) {
    assert.ok(bytes(p) <= max, `${bytes(p)} bytes`);
    assert.ok(!p.includes("\ufffd"));
  }
  assert.ok(parts.slice(0, -1).every((p) => bytes(p) > max - 4)); // filled to the byte limit
});

test("oversize text is clamped to a safe minimum and never loops", async () => {
  const x = run(async (feed) => await feed(chunk("é".repeat(1_500))), { maxStreamBytes: 1 });
  await x.go();
  assert.equal(texts(x.log).join(""), "é".repeat(1_500));
});

test("rollover never opens text beside a plan: one surface at a time", async () => {
  const x = run(async (feed, clock) => {
    await feed(chunk("a"));
    await feed({ sessionUpdate: "tool_call", toolCallId: "t", title: "Read", kind: "read", status: "in_progress" });
    clock.t = 600_000; await feed(chunk("b"));
    clock.t = 1_200_000; await feed(chunk("c"));
  }, {}, true);
  await x.go();
  assert.deepEqual(x.log, ["text:a", "close", "plan:start", "plan:done", "text:b", "close", "text:c", "close"]);
});
