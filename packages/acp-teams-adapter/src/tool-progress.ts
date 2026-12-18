// Host-agnostic tool-progress rendering. No Teams SDK types: the bot maps ToolPlanSink to ctx.plan().

export type ToolStepStatus = "proposed" | "active" | "completed";
export type ToolStep = { id: string; version: number; title: string; status: ToolStepStatus };

export type ToolPlanSink = {
  start: (steps: ToolStep[]) => Promise<unknown>;
  update: (steps: ToolStep[]) => Promise<unknown>;
  // Sends the plan-completion message (plain message, not a stream) with a short summary.
  complete: (summary: string) => Promise<unknown>;
  // Optional: mark an open plan as failed when the turn errors.
  error?: () => Promise<unknown>;
};

export const DEFAULT_ICONS: Record<string, string> = {
  read: "📄", edit: "✏️", delete: "🗑️", move: "↪️", search: "🔍",
  execute: "▶️", think: "💭", fetch: "🌐", switch_mode: "🔀", other: "🔧",
};
export const FAILED_ICON = "❌";
const MAX_TITLE = 80;

type Tool = { step: ToolStep; kind: string; title: string; failed: boolean; waiting?: boolean };

export function renderTitle(icon: string, title: string, failed = false): string {
  const text = `${failed ? `${FAILED_ICON} ` : ""}${icon} ${title}`.replace(/\s+/g, " ").trim();
  const chars = [...text];
  return chars.length > MAX_TITLE ? `${chars.slice(0, MAX_TITLE - 1).join("")}…` : text;
}

const statusOf = (status: unknown): { status: ToolStepStatus; failed: boolean } | undefined => {
  switch (status) {
    case "pending": return { status: "proposed", failed: false };
    case "in_progress": return { status: "active", failed: false };
    case "completed": return { status: "completed", failed: false };
    case "failed": return { status: "completed", failed: true }; // Teams has no failed status
    default: return undefined;
  }
};

// Tracks one tool run (a contiguous group of tool calls between text segments).
// Only titles, kinds and statuses are rendered; arguments, outputs and thoughts never are.
export class ToolRun {
  #tools = new Map<string, Tool>();
  #started = false;
  #icons: Record<string, string>;

  constructor(private sink: ToolPlanSink, icons: Record<string, string> = {}) {
    this.#icons = { ...DEFAULT_ICONS, ...icons };
  }

  get open() { return this.#started; }

  async apply(update: { sessionUpdate: string; [key: string]: any }) {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id) return;
    let tool = this.#tools.get(id);
    const parsed = statusOf(update.status);
    const kind = typeof update.kind === "string" ? update.kind : undefined;
    const title = typeof update.title === "string" && update.title.trim() ? update.title : undefined;
    if (!tool) {
      tool = { step: { id, version: 0, title: "", status: "proposed" }, kind: kind ?? "other", title: title ?? "Tool call", failed: false };
      this.#tools.set(id, tool);
    } else {
      if (kind) tool.kind = kind;
      if (title) tool.title = title;
    }
    if (parsed && tool.waiting) tool.waiting = false;
    if (parsed) {
      // A terminal state is sticky; late duplicates cannot reopen it.
      if (tool.step.status !== "completed") { tool.step.status = parsed.status; tool.failed = parsed.failed; }
    }
    await this.#publish(tool);
  }

  // Marks a step as waiting for manual approval (or clears it); the plan stays open meanwhile.
  async setWaiting(id: string, waiting: boolean, title?: string) {
    let tool = this.#tools.get(id);
    if (!tool) {
      if (!waiting) return;
      tool = { step: { id, version: 0, title: "", status: "active" }, kind: "other", title: title ?? "Tool call", failed: false };
      this.#tools.set(id, tool);
    } else if (!waiting && !tool.waiting) return;
    if (tool.step.status === "completed") return;
    tool.waiting = waiting;
    await this.#publish(tool);
  }

  async #publish(tool: Tool) {
    this.#render(tool);
    if (!this.#started) {
      this.#started = true;
      await this.sink.start([{ ...tool.step }]);
    } else {
      await this.sink.update([{ ...tool.step }]);
    }
  }

  #render(tool: Tool) {
    const icon = this.#icons[tool.kind] ?? this.#icons.other ?? DEFAULT_ICONS.other;
    tool.step.title = tool.waiting
      ? renderTitle("🔐", `Waiting for approval: ${tool.title}`)
      : renderTitle(icon, tool.title, tool.failed);
    tool.step.version += 1;
  }

  // Completes unfinished steps and sends the completion message; no-op when no plan is open.
  async finish() {
    if (!this.#started) return;
    const pending: ToolStep[] = [];
    for (const tool of this.#tools.values()) {
      if (tool.step.status === "completed") continue;
      tool.step.status = "completed";
      tool.waiting = false;
      this.#render(tool);
      pending.push({ ...tool.step });
    }
    if (pending.length) await this.sink.update(pending);
    const failed = [...this.#tools.values()].filter((t) => t.failed).length;
    const total = this.#tools.size;
    await this.sink.complete(
      `${total} tool call${total === 1 ? "" : "s"} completed${failed ? `, ${failed} failed` : ""}`);
    this.#reset();
  }

  async fail() {
    if (!this.#started) return;
    await this.sink.error?.();
    this.#reset();
  }

  #reset() {
    this.#tools.clear();
    this.#started = false;
  }
}
