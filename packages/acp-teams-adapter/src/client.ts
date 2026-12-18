import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export type AcpUpdate = { sessionUpdate: string; [key: string]: any };
export type AcpLaunch = { command: string; args: string[] };

export type PermissionDecision = "allow" | "reject" | "cancel";
// Sanitized view of session/request_permission. Option ids and raw tool input never leave the client;
// only a one-time allow/reject choice that the agent itself offered can be answered.
export type PermissionRequest = {
  requestId: string;
  toolCallId?: string;
  title: string;
  kind?: string;
  command?: string;
  paths: string[];
  canAllow: boolean;
  canReject: boolean;
};
export type PermissionHandler = (request: PermissionRequest) => Promise<PermissionDecision>;

const MAX_FIELD = 1000;
const clip = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? [...value].slice(0, MAX_FIELD).join("") : undefined;

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

// Minimal ACP client: JSON-RPC 2.0 over newline-delimited stdio with one agent process.
export class AcpSession {
  #child: ChildProcessWithoutNullStreams;
  #next = 1;
  #pending = new Map<number, Pending>();
  #closed?: Error;
  #listener?: (update: AcpUpdate) => void;
  #permission?: PermissionHandler;
  sessionId = "";

  readonly cwd: string;
  readonly allowPermissions: boolean;

  private constructor(child: ChildProcessWithoutNullStreams, cwd: string, allowPermissions: boolean) {
    this.#child = child;
    this.cwd = cwd;
    this.allowPermissions = allowPermissions;
    createInterface({ input: child.stdout }).on("line", (line) => this.#onLine(line));
    child.stderr.resume();
    child.stdin.on("error", () => {}); // a dead agent surfaces through exit, not an unhandled EPIPE
    const fail = (error: Error) => {
      this.#closed ??= error;
      for (const p of this.#pending.values()) p.reject(error);
      this.#pending.clear();
    };
    child.once("error", fail);
    child.once("exit", (code, signal) => fail(new Error(`ACP agent exited (${signal ?? code})`)));
  }

  static async start(launch: AcpLaunch, cwd: string, allowPermissions = false) {
    const child = spawn(launch.command, launch.args, { cwd, stdio: "pipe" });
    const session = new AcpSession(child, cwd, allowPermissions);
    try {
      await session.#request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const created = await session.#request("session/new", { cwd, mcpServers: [] });
      session.sessionId = created.sessionId;
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  // Resumes a persisted session. Only runs when the agent advertises `loadSession`; history replay
  // notifications are dropped because no listener is attached outside a prompt. Errors are generic:
  // agent error text is never propagated.
  static async load(launch: AcpLaunch, cwd: string, sessionId: string, allowPermissions = false) {
    const child = spawn(launch.command, launch.args, { cwd, stdio: "pipe" });
    const session = new AcpSession(child, cwd, allowPermissions);
    try {
      const init = await session.#request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (init?.agentCapabilities?.loadSession !== true) throw new Error("Agent does not support session/load");
      session.sessionId = sessionId;
      await session.#request("session/load", { sessionId, cwd, mcpServers: [] });
      return session;
    } catch {
      session.close();
      throw new Error("Session could not be loaded");
    }
  }

  get alive() { return !this.#closed; }

  // Runs one turn; `onUpdate` receives every session/update until the turn ends.
  // With `onPermission`, permission requests go to it (one-time choices only) instead of the static policy.
  async prompt(text: string, onUpdate: (update: AcpUpdate) => void, onPermission?: PermissionHandler): Promise<string> {
    this.#listener = onUpdate;
    this.#permission = onPermission;
    try {
      const result = await this.#request("session/prompt", {
        sessionId: this.sessionId, prompt: [{ type: "text", text }],
      });
      return result.stopReason;
    } finally {
      this.#listener = undefined;
      this.#permission = undefined;
    }
  }

  cancel() { this.#write({ method: "session/cancel", params: { sessionId: this.sessionId } }); }

  close() {
    this.#closed ??= new Error("ACP session closed");
    this.#child.kill();
  }

  #write(message: object) {
    if (this.#closed) return;
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  #request(method: string, params: object): Promise<any> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write({ id, method, params });
    });
  }

  #onLine(line: string) {
    let message: any;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "ACP error"));
      else pending.resolve(message.result);
    } else if (message.method === "session/update") {
      if (message.params?.sessionId === this.sessionId) this.#listener?.(message.params.update);
    } else if (message.id !== undefined) {
      this.#answer(message);
    }
  }

  // The bot offers no client capabilities; permission requests are rejected unless opted in.
  #answer(request: any) {
    if (request.method === "session/request_permission" && this.#permission) {
      void this.#askPermission(request);
    } else if (request.method === "session/request_permission") {
      const options: { optionId: string; kind: string }[] = request.params?.options ?? [];
      const pick = options.find((o) => o.kind === (this.allowPermissions ? "allow_once" : "reject_once"));
      this.#write({ id: request.id, result: {
        outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" },
      } });
    } else {
      this.#write({ id: request.id, error: { code: -32601, message: "Method not supported" } });
    }
  }

  async #askPermission(request: any) {
    const params = request.params ?? {};
    const options: { optionId: string; kind: string }[] = Array.isArray(params.options) ? params.options : [];
    const allow = options.find((o) => o.kind === "allow_once");
    const reject = options.find((o) => o.kind === "reject_once");
    const tool = params.toolCall ?? {};
    const input = tool.rawInput ?? {};
    const command = Array.isArray(input.command) ? clip(input.command.join(" ")) : clip(input.command);
    const paths = [
      ...(Array.isArray(tool.locations) ? tool.locations.map((l: any) => clip(l?.path)) : []),
      clip(input.path), clip(input.file_path),
    ].filter((p, i, all): p is string => !!p && all.indexOf(p) === i);
    let decision: PermissionDecision = "cancel";
    if (params.sessionId === this.sessionId) {
      try {
        decision = await this.#permission!({
          requestId: String(request.id), toolCallId: clip(tool.toolCallId), title: clip(tool.title) ?? "Tool call",
          kind: clip(tool.kind), command, paths, canAllow: !!allow, canReject: !!reject,
        });
      } catch { decision = "reject"; }
    }
    const pick = decision === "allow" ? allow : decision === "reject" ? reject : undefined;
    this.#write({ id: request.id, result: {
      outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" },
    } });
  }
}
