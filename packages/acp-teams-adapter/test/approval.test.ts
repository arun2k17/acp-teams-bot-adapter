import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AcpChat, type AcpChatConfig, type ApprovalCard, type ChatReply } from "../src/chat.ts";
import { AcpSession, type PermissionDecision, type PermissionHandler, type PermissionRequest } from "../src/client.ts";

const config: AcpChatConfig = {
  allowedUsers: new Set(["u"]), allowedRoots: ["/"], launch: { command: "x", args: [] },
  allowPermissions: true, manualApproval: true,
};
const msg = (text: string, userId = "u", conversationId = "c") => ({ text, userId, personal: true, conversationId });
const req = (over: Partial<PermissionRequest> = {}): PermissionRequest =>
  ({ requestId: "1", title: "Run rm", command: "rm -rf x", paths: [], canAllow: true, canReject: true, ...over });

// Fake session whose turn stays open until the test finishes it.
function harness(cfg: Partial<AcpChatConfig> = {}, hooks: { sendFails?: boolean } = {}) {
  const log: string[] = [];
  const cards: ApprovalCard[] = [];
  const settled: string[] = [];
  let stopId = "";
  let onPermission: PermissionHandler | undefined;
  let started = false;
  let finish!: (reason: string) => void;
  let cancels = 0;
  const session = { alive: true, close() {}, cancel() { cancels++; finish("cancelled"); },
    prompt(_t: string, _u: unknown, p?: PermissionHandler) {
      onPermission = p;
      started = true;
      return new Promise<string>((r) => { finish = r; });
    } } as unknown as AcpSession;
  const chat = new AcpChat({ ...config, ...cfg }, async () => session);
  const reply: ChatReply = {
    send: async (t) => void log.push(`send:${t}`),
    stream: { emit: (t) => void log.push(`text:${t}`), update() {}, close: async () => void log.push("close") },
    approval: {
      request: async (card) => {
        log.push("card");
        if (hooks.sendFails) throw new Error("SECRET send failure");
        cards.push(card);
      },
      settle: async (_id, text) => void settled.push(text),
    },
    stop: { offer: async (id) => void (stopId = id), settle: async (_id, text) => void settled.push(`stop:${text}`) },
  };
  const run = async () => {
    await chat.handle(msg("/new /"), reply);
    log.length = 0;
    const done = chat.handle(msg("go"), reply);
    while (!started) await new Promise((r) => setImmediate(r));
    return { done };
  };
  return { chat, log, cards, settled, run, ask: (r = req()) => onPermission!(r), finish: (r: string) => finish(r),
    stopId: () => stopId, cancels: () => cancels, hasHandler: () => !!onPermission };
}
const action = (actionId: string, choice: string, over = {}) =>
  ({ actionId, choice, userId: "u", conversationId: "c", personal: true, ...over });
const tick = () => new Promise((r) => setImmediate(r));

test("approval is bound to user, conversation and turn; forged and replayed decisions are refused", async (t) => {
  const h = harness();
  t.after(() => h.chat.closeAll());
  const { done } = await h.run();
  let decision: PermissionDecision | undefined;
  void h.ask().then((d) => { decision = d; });
  await tick(); await tick();
  assert.equal(h.cards.length, 1);
  assert.deepEqual(h.cards[0].choices, ["allow", "reject"]);
  assert.ok(h.log.indexOf("card") >= 0 && !h.log.includes("text:"));
  const id = h.cards[0].actionId;
  for (const bad of [
    action("forged", "allow"), action(id, "allow", { userId: "other" }), action(id, "allow", { conversationId: "c2" }),
    action(id, "allow", { personal: false }), action(id, "always"), action(id, "stop"), action(id, "allow", { userId: undefined }),
  ]) assert.equal(h.chat.handleAction(bad).ok, false);
  await tick();
  assert.equal(decision, undefined);
  assert.deepEqual(h.chat.handleAction(action(id, "allow", { userId: "U" })), { ok: true, message: "Allowed once." });
  await tick();
  assert.equal(decision, "allow");
  assert.equal(h.chat.handleAction(action(id, "allow")).ok, false); // replay
  assert.deepEqual(h.settled, ["Allowed once."]);
  h.finish("end_turn");
  await done;
  assert.equal(h.chat.handleAction(action(h.stopId(), "stop")).ok, false); // stale after the turn
});

test("Stop cancels only the active turn, answers pending approvals as cancelled, and reports completion", async (t) => {
  const h = harness();
  t.after(() => h.chat.closeAll());
  const { done } = await h.run();
  let decision: PermissionDecision | undefined;
  void h.ask().then((d) => { decision = d; });
  await tick(); await tick();
  assert.equal(h.chat.handleAction(action(h.stopId(), "stop", { userId: "other" })).ok, false);
  assert.equal(h.cancels(), 0);
  assert.equal(h.chat.handleAction(action(h.stopId(), "stop")).ok, true);
  assert.equal(h.chat.handleAction(action(h.stopId(), "stop")).message, "Already stopping.");
  await done;
  assert.equal(decision, "cancel");
  assert.equal(h.cancels(), 1);
  assert.ok(h.log.some((l) => l.includes("⏹ Stopped.")));
  assert.ok(h.settled.includes("Cancelled.") && h.settled.includes("stop:Stopped."));
  assert.equal(h.chat.handleAction(action(h.cards[0].actionId, "allow")).ok, false);
});

test("/stop text command stops the turn for the same user only", async (t) => {
  const h = harness();
  t.after(() => h.chat.closeAll());
  const { done } = await h.run();
  const reply = { send: async () => {}, stream: { emit() {}, update() {}, close() {} } };
  await h.chat.handle(msg("/stop", "u", "c2"), reply);
  assert.equal(h.cancels(), 0);
  await h.chat.handle(msg("/stop"), reply);
  await done;
  assert.equal(h.cancels(), 1);
});

test("card send failure, expiry and missing hook reject; never allow", async (t) => {
  const failing = harness({}, { sendFails: true });
  t.after(() => failing.chat.closeAll());
  const { done: d1 } = await failing.run();
  assert.equal(await failing.ask(), "reject");
  failing.finish("end_turn");
  await d1;
  assert.ok(failing.log.some((l) => l.startsWith("send:Could not show")));
  assert.ok(!failing.log.join().includes("SECRET"));

  const slow = harness({ approvalTimeoutMs: 10 });
  t.after(() => slow.chat.closeAll());
  const { done: d2 } = await slow.run();
  assert.equal(await slow.ask(), "reject");
  await tick();
  assert.ok(slow.settled.includes("Expired."));
  assert.equal(slow.chat.handleAction(action(slow.cards[0].actionId, "allow")).ok, false);
  slow.finish("end_turn");
  await d2;

  const only = harness();
  t.after(() => only.chat.closeAll());
  const { done: d3 } = await only.run();
  assert.equal(await only.ask(req({ canAllow: false, canReject: false })), "cancel");
  assert.equal(only.cards.length, 0);
  only.finish("end_turn");
  await d3;
});

test("without the opt-in nothing changes; opt-in without an approval hook rejects", async (t) => {
  const off = harness({ manualApproval: false });
  t.after(() => off.chat.closeAll());
  const { done: d1 } = await off.run();
  assert.equal(off.hasHandler(), false);
  off.finish("end_turn");
  await d1;

  const bare = harness();
  t.after(() => bare.chat.closeAll());
  let onPermission: PermissionHandler | undefined;
  const session = { alive: true, close() {}, cancel() {}, prompt: async (_t: string, _u: unknown, p?: PermissionHandler) => {
    onPermission = p; return "end_turn";
  } } as unknown as AcpSession;
  const chat = new AcpChat(config, async () => session);
  const reply = { send: async () => {}, stream: { emit() {}, update() {}, close() {} } };
  await chat.handle(msg("/new /"), reply);
  await chat.handle(msg("go"), reply);
  assert.equal(await onPermission!(req()), "reject");
});

test("client only answers with one-time options the agent offered", async (t) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-perm-")));
  const script = path.join(dir, "agent.mjs");
  writeFileSync(script, `
import { createInterface } from "node:readline";
const out = (o) => console.log(JSON.stringify({ jsonrpc: "2.0", ...o }));
let pid, n = 0; const results = [];
const variants = [
  { sessionId: "s", options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] },
  { sessionId: "s", options: [{ optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }] },
  { sessionId: "other", options: [{ optionId: "once", kind: "allow_once" }] },
];
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "session/new") out({ id: m.id, result: { sessionId: "s" } });
  else if (m.method === "session/prompt") { pid = m.id; out({ id: 100, method: "session/request_permission", params: { ...variants[0],
    toolCall: { toolCallId: "t", title: "Run", rawInput: { command: "ls", token: "TOP-SECRET" }, locations: [{ path: "/a" }] } } }); }
  else if (m.id >= 100) {
    results.push(m.result.outcome.optionId ?? m.result.outcome.outcome);
    if (++n < variants.length) out({ id: 100 + n, method: "session/request_permission", params: variants[n] });
    else out({ id: pid, result: { stopReason: results.join(",") } });
  }
});`);
  const session = await AcpSession.start({ command: "node", args: [script] }, dir, true);
  t.after(() => session.close());
  const seen: PermissionRequest[] = [];
  const answers: PermissionDecision[] = ["allow", "allow", "allow"];
  const stop = await session.prompt("x", () => {}, async (r) => { seen.push(r); return answers[seen.length - 1]; });
  assert.equal(stop, "once,cancelled,cancelled"); // allow_always is never chosen; foreign session is cancelled
  assert.deepEqual(seen[0], { requestId: "100", toolCallId: "t", title: "Run", kind: undefined, command: "ls",
    paths: ["/a"], canAllow: true, canReject: true });
  assert.ok(!JSON.stringify(seen).includes("TOP-SECRET"));
});
