import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AcpChat, acpConfigFromEnv } from "../src/chat.ts";
import { AcpSession } from "../src/client.ts";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-")));
const project = path.join(root, "project");
mkdirSync(project);
const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-out-")));
symlinkSync(outside, path.join(root, "escape"));

// Fake ACP agent: counts prompts per process so session reuse is observable.
const agent = path.join(root, "agent.mjs");
writeFileSync(agent, `
import { createInterface } from "node:readline";
let n = 0;
const out = (o) => console.log(JSON.stringify({ jsonrpc: "2.0", ...o }));
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1 } });
  else if (m.method === "session/new") out({ id: m.id, result: { sessionId: "s-" + process.pid } });
  else if (m.method === "session/prompt") {
    n++;
    const u = (t) => out({ method: "session/update", params: { sessionId: m.params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } } });
    u("pid " + process.pid); u(" turn " + n + " cwd " + process.cwd() + " " + m.params.prompt[0].text);
    out({ id: m.id, result: { stopReason: "end_turn" } });
  }
});`);

const env = { ACP_ALLOWED_AAD_IDS: "User-1", ACP_ALLOWED_ROOTS: root, ACP_COMMAND: `node ${agent}` };
const msg = (text: string, userId = "user-1", personal = true) =>
  ({ text, userId, personal, conversationId: "c1" });
function reply() {
  const sent: string[] = [], streamed: string[] = [];
  return { sent, streamed, r: {
    send: async (t: string) => void sent.push(t),
    stream: { emit: (t: string) => void streamed.push(t), update() {}, close() {} },
  } };
}

test("ACP is disabled unless users and roots are configured", () => {
  assert.equal(acpConfigFromEnv({ ACP_ALLOWED_ROOTS: root }), undefined);
  assert.equal(acpConfigFromEnv({ ACP_ALLOWED_AAD_IDS: "u" }), undefined);
});

test("only allowlisted 1:1 users are handled; other commands pass through", async (t) => {
  const chat = new AcpChat(acpConfigFromEnv(env)!);
  t.after(() => chat.closeAll());
  const x = reply();
  assert.equal(await chat.handle(msg("/new " + project, "other"), x.r), false);
  assert.equal(await chat.handle(msg("/new " + project, "user-1", false), x.r), false);
  assert.equal(await chat.handle(msg("/help"), x.r), false);
  assert.deepEqual(x.sent, []);
});

test("/new enforces allowed roots, including symlink escapes", async (t) => {
  const chat = new AcpChat(acpConfigFromEnv(env)!);
  t.after(() => chat.closeAll());
  for (const dir of [outside, path.join(root, "escape"), path.join(root, "..")]) {
    const x = reply();
    assert.equal(await chat.handle(msg("/new " + dir), x.r), true);
    assert.match(x.sent[0], /outside the allowed roots/);
  }
  const x = reply();
  await chat.handle(msg("hello"), x.r);
  assert.match(x.sent[0], /No active session/);
});

test("prompts reuse one ACP session and stream chunks; /new replaces it", async (t) => {
  const chat = new AcpChat(acpConfigFromEnv(env)!);
  t.after(() => chat.closeAll());
  const a = reply();
  await chat.handle(msg("/new " + project), a.r);
  assert.match(a.sent[0], /Started a Copilot session/);
  const b = reply(), c = reply();
  await chat.handle(msg("one"), b.r);
  await chat.handle(msg("two"), c.r);
  assert.equal(b.streamed.length, 2);
  assert.match(b.streamed.join(""), new RegExp(`turn 1 cwd ${project} one`));
  assert.match(c.streamed.join(""), /turn 2 .* two/);
  assert.equal(b.streamed[0], c.streamed[0]); // same agent pid
  const d = reply(), e = reply();
  await chat.handle(msg("/new " + project), d.r);
  await chat.handle(msg("three"), e.r);
  assert.match(e.streamed.join(""), /turn 1 /);
  assert.notEqual(e.streamed[0], b.streamed[0]);
});

test("permission requests are rejected by default", async (t) => {
  const script = path.join(root, "perm.mjs");
  writeFileSync(script, `
import { createInterface } from "node:readline";
const out = (o) => console.log(JSON.stringify({ jsonrpc: "2.0", ...o }));
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "session/new") out({ id: m.id, result: { sessionId: "s" } });
  else if (m.method === "session/prompt") { globalThis.p = m.id;
    out({ id: 99, method: "session/request_permission", params: { options: [
      { optionId: "y", kind: "allow_once" }, { optionId: "n", kind: "reject_once" }] } }); }
  else if (m.id === 99) out({ id: globalThis.p, result: { stopReason: m.result.outcome.optionId } });
});`);
  const session = await AcpSession.start({ command: "node", args: [script] }, root);
  t.after(() => session.close());
  assert.equal(await session.prompt("x", () => {}), "n");
});

test("bare /new uses the sole root; with several roots it asks for a literal-safe path", async (t) => {
  const single = new AcpChat(acpConfigFromEnv(env)!);
  t.after(() => single.closeAll());
  const a = reply();
  await single.handle(msg("/new"), a.r);
  assert.match(a.sent[0], new RegExp(`Started a Copilot session in ${root}`));

  const multi = new AcpChat(acpConfigFromEnv({ ...env, ACP_ALLOWED_ROOTS: `${root},${outside}` })!);
  t.after(() => multi.closeAll());
  const b = reply();
  await multi.handle(msg("/new"), b.r);
  assert.match(b.sent[0], /Usage: `\/new \S+`/);
  assert.ok(!b.sent[0].includes("<"));
  await multi.handle(msg("hello"), b.r);
  assert.match(b.sent[1], /No active session/);
});
