// Packs the package, installs the tarball into a throwaway project and runs a
// typed consumer against it, proving the published surface works end to end.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-consumer-")));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

try {
  const tarball = run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", tmp], pkg);
  const file = path.join(tmp, JSON.parse(tarball)[0].filename);
  const app = path.join(tmp, "app");
  mkdirSync(app);
  writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", file], app);

  const agent = path.join(app, "agent.mjs");
  writeFileSync(agent, `
import { createInterface } from "node:readline";
const out = (o) => console.log(JSON.stringify({ jsonrpc: "2.0", ...o }));
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "session/new") out({ id: m.id, result: { sessionId: "s" } });
  else if (m.method === "session/prompt") {
    out({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo " + m.params.prompt[0].text } } } });
    out({ id: m.id, result: { stopReason: "end_turn" } });
  }
});`);
  writeFileSync(path.join(app, "check.mjs"), `
import assert from "node:assert/strict";
import { AcpChat } from "acp-teams-adapter";
const chat = new AcpChat({
  allowedUsers: new Set(["u1"]), allowedRoots: [${JSON.stringify(app)}],
  launch: { command: "node", args: [${JSON.stringify(agent)}] }, allowPermissions: false,
});
const sent = [], streamed = [];
const reply = { send: async (t) => void sent.push(t), stream: { emit: (t) => streamed.push(t), update() {}, close() {} } };
const msg = (text) => ({ text, userId: "u1", personal: true, conversationId: "c" });
try {
  assert.equal(await chat.handle(msg("/new"), reply), true);
  await chat.handle(msg("hi"), reply);
  assert.equal(streamed.join(""), "echo hi");
  console.log("consumer ok");
} finally { chat.closeAll(); }`);
  process.stdout.write(run("node", ["check.mjs"], app));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
