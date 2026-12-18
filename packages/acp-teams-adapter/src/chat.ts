import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AcpSession, type AcpLaunch, type PermissionDecision, type PermissionRequest } from "./client.ts";
import { parsePersistedSession, type SessionStore } from "./session-store.ts";
import { ToolRun, type ToolPlanSink } from "./tool-progress.ts";

export type AcpChatConfig = {
  allowedUsers: Set<string>;
  allowedRoots: string[];
  launch: AcpLaunch;
  allowPermissions: boolean;
  icons?: Record<string, string>; // optional kind -> icon overrides
  // Opt-in M3: permission requests wait for a one-time allow/reject from the user, and the active turn
  // can be stopped. Never auto-approves; without a host `approval` hook requests are rejected.
  manualApproval?: boolean;
  approvalTimeoutMs?: number; // pending approvals are rejected after this long (default 5 minutes)
  // M4: a text stream is closed and a new one opened after this long (default 9 min; Teams closes at 10)
  // or when it would exceed `maxStreamBytes` of UTF-8 (default 20,000, below the Teams text limit).
  streamRolloverMs?: number;
  maxStreamBytes?: number;
};

const DEFAULT_ROLLOVER_MS = 540_000;
const DEFAULT_MAX_STREAM_BYTES = 20_000;
const MIN_STREAM_BYTES = 1_024;
const encoder = new TextEncoder();

// Splits at a code point boundary so the first part is at most `maxBytes` of UTF-8; text is never altered.
function splitUtf8(value: string, maxBytes: number): [string, string] {
  if (encoder.encode(value).length <= maxBytes) return [value, ""];
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const size = encoder.encode(ch).length;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += ch.length;
  }
  return [value.slice(0, end), value.slice(end)];
}

export type ApprovalCard = {
  actionId: string; // opaque; echo it back in `handleAction`
  title: string;
  kind?: string;
  command?: string;
  paths: string[];
  choices: ("allow" | "reject")[]; // only one-time options the agent offered
};

export type ApprovalSink = {
  // Show the card (after the adapter closed any open stream). A rejection rejects the request.
  request: (card: ApprovalCard) => Promise<unknown>;
  // Optional: disable/update the card with the final state (e.g. "Allowed once", "Expired").
  settle?: (actionId: string, text: string) => Promise<unknown>;
};

export type StopSink = {
  // Called once at turn start, before any stream/plan opens; show a Stop button bound to `actionId`.
  offer: (actionId: string) => Promise<unknown>;
  settle?: (actionId: string, text: string) => Promise<unknown>;
};

export type ChatAction = {
  actionId?: string;
  choice?: string; // "allow" | "reject" for approvals, "stop" for Stop
  conversationId: string;
  userId?: string;
  personal: boolean;
};
export type ActionResult = { ok: boolean; message: string };

type Turn = { id: string; conversationId: string; userId: string; session: AcpSession; stopping: boolean; actions: Set<string> };
type Action = {
  kind: "approval" | "stop"; turn: Turn; settle?: (id: string, text: string) => Promise<unknown>;
  canAllow?: boolean; canReject?: boolean; resolve?: (d: PermissionDecision) => void;
  timer?: ReturnType<typeof setTimeout>; clear?: () => void;
};

const STALE: ActionResult = { ok: false, message: "This action is no longer valid." };
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
const opaqueId = () => randomBytes(16).toString("base64url");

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
  // Optional M3 hooks, used only when `config.manualApproval` is set.
  approval?: ApprovalSink;
  stop?: StopSink;
};

export type SessionFactory = (launch: AcpLaunch, cwd: string, allowPermissions: boolean) => Promise<AcpSession>;
export type SessionLoader = (launch: AcpLaunch, cwd: string, sessionId: string, allowPermissions: boolean) => Promise<AcpSession>;

export type AcpChatOptions = {
  store?: SessionStore; // optional metadata-only persistence; without it sessions do not survive restarts
  load?: SessionLoader; // defaults to AcpSession.load (ACP session/load)
  now?: () => number; // clock for stream rollover; injectable for tests
};

const list = (value?: string) => (value ?? "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);

// Opt-in: returns undefined unless both an AAD user allowlist and allowed roots are configured.
export function acpConfigFromEnv(env = process.env): AcpChatConfig | undefined {
  const allowedUsers = new Set(list(env.ACP_ALLOWED_AAD_IDS).map((s) => s.toLowerCase()));
  const roots = list(env.ACP_ALLOWED_ROOTS);
  if (!allowedUsers.size || !roots.length) return undefined;
  const allowedRoots = roots.map((r) => realpathSync(expandHome(r)));
  const [command = "copilot", ...args] = (env.ACP_COMMAND ?? "copilot --acp").split(/\s+/);
  return { allowedUsers, allowedRoots, launch: { command, args }, allowPermissions: env.ACP_ALLOW_PERMISSIONS === "once",
    manualApproval: env.ACP_MANUAL_APPROVAL === "1" };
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
  #turns = new Map<string, Turn>();
  #actions = new Map<string, Action>();

  config: AcpChatConfig;
  start: SessionFactory;
  load: SessionLoader;
  store?: SessionStore;
  now: () => number;

  constructor(config: AcpChatConfig, start: SessionFactory = AcpSession.start, options: AcpChatOptions = {}) {
    this.config = config;
    this.start = start;
    this.load = options.load ?? AcpSession.load;
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  // Returns true when the message was handled; false leaves it to the bot's other handlers.
  async handle(message: ChatMessage, reply: ChatReply): Promise<boolean> {
    const text = message.text?.trim();
    if (!text || !message.personal || !message.userId ||
        !this.config.allowedUsers.has(message.userId.toLowerCase())) return false;

    const id = message.conversationId;
    if (this.config.manualApproval && /^\/stop$/i.test(text)) {
      const turn = this.#turns.get(message.conversationId);
      if (turn && turn.userId === message.userId.toLowerCase()) this.#stop(turn);
      await reply.send(turn ? "Stopping the current turn…" : "Nothing to stop.");
      return true;
    }
    const newMatch = /^\/new(?:\s+(.+))?$/i.exec(text);
    if (text.startsWith("/") && !newMatch) return false;
    if (this.#busy.has(id)) {
      await reply.send("Still working on the previous prompt.");
      return true;
    }
    this.#busy.add(id);
    try {
      if (newMatch) await this.#new(id, message.userId!.toLowerCase(), newMatch[1]?.trim(), reply);
      else await this.#prompt(id, message.userId!.toLowerCase(), text, reply);
    } finally {
      this.#busy.delete(id);
    }
    return true;
  }

  // Authorized invoke for approval/Stop buttons. Every failure is indistinguishable to the caller.
  handleAction(action: ChatAction): ActionResult {
    const entry = action.actionId ? this.#actions.get(action.actionId) : undefined;
    const user = action.userId?.toLowerCase();
    if (!entry || !action.actionId || !action.personal || !user || !this.config.allowedUsers.has(user)) return STALE;
    const { turn } = entry;
    if (turn.conversationId !== action.conversationId || turn.userId !== user ||
        this.#turns.get(turn.conversationId) !== turn || !turn.session.alive) return STALE;
    if (entry.kind === "stop") {
      if (action.choice !== "stop") return STALE;
      return this.#stop(turn) ? { ok: true, message: "Stopping the current turn…" } : { ok: true, message: "Already stopping." };
    }
    const allowed = action.choice === "allow" ? entry.canAllow : action.choice === "reject" ? entry.canReject : false;
    if (!allowed) return STALE;
    this.#end(action.actionId, action.choice === "allow" ? "allow" : "reject",
      action.choice === "allow" ? "Allowed once." : "Rejected.");
    return { ok: true, message: action.choice === "allow" ? "Allowed once." : "Rejected." };
  }

  // Removes an action; approvals are answered to the agent with `decision` and their card settled.
  #end(id: string, decision?: PermissionDecision, text = "Expired.") {
    const entry = this.#actions.get(id);
    if (!entry) return;
    this.#actions.delete(id);
    entry.turn.actions.delete(id);
    clearTimeout(entry.timer);
    entry.resolve?.(decision ?? "cancel");
    entry.clear?.();
    void Promise.resolve().then(() => entry.settle?.(id, text)).catch(() => {});
  }

  // Returns false when the turn was already stopping.
  #stop(turn: Turn): boolean {
    if (turn.stopping) return false;
    turn.stopping = true;
    turn.session.cancel();
    for (const id of [...turn.actions]) if (this.#actions.get(id)?.kind === "approval") this.#end(id, "cancel", "Cancelled.");
    return true;
  }

  closeAll() {
    for (const id of [...this.#actions.keys()]) this.#end(id, "cancel", "Session closed.");
    for (const session of this.#sessions.values()) session.close();
    this.#sessions.clear();
  }

  async #new(id: string, userId: string, dir: string | undefined, reply: ChatReply) {
    const roots = this.config.allowedRoots;
    if (!dir && roots.length !== 1) {
      // Code spans keep the example literal; Teams markdown would swallow <angle brackets>.
      const list = roots.map((r) => `\`${r}\``).join(", ");
      return void await reply.send(`Usage: \`/new ${roots[0]}\` (a directory under an allowed root: ${list})`);
    }
    let cwd: string;
    let saved = true;
    try {
      cwd = resolveAllowedDir(dir ?? roots[0], roots);
      this.#sessions.get(id)?.close();
      this.#sessions.delete(id);
      const session = await this.start(this.config.launch, cwd, this.config.allowPermissions && !this.config.manualApproval);
      this.#sessions.set(id, session);
      saved = await this.#save(id, userId, session);
    } catch (error) {
      return void await reply.send(`Could not start a session: ${(error as Error).message}`);
    }
    await reply.send(`Started a Copilot session in ${cwd}.${saved ? "" : " It will not survive a restart."} Send a prompt.`);
  }

  async #save(id: string, userId: string, session: AcpSession): Promise<boolean> {
    if (!this.store) return true;
    try {
      const entry = parsePersistedSession({ conversationId: id, userId, sessionId: session.sessionId, cwd: session.cwd,
        updatedAt: new Date(this.now()).toISOString() });
      if (!entry) return false;
      await this.store.set(entry);
      return true;
    } catch {
      return false;
    }
  }

  // Lazily resumes the stored session for this conversation. Returns undefined when there is nothing to
  // resume; throws a safe error when resume is not possible. Never starts a replacement session.
  async #resume(id: string, userId: string): Promise<AcpSession | undefined> {
    if (!this.store) return undefined;
    let entry;
    try {
      entry = parsePersistedSession(await this.store.get(id));
    } catch {
      throw new Error("store");
    }
    if (!entry) return undefined;
    if (entry.conversationId !== id || entry.userId !== userId) throw new Error("scope");
    try {
      const cwd = resolveAllowedDir(entry.cwd, this.config.allowedRoots);
      return await this.load(this.config.launch, cwd, entry.sessionId, this.config.allowPermissions && !this.config.manualApproval);
    } catch {
      throw new Error("load");
    }
  }

  async #prompt(id: string, userId: string, text: string, reply: ChatReply) {
    let session = this.#sessions.get(id);
    if (!session?.alive) {
      this.#sessions.delete(id);
      session = undefined;
      try {
        session = await this.#resume(id, userId);
      } catch {
        return void await reply.send("I couldn't resume your previous session, so nothing was sent. Start a new one with /new (add a directory if needed).");
      }
      if (!session) return void await reply.send("No active session. Start one with /new <directory>.");
      this.#sessions.set(id, session);
    }
    let streamed = false;
    let textOpen = false;
    let usedPlan = false;
    let carded = false;
    const manual = !!this.config.manualApproval;
    const turn: Turn = { id: opaqueId(), conversationId: id, userId, session, stopping: false, actions: new Set() };
    if (manual) this.#turns.set(id, turn);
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
    // All agent text goes through here: ordered, exact, and rolled over before the stream gets too old or
    // too large (UTF-8 bytes). Only one text stream is open at a time.
    const maxBytes = Math.max(MIN_STREAM_BYTES, this.config.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES);
    const rolloverMs = this.config.streamRolloverMs ?? DEFAULT_ROLLOVER_MS;
    let openedAt = 0;
    let openBytes = 0;
    const emitText = async (chunk: string) => {
      let rest = chunk;
      while (rest) {
        if (textOpen && this.now() - openedAt >= rolloverMs) await closeText();
        if (!textOpen) {
          textOpen = true;
          openedAt = this.now();
          openBytes = 0;
        }
        const [head, tail] = splitUtf8(rest, maxBytes - openBytes);
        if (head) {
          reply.stream.emit(head);
          openBytes += encoder.encode(head).length;
        }
        rest = tail;
        if (rest) await closeText();
      }
    };
    const register = (action: Omit<Action, "turn">) => {
      const actionId = opaqueId();
      this.#actions.set(actionId, { ...action, turn });
      turn.actions.add(actionId);
      return actionId;
    };
    const onPermission = (request: PermissionRequest) => new Promise<PermissionDecision>((resolve) => {
      const sink = reply.approval;
      const choices: ("allow" | "reject")[] = [];
      if (request.canAllow) choices.push("allow");
      if (request.canReject) choices.push("reject");
      if (!sink || !choices.length || turn.stopping) return resolve(turn.stopping || !choices.length ? "cancel" : "reject");
      const task = async () => {
        let actionId: string | undefined;
        try {
          await closeText();
          carded = true;
          const toolId = request.toolCallId;
          if (run && toolId) {
            usedPlan = true;
            await run.setWaiting(toolId, true, request.title);
          }
          if (turn.stopping) return resolve("cancel");
          const timeout = this.config.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
          actionId = register({
            kind: "approval", canAllow: request.canAllow, canReject: request.canReject, settle: sink.settle, resolve,
            timer: setTimeout(() => this.#end(actionId!, request.canReject ? "reject" : "cancel", "Expired."), timeout),
            clear: () => { if (run && toolId) enqueue(() => run.setWaiting(toolId, false).catch(() => {})); },
          });
          this.#actions.get(actionId)!.timer?.unref?.();
          await sink.request({ actionId, title: request.title, kind: request.kind, command: request.command,
            paths: request.paths, choices });
        } catch {
          // Send failure: drop the pending action and reject rather than leave the agent waiting.
          if (actionId) this.#end(actionId, "reject", "Could not be shown.");
          else resolve("reject");
          await Promise.resolve(reply.send("Could not show the approval card; the request was rejected.")).catch(() => {});
        }
      };
      queue = queue.then(task, () => { resolve("reject"); });
    });
    try {
      if (manual && reply.stop) {
        const stopId = register({ kind: "stop", settle: reply.stop.settle });
        try { await reply.stop.offer(stopId); } catch { this.#end(stopId); }
      }
      const stop = await session.prompt(text, (update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          const chunk: string = update.content.text;
          streamed = true;
          enqueue(async () => {
            await run?.finish();
            await emitText(chunk);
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
      }, manual ? onPermission : undefined);
      await queue;
      await run?.finish();
      if (turn.stopping && stop === "cancelled") {
        await emitText(`${streamed ? "\n\n" : ""}⏹ Stopped.`);
      } else if (!streamed) {
        await emitText(`(no text reply; stop reason: ${stop})`);
      }
    } catch (error) {
      await queue.catch(() => {});
      await run?.fail().catch(() => {});
      await emitText(`${streamed ? "\n\n" : ""}Copilot session error: ${(error as Error).message}`).catch(() => {});
    }
    try {
      if (textOpen || (!usedPlan && !carded)) await reply.stream.close();
    } finally {
      if (manual) {
        for (const actionId of [...turn.actions]) this.#end(actionId, "cancel", turn.stopping ? "Stopped." : "Finished.");
        if (this.#turns.get(id) === turn) this.#turns.delete(id);
      }
    }
  }
}
