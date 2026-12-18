import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AcpSession, type AcpLaunch } from "./client.ts";
import { ToolRun, type ToolPlanSink } from "./tool-progress.ts";

export type AcpChatConfig = {
  allowedUsers: Set<string>;
  allowedRoots: string[];
  launch: AcpLaunch;
  allowPermissions: boolean;
  icons?: Record<string, string>; // optional kind -> icon overrides
};

export type ChatMessage = {
  text?: string;
  conversationId: string;
  userId?: string; // AAD object id of the sender
  personal: boolean;
};

export type ChatReply = {
  send: (text: string) => Promise<unknown>;
  stream: { emit: (text: string) => void; update: (text: string) => void; close: () => unknown };
  // Optional. When present, tool calls render as ordered plan segments between text segments;
  // when absent, behavior is the M1 text-only stream.
  plan?: ToolPlanSink;
};

export type SessionFactory = (launch: AcpLaunch, cwd: string, allowPermissions: boolean) => Promise<AcpSession>;

const list = (value?: string) => (value ?? "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);

// Opt-in: returns undefined unless both an AAD user allowlist and allowed roots are configured.
export function acpConfigFromEnv(env = process.env): AcpChatConfig | undefined {
  const allowedUsers = new Set(list(env.ACP_ALLOWED_AAD_IDS).map((s) => s.toLowerCase()));
  const roots = list(env.ACP_ALLOWED_ROOTS);
  if (!allowedUsers.size || !roots.length) return undefined;
  const allowedRoots = roots.map((r) => realpathSync(expandHome(r)));
  const [command = "copilot", ...args] = (env.ACP_COMMAND ?? "copilot --acp").split(/\s+/);
  return { allowedUsers, allowedRoots, launch: { command, args }, allowPermissions: env.ACP_ALLOW_PERMISSIONS === "once" };
}

const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(homedir(), p.slice(1)) : p);

export function resolveAllowedDir(input: string, roots: string[]): string {
  let real: string;
  try {
    real = realpathSync(path.resolve(expandHome(input)));
    if (!statSync(real).isDirectory()) throw new Error();
  } catch {
    throw new Error(`Not an existing directory: ${input}`);
  }
  const inside = roots.some((root) => {
    const rel = path.relative(root, real);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!inside) throw new Error("That directory is outside the allowed roots.");
  return real;
}

export class AcpChat {
  #sessions = new Map<string, AcpSession>();
  #busy = new Set<string>();

  config: AcpChatConfig;
  start: SessionFactory;

  constructor(config: AcpChatConfig, start: SessionFactory = AcpSession.start) {
    this.config = config;
    this.start = start;
  }

  // Returns true when the message was handled; false leaves it to the bot's other handlers.
  async handle(message: ChatMessage, reply: ChatReply): Promise<boolean> {
    const text = message.text?.trim();
    if (!text || !message.personal || !message.userId ||
        !this.config.allowedUsers.has(message.userId.toLowerCase())) return false;

    const id = message.conversationId;
    const newMatch = /^\/new(?:\s+(.+))?$/i.exec(text);
    if (text.startsWith("/") && !newMatch) return false;
    if (this.#busy.has(id)) {
      await reply.send("Still working on the previous prompt.");
      return true;
    }
    this.#busy.add(id);
    try {
      if (newMatch) await this.#new(id, newMatch[1]?.trim(), reply);
      else await this.#prompt(id, text, reply);
    } finally {
      this.#busy.delete(id);
    }
    return true;
  }

  closeAll() {
    for (const session of this.#sessions.values()) session.close();
    this.#sessions.clear();
  }

  async #new(id: string, dir: string | undefined, reply: ChatReply) {
    const roots = this.config.allowedRoots;
    if (!dir && roots.length !== 1) {
      // Code spans keep the example literal; Teams markdown would swallow <angle brackets>.
      const list = roots.map((r) => `\`${r}\``).join(", ");
      return void await reply.send(`Usage: \`/new ${roots[0]}\` (a directory under an allowed root: ${list})`);
    }
    let cwd: string;
    try {
      cwd = resolveAllowedDir(dir ?? roots[0], roots);
      this.#sessions.get(id)?.close();
      this.#sessions.delete(id);
      this.#sessions.set(id, await this.start(this.config.launch, cwd, this.config.allowPermissions));
    } catch (error) {
      return void await reply.send(`Could not start a session: ${(error as Error).message}`);
    }
    await reply.send(`Started a Copilot session in ${cwd}. Send a prompt.`);
  }

  async #prompt(id: string, text: string, reply: ChatReply) {
    const session = this.#sessions.get(id);
    if (!session?.alive) {
      this.#sessions.delete(id);
      return void await reply.send("No active session. Start one with /new <directory>.");
    }
    let streamed = false;
    let textOpen = false;
    let usedPlan = false;
    const run = reply.plan && new ToolRun(reply.plan, this.config.icons);
    // Updates are applied in arrival order; a plan is never touched while a text stream is open.
    let queue: Promise<void> = Promise.resolve();
    const enqueue = (task: () => Promise<unknown> | unknown) => {
      queue = queue.then(async () => { await task(); });
    };
    const closeText = async () => {
      if (!textOpen) return;
      textOpen = false;
      await reply.stream.close();
    };
    try {
      const stop = await session.prompt(text, (update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          const chunk: string = update.content.text;
          streamed = true;
          if (!run) return void reply.stream.emit(chunk);
          enqueue(async () => {
            await run.finish();
            textOpen = true;
            reply.stream.emit(chunk);
          });
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          if (run) {
            enqueue(async () => {
              if (!run.open) await closeText();
              usedPlan = true;
              await run.apply(update);
            });
          } else if (update.sessionUpdate === "tool_call" && !streamed && update.title) {
            reply.stream.update(`Working: ${update.title}`);
          }
        }
      });
      await queue;
      await run?.finish();
      if (!streamed) {
        textOpen = true;
        reply.stream.emit(`(no text reply; stop reason: ${stop})`);
      }
    } catch (error) {
      await queue.catch(() => {});
      await run?.fail().catch(() => {});
      textOpen = true;
      reply.stream.emit(`${streamed ? "\n\n" : ""}Copilot session error: ${(error as Error).message}`);
    }
    if (textOpen || !usedPlan) await reply.stream.close();
  }
}
