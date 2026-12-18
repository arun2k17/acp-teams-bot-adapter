# ACP ⇄ Teams Bot Adapter — v0 spec

Status: draft · 2026-12-03

## 1. Goal

Make talking to a coding agent in a Teams 1:1 chat feel like Copilot CLI: live steps with icons, a streamed Markdown answer, approvals when the agent needs them.

Two deliverables, one repo:

| Package | What it is |
|---|---|
| `packages/adapter` (`acp-teams-adapter`) | **The product.** A library any Teams bot can use. Speaks ACP to an agent, renders agent activity with Teams primitives (plan steps, streaming, Adaptive Cards), and turns Teams input back into ACP calls. |
| `apps/reference-bot` | Minimal local bot that uses the library to drive `copilot --acp`. Shows how to wire it up; holds no rendering logic of its own. |

### Non-goals for v0

- Two-way sync with a terminal, multiple clients, AHP.
- Group chats, channels, multiple users.
- Hosting in the cloud. Everything runs on the developer's machine.
- Changes to the Teams client or platform.

## 2. Stack

- TypeScript, Node ≥ 20, npm workspaces.
- ACP: `@agentclientprotocol/sdk` (2.12.x), client side, over stdio.
- Teams: `@microsoft/teams.apps` / `teams.api` / `teams.cards` (≥ 2.2.0 for the plan API; plan API is experimental/preview).
- Local Teams access: Microsoft 365 Agents Playground for dev loop; Dev Tunnel for real Teams.

```
acp-teams-bot-adapter/
├─ packages/adapter/        # library
│  └─ src/{index,agent,session-store,render-model,teams-renderer,icons,cards}.ts
├─ apps/reference-bot/      # sample bot
└─ docs/spec-v0.md
```

## 3. Library design

```
Teams activity ──► AcpTeamsAdapter ──► AgentConnection ──ACP/stdio──► agent (copilot --acp)
                        ▲                     │ session/update, request_permission
                        │                     ▼
                  TeamsRenderer ◄──── RenderModel events
          (plan steps, stream, cards)
```

| Module | Responsibility |
|---|---|
| `AgentConnection` | Spawns the agent process, runs `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`. Answers `session/request_permission`. Restarts the process if it dies. |
| `SessionStore` | Maps Teams conversation id → ACP session id + cwd. Interface with a JSON-file default implementation. |
| `RenderModel` | Protocol-neutral events (below). The only thing the renderer sees, so an AHP front end can be added later. |
| `TeamsRenderer` | One instance per turn. Serializes text streams, tool-run plans, and pending cards; coalesces short text bursts. Handles Teams limits and the configured render mode. |
| `icons`, `cards` | Kind→emoji map and Adaptive Card builders. Both overridable. |

### 3.1 Public API (sketch)

```ts
import { AcpTeamsAdapter, JsonFileSessionStore } from 'acp-teams-adapter';

const adapter = new AcpTeamsAdapter({
  agent: { command: 'copilot', args: ['--acp'], cwd: process.cwd() },
  store: new JsonFileSessionStore('.data/sessions.json'),
  allowedUsers: [process.env.OWNER_AAD_ID!],   // required; see §7
  allowedRoots: ['~/github'],                  // required; /new only under these (§5.1)
  renderMode: 'segmented',                     // default; 'concurrent' is opt-in (§5.2)
  textSegments: { minChars: 128, idleMs: 800 }, // configurable coalescing (§5.2)
  icons: { /* optional overrides */ },
});

app.on('message', (ctx) => adapter.handleMessage(ctx));        // prompts and /commands
app.on('card.action', (ctx) => adapter.handleCardAction(ctx)); // approvals, answers
```

Hooks: `onTurnStart`, `onTurnEnd`, `onError`, plus a `renderer` override for custom presentation.
`renderMode` accepts `'segmented' | 'concurrent'`; enable `'concurrent'` only after
real Teams testing confirms that simultaneous plan updates and text look coherent.
`textSegments.minChars` and `textSegments.idleMs` must be positive integers.

### 3.2 Render model

| Event | Fields |
|---|---|
| `text` | chunk |
| `thought` | chunk |
| `step` | id, kind, status, title, detail?, locations?, diff?, output? |
| `permission` | requestId, stepId, options[{id, name, kind}] |
| `turnEnd` | reason: end_turn / max_tokens / refusal / cancelled |
| `error` | message, retryable |

## 4. ACP → Teams mapping

The table uses the default segmented strategy unless a concurrent-mode difference
is stated; lifecycle details and the single-plan fallback are in §5.2.

| ACP | Render model | Teams |
|---|---|---|
| `agent_message_chunk` | `text` | Coalesced into the current text segment (`extendedmarkdown`); close any preceding tool-run plan before opening its stream (§5.2). |
| `agent_thought_chunk` | `thought` | Segmented: text in the current text segment, labeled "💭 Thinking" per contiguous thought run. Concurrent: one thinking plan step per contiguous run, description = trimmed text. |
| `tool_call` | `step` | Segmented: finalize preceding text, start a plan for the tool run if needed, then add a step. id = `toolCallId`, version 1. |
| `tool_call_update` | `step` | Update the step in its tool-run plan, version + 1; never update a plan while a stream is open in segmented mode. |
| status `pending` / `in_progress` / `completed` | | step `proposed` / `active` / `completed` |
| status `failed` | | step `completed`, title prefixed ❌ (Teams has no failed status) |
| content `diff` | `step.diff` | Description: `+N −M path` and a short ` ```diff ` excerpt. |
| content `terminal` / text | `step.output` | Description: last ~20 lines in a code fence. |
| `locations` | | Description: `path:line` list. |
| `plan` (agent's todo list) | | Steps with id `todo-<n>` in the current tool-run plan; apply the same text-to-plan boundary before sending them. |
| `session/request_permission` | `permission` | Step title "🔐 Waiting for approval: …"; send approval card (§5.3). |
| `session/prompt` result | `turnEnd` | Segmented: finish the current plan on a plain completion message, then flush/finalize remaining text. Concurrent: final stream carries `plan.completion()`. Single-plan fallback: complete on the last message (§5.2). |
| JSON-RPC error / process exit | `error` | Finalize any text stream; call `plan.error()` if a plan is open, then send an error message with a Retry card. |

### 4.1 Icons (overridable)

| kind | icon | kind | icon |
|---|---|---|---|
| read | 📄 | execute | ▶️ |
| edit | ✏️ | think | 💭 |
| delete | 🗑️ | fetch | 🌐 |
| move | ↪️ | switch_mode | 🔀 |
| search | 🔍 | other | 🔧 |

Extra: approval 🔐, failed ❌, sub-agent 🤖, agent todo ☑️.

Step title = `<icon> <agent title>`, trimmed to 80 chars.

## 5. Flows

### 5.1 Commands (reference bot, implemented by the library)

| Command | Action |
|---|---|
| `/new [path]` | `session/new` with cwd = path or default; replaces the conversation's session. Replies with session id and cwd. The path must resolve (after `realpath`, so symlinks and `..` can't escape) to a directory under one of the configured `allowedRoots`; otherwise refuse and list the roots. |
| `/status` | Session id, cwd, agent, whether a turn is running. |
| `/help` | Lists commands. |
| any other text | `session/prompt` into the current session. No session → reply "Send /new to start". |

Only one turn at a time per conversation. A message sent during a turn gets "Still working, press Stop or wait."

### 5.2 Turn

**Default: `renderMode: 'segmented'`.** Render an ordered transcript:
text stream → completed tool-run plan → text stream → completed tool-run plan →
final answer stream. Only one stream or tool-run plan is open at a time; a new
segment waits for the previous segment's final send to succeed. Every segment is
bound to the original user prompt; do not invent extra user activities to create
more plans.

1. Teams message arrives. Send `session/prompt` and feed every `session/update`
   through the render model. Do not start a plan merely to show thinking.
2. Buffer consecutive message/thought chunks together. Open a text stream after
   at least `textSegments.minChars` buffered characters (default 128), or after
   `textSegments.idleMs` with no new text (default 800 ms), whichever comes first.
   Further chunks append to that stream. Idle expiry finalizes the text segment;
   rapid short chunks share a bubble instead of creating a bubble per chunk.
3. Before the first tool call in a contiguous tool run, flush any buffered text
   and finalize its stream. A tool boundary or turn end flushes even a shorter
   burst to preserve order; never delay text across a tool run just to meet the
   minimum length. Start a plan (`ctx.plan().start(...)`) only after the stream
   is closed. Add/update tool steps as events arrive.
4. A tool run ends when its known tool calls have all reached terminal status and
   the next text segment is ready, or the turn ends. Complete its steps and send
   a plain message carrying `plan.completion()` with a short tool-run summary.
   Await that send before opening the next text stream. If text arrives while
   tools are still active, buffer it until the run can complete; do not stream it
   over an active plan. Keep accepting tool updates while it is buffered.
5. Repeat for subsequent text and tool runs. Each run uses distinct step IDs
   (ACP tool-call IDs) and increasing versions for changed steps. At normal turn
   end, complete any remaining tool run and flush/finalize the final answer.
   Never start an empty plan or emit an empty text bubble.
6. User presses **Stop** → `session/cancel`; cancel buffered output, finalize an
   open stream, or stop an open plan. Ignore `PlanConflict` only for late updates
   after cancellation, not for failed segment creation/completion.

**Multiple-plan fallback (pending §10.5):** if Teams permits only one plan per
prompt, start one plan at the first tool run and keep it open between text
segments. Finalize every text stream before adding/updating tool steps; while a
stream is open, buffer plan updates without sending them. Flush those updates
after the stream closes and complete the plan on the last message (use a plain
final message if §10.2 requires it). This is an explicit exception to the
per-run-plan lifecycle: the plan remains open but never updates during text.
Do not silently retry a rejected second start as if a separate plan succeeded;
record the service result and select this fallback before enabling that path.

**Opt-in: `renderMode: 'concurrent'`.** Start one prompt-bound plan immediately,
including a thinking step, update it as tools/thoughts arrive, and stream message
text at the same time. Mark open steps completed when the prompt resolves and
close the final stream with `plan.completion()` attached. Retain the same short
burst coalescing and error/cancellation handling. Enable this only if Teams
evidence for §10.1 and §10.2 shows both correct lifecycle behavior and coherent UX;
HTTP acceptance in Playground alone is insufficient.

### 5.3 Approval (bubble break allowed)

1. `request_permission` arrives. Flush/finalize any preceding text first, then
   open/update its tool-run plan and mark the step "🔐 Waiting for approval".
2. Ensure no stream is open before sending a card. Leave the tool-run plan open
   while waiting; an approval pause is not the end of that run.
3. Send an Adaptive Card. It shows the tool title, full command or path, diff summary, and one button per agent option (allow once / allow always / reject).
4. On `card.action`, reply to the agent with the chosen `optionId`. Update the card to show the choice and who made it.
5. Continue the tool run after approval. In segmented mode, complete its plan on
   a plain message before opening the next text stream. In concurrent mode or
   the single-plan fallback, retain the turn's plan and complete it as in §5.2.
6. If the turn is cancelled while a card is pending, reply `cancelled` and disable the card.

### 5.4 Long turns

- When a stream reaches 9 minutes, close it and open a new one (rollover). Teams closes streams after 10 minutes.
- An open tool-run plan survives up to 24 hours of inactivity. It is not a
  whole-turn anchor in the default per-run segmented strategy.
- If the final text send fails because its stream expired, send the answer as a
  normal message. Attach plan completion only for a still-open whole-turn plan
  in concurrent mode or the single-plan fallback; never complete an already
  completed tool-run plan again.

### 5.5 Restart

On startup, conversations in the store are not resumed eagerly. On the next message, call `session/load`, or ask the user to `/new` if loading fails.

## 6. Teams limits the library hides

| Limit | Handling |
|---|---|
| Stream: 1 update/s, 10 min, one per conversation | Throttle and coalesce; rollover (§5.4). |
| Cards render only after the stream closes | Close the stream before every card (§5.3). |
| 100 KB per message | Trim step descriptions; split the answer into extra messages if needed. |
| Plan: first update within 5 min; multiple plans per user message unverified; no read API | Start/update each tool-run plan together after closing text. Do not delay its first update. Keep state in memory; versions only go up. Verify multiple prompt-bound starts in M0 d; use the single-plan fallback if only one is permitted (§5.2). |
| No `failed` step status | ❌ prefix. |

## 7. Security

The agent runs on your machine with your files and shell.

- `allowedUsers` is required. Messages from anyone else get a refusal, and the agent is never called.
- `allowedRoots` is required. `/new` only starts sessions in directories under these roots (§5.1); the default cwd must be inside one.
- The library never auto-approves. "Allow always" is passed to the agent, which owns that rule.
- Approval cards show the command and path in full, not just the agent's title.
- Secrets (bot app id and password, tunnel) come from `.env`, which is gitignored.

## 8. Testing

- Unit: mapping table (ACP update → render model → Teams calls) with a fake agent and a fake Teams context.
- Fake agent: a small ACP agent script that plays back recorded `session/update` sequences (text only, tool calls, failures, permission, cancel).
- Manual: reference bot in Agents Playground, then in Teams through a Dev Tunnel.

## 9. Milestones

| # | Done when |
|---|---|
| M0 | Spike that answers open questions 1, 2, and 5 (§10) in Playground and Teams: (a) concurrent plan updates and text; (b) card mid-plan; (c) later stream completes an open plan; (d) alternating finalized text, completed multi-step plan, text, second completed plan, final text for one prompt. Record screenshots, collapsed-block order, bubble noise, and fallbacks in `docs/spike-m0.md`; do not infer Teams plan rendering from Playground acceptance. |
| M1 | `/new` + prompt → streamed answer (no plan). |
| M2 | Segmented text/thought bursts and tool-run plans with icons; configurable burst coalescing; ❌ on failure. Concurrent thinking steps only in opt-in concurrent mode. |
| M3 | Approval cards; Stop → cancel. |
| M4 | Restart with `session/load`; stream rollover; size trimming. |
| M5 | README for both packages; library published as an npm package (private or public, to be decided). |

## 10. Open questions

1. Can plan updates and the content stream run at the same time for one user message, and does it look coherent? **Playground accepts the requests but has no plan UI; unverified in Teams.** Segmented rendering is the default even if concurrency is supported. Enable concurrent mode only with positive Teams evidence; otherwise keep it disabled. If plan rendering itself fails, skip plans and append step progress to streamed text content, not informative typing updates (which disappear once content starts).
2. Does a stream closed without plan completion, followed by a later stream carrying the completion, render cleanly? **Clean text rollover in Playground; plan completion unverified in Teams.** Relevant to concurrent mode and the single-plan fallback. Fallback if not: complete the plan on a plain final message instead of a stream. Per-run segmented plans already complete on plain messages before the next text stream.
3. ~~Should `/new` accept only paths under an allowed root?~~ **Decided: yes** (`allowedRoots`, §5.1, §7).
4. ~~Library name and npm scope.~~ **Decided: `acp-teams-adapter`, unscoped.**
5. Can one user prompt have several completed plans in transcript order? Does
   each tool run render as its own collapsed **Completed steps** block between
   the correct text bubbles, and how noisy are the resulting bubbles?
   **M0 d tests this; unverified in Teams.** If multiple plans are not permitted,
   use one plan for the whole turn, keep it open between text segments, never
   send plan updates while a stream is open, and complete it on the last message
   (§5.2). Use configurable text coalescing to reduce small bubbles without
   reordering content.
