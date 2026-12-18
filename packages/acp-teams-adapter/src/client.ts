import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export type AcpUpdate = { sessionUpdate: string; [key: string]: any };
export type AcpLaunch = { command: string; args: string[] };

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

// Minimal ACP client: JSON-RPC 2.0 over newline-delimited stdio with one agent process.
export class AcpSession {
  #child: ChildProcessWithoutNullStreams;
  #next = 1;
  #pending = new Map<number, Pending>();
  #closed?: Error;
  #listener?: (update: AcpUpdate) => void;
  sessionId = "";

  readonly cwd: string;
  readonly allowPermissions: boolean;

  private constructor(child: ChildProcessWithoutNullStreams, cwd: string, allowPermissions: boolean) {
    this.#child = child;
    this.cwd = cwd;
    this.allowPermissions = allowPermissions;
    createInterface({ input: child.stdout }).on("line", (line) => this.#onLine(line));
    child.stderr.resume();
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

  get alive() { return !this.#closed; }

  // Runs one turn; `onUpdate` receives every session/update until the turn ends.
  async prompt(text: string, onUpdate: (update: AcpUpdate) => void): Promise<string> {
    this.#listener = onUpdate;
    try {
      const result = await this.#request("session/prompt", {
        sessionId: this.sessionId, prompt: [{ type: "text", text }],
      });
      return result.stopReason;
    } finally {
      this.#listener = undefined;
    }
  }

  cancel() { this.#write({ method: "session/cancel", params: { sessionId: this.sessionId } }); }

  close() {
    this.#closed ??= new Error("ACP session closed");
    this.#child.kill();
  }

  #write(message: object) {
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
    if (request.method === "session/request_permission") {
      const options: { optionId: string; kind: string }[] = request.params?.options ?? [];
      const pick = options.find((o) => o.kind === (this.allowPermissions ? "allow_once" : "reject_once"));
      this.#write({ id: request.id, result: {
        outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" },
      } });
    } else {
      this.#write({ id: request.id, error: { code: -32601, message: "Method not supported" } });
    }
  }
}
