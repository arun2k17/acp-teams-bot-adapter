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
| `TeamsRenderer` | One instance per turn. Owns the plan, the stream and pending cards. Handles Teams limits. |
| `icons`, `cards` | Kind→emoji map and Adaptive Card builders. Both overridable. |

### 3.1 Public API (sketch)

```ts
import { AcpTeamsAdapter, JsonFileSessionStore } from 'acp-teams-adapter';

const adapter = new AcpTeamsAdapter({
  agent: { command: 'copilot', args: ['--acp'], cwd: process.cwd() },
  store: new JsonFileSessionStore('.data/sessions.json'),
  allowedUsers: [process.env.OWNER_AAD_ID!],   // required; see §7
  allowedRoots: ['~/github'],                  // required; /new only under these (§5.1)
  icons: { /* optional overrides */ },
});

app.on('message', (ctx) => adapter.handleMessage(ctx));        // prompts and /commands
app.on('card.action', (ctx) => adapter.handleCardAction(ctx)); // approvals, answers
```

Hooks: `onTurnStart`, `onTurnEnd`, `onError`, plus a `renderer` override for custom presentation.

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

| ACP | Render model | Teams |
|---|---|---|
| `agent_message_chunk` | `text` | Appended to the streamed answer (`extendedmarkdown`). |
| `agent_thought_chunk` | `thought` | One "💭 Thinking" plan step per contiguous run; description = trimmed text. |
| `tool_call` | `step` | New plan step. id = `toolCallId`, version 1. |
| `tool_call_update` | `step` | Same step, version + 1. |
| status `pending` / `in_progress` / `completed` | | step `proposed` / `active` / `completed` |
| status `failed` | | step `completed`, title prefixed ❌ (Teams has no failed status) |
| content `diff` | `step.diff` | Description: `+N −M path` and a short ` ```diff ` excerpt. |
| content `terminal` / text | `step.output` | Description: last ~20 lines in a code fence. |
| `locations` | | Description: `path:line` list. |
| `plan` (agent's todo list) | | Plan steps with id `todo-<n>`. |
| `session/request_permission` | `permission` | Step title "🔐 Waiting for approval: …"; send approval card (§5.3). |
| `session/prompt` result | `turnEnd` | Complete the plan through the final stream activity. |
| JSON-RPC error / process exit | `error` | `plan.error()` and an error message with a Retry card. |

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

1. Teams message arrives. Start a plan bound to it (`ctx.plan()`), first step "💭 Thinking", `active`.
2. Send `session/prompt`. Feed every `session/update` through the render model.
3. Steps update the plan. Text appends to the stream (the SDK throttles to 1 update/s).
4. Prompt resolves. Mark open steps `completed`, close the stream with `plan.completion()` attached.
5. User presses **Stop** → `session/cancel`; close the stream; ignore `PlanConflict` from late updates.

### 5.3 Approval (bubble break allowed)

1. `request_permission` arrives. Mark its step "🔐 Waiting for approval".
2. If a stream is open, close it with the text so far (no plan completion).
3. Send an Adaptive Card. It shows the tool title, full command or path, diff summary, and one button per agent option (allow once / allow always / reject).
4. On `card.action`, reply to the agent with the chosen `optionId`. Update the card to show the choice and who made it.
5. Continue the turn. New text opens a new stream. The final stream carries the plan completion.
6. If the turn is cancelled while a card is pending, reply `cancelled` and disable the card.

### 5.4 Long turns

- When a stream reaches 9 minutes, close it and open a new one (rollover). Teams closes streams after 10 minutes.
- The plan survives up to 24 hours of inactivity, so it stays the progress anchor.
- If the final send fails because the stream expired, send the answer as a normal message with the plan completion.

### 5.5 Restart

On startup, conversations in the store are not resumed eagerly. On the next message, call `session/load`, or ask the user to `/new` if loading fails.

## 6. Teams limits the library hides

| Limit | Handling |
|---|---|
| Stream: 1 update/s, 10 min, one per conversation | Throttle and coalesce; rollover (§5.4). |
| Cards render only after the stream closes | Close the stream before every card (§5.3). |
| 100 KB per message | Trim step descriptions; split the answer into extra messages if needed. |
| Plan: first update within 5 min, one per user message, no read API | Start the plan immediately; keep plan state in memory; step versions only go up. |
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
| M0 | Spike that answers open questions 1 and 2 (§10) in Playground and Teams: (a) plan steps update while a stream is open; (b) a card can be sent mid-plan; (c) a stream closed without plan completion, then a later stream carrying the completion, renders cleanly. Record findings, with screenshots, in `docs/spike-m0.md`. If (a) or (c) fails, choose a fallback there before M1. |
| M1 | `/new` + prompt → streamed answer (no plan). |
| M2 | Tool calls as plan steps with icons; thinking step; ❌ on failure. |
| M3 | Approval cards; Stop → cancel. |
| M4 | Restart with `session/load`; stream rollover; size trimming. |
| M5 | README for both packages; library published as an npm package (private or public, to be decided). |

## 10. Open questions

1. Can plan updates and the content stream run at the same time for one user message? Docs imply yes. **Untested; M0 answers it.** Fallback if not: steps go into the stream as informative updates and the plan is skipped.
2. Does a stream closed without plan completion, followed by a later stream carrying the completion, render cleanly? **Untested; M0 answers it.** Fallback if not: complete the plan on a plain final message instead of a stream.
3. ~~Should `/new` accept only paths under an allowed root?~~ **Decided: yes** (`allowedRoots`, §5.1, §7).
4. ~~Library name and npm scope.~~ **Decided: `acp-teams-adapter`, unscoped.**
