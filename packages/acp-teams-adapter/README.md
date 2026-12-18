# acp-teams-adapter

Minimal, host-agnostic bridge from Teams 1:1 chat messages to an ACP agent
(`copilot --acp`) over stdio. Not published; consume it locally.

## Behavior

- Only allowlisted AAD user ids in **personal** (1:1) scope are handled; anything
  else returns `false` from `handle()` so the host's other handlers run.
- `/new [dir]` starts a session per conversation. The directory is realpath-resolved
  (symlinks cannot escape) and must be inside the canonical allowed roots; bare
  `/new` works only with exactly one root. Other `/commands` pass through.
- Later messages are follow-ups in the same session; `/new` replaces it.
- Agent text streams through `reply.stream.emit`. Permission requests are rejected
  unless `allowPermissions` is true (then `allow_once`). No client capabilities offered.
- Tool progress (M2, only when the host supplies `reply.plan`): agent text and tool runs
  render as ordered segments — text stream, completed tool-run plan, text stream, … Only one
  of stream/plan is open at a time. Steps are `<icon> <title>` (≤80 chars), keyed by ACP
  `toolCallId`, versions increase on every update; `pending/in_progress/completed` map to
  `proposed/active/completed`, `failed` becomes completed with a ❌ prefix. Icons: read 📄,
  edit ✏️, delete 🗑️, move ↪️, search 🔍, execute ▶️, think 💭, fetch 🌐, switch_mode 🔀,
  other/unknown 🔧 (override via `config.icons`). Tool arguments, raw output, content and
  thought chunks are never rendered. Without `reply.plan`, behavior is the M1 text-only stream.
- Manual approval and Stop (M3, opt-in via `ACP_MANUAL_APPROVAL=1` / `config.manualApproval`): see
  below. Without the opt-in, or without the host hooks, behavior is unchanged.
- Restart resume and long replies (M4): see below. Hosts that inject no store keep the earlier
  behavior (no session survives a restart).
- Out of scope: concurrent mode, cancellation diagnostics/recovery.

## Consumer interface

```ts
import { AcpChat, acpConfigFromEnv, type ChatReply } from "acp-teams-adapter";

const config = acpConfigFromEnv(); // undefined unless ACP_ALLOWED_AAD_IDS and ACP_ALLOWED_ROOTS are set
const chat = config && new AcpChat(config);

// in the bot's message handler; the host maps its own types to these:
const handled = await chat?.handle(
  { text, conversationId, userId: aadObjectId, personal: isPersonal },
  { send: (t) => ctx.send(t), stream: { emit, update, close } } satisfies ChatReply,
);
if (!handled) { /* existing handlers */ }
// on shutdown: chat?.closeAll();
```

### Wiring tool progress (host side, M2)

Add an optional `plan` to the `ChatReply` you already build. The Teams SDK calls stay in
the host; `ctx.plan()` must be created once per user message (`@microsoft/teams.apps` >= 2.2,
preview API). Map it like the M0 spike's scenario d:

```ts
const plan = ctx.plan();
const reply = {
  send: (t) => ctx.send(t),
  stream: { emit: (t) => ctx.stream.emit(new MessageActivityInput(t).withTextFormat("extendedmarkdown")),
            update: (t) => ctx.stream.update(t), close: () => ctx.stream.close() },
  plan: {
    start: (steps) => plan.start(steps),          // ToolStep = { id, version, title, status } matches the SDK Step
    update: (steps) => plan.update(steps),
    complete: (summary) => ctx.send(plan.completion().withText(summary).withTextFormat("extendedmarkdown")),
    error: () => plan.error(),
  },
} satisfies ChatReply;
```

`stream.close()` must resolve only after the stream is finalized; the adapter awaits it
before starting a plan and awaits `complete` before the next text. Whether Teams allows
several plans per prompt is unverified (spec §10.5); if a second `start` is rejected the
turn ends with a session error. Omit `plan` to keep text-only behavior.

### Wiring manual approval and Stop (host side, M3)

Enable with `ACP_MANUAL_APPROVAL=1` (or `manualApproval: true`). It overrides
`ACP_ALLOW_PERMISSIONS`: nothing is ever auto-approved. Only the one-time `allow_once` and
`reject_once` options the agent offers can be answered; "always" options are never selected.
If the opt-in is on but the reply has no `approval` hook, requests are rejected. Add two optional
hooks to the `ChatReply` you build per message (Teams SDK calls stay in the host):

```ts
const reply = { /* send, stream, plan as before */
  approval: {
    // card = { actionId, title, kind?, command?, paths[], choices: ("allow"|"reject")[] }
    request: (card) => ctx.send(approvalCard(card)),      // a rejection rejects the request
    settle: (actionId, text) => updateCard(actionId, text), // optional: "Allowed once.", "Expired.", …
  },
  stop: {
    offer: (actionId) => ctx.send(stopCard(actionId)),     // called once, before any stream/plan opens
    settle: (actionId, text) => updateCard(actionId, text), // optional: "Finished." / "Stopped."
  },
} satisfies ChatReply;
```

Cards are Adaptive Cards whose buttons use `Action.Submit` with `data: { acpAction: actionId,
choice }` where `choice` is `"allow"`/`"reject"` (approval) or `"stop"` (Stop). Show `command` and
`paths` in full. The adapter closes any open text stream before `approval.request`; the host's
`stream` must start a fresh stream on the next `emit` after `close`. In the card-action handler:

```ts
app.on("card.action", async (ctx) => {
  const data = ctx.activity.value?.action?.data ?? {};
  const result = chat.handleAction({
    actionId: data.acpAction, choice: data.choice,
    conversationId: ctx.activity.conversation.id,
    userId: ctx.activity.from.aadObjectId,
    personal: ctx.activity.conversation.conversationType === "personal",
  });
  // result = { ok, message }; show `message`. Every refusal is the same generic text.
});
```

`actionId`s are random, single-conversation and tied to the user, active turn and permission request.
Forged, replayed, wrong-user/conversation or stale (turn finished) ids return `ok: false` and change
nothing. Pending approvals are rejected after `approvalTimeoutMs` (default 5 min), or when the card
cannot be sent; they are cancelled on Stop and settled when the turn ends or the session closes or
dies. Stop (button or `/stop` text) sends ACP `session/cancel` for the active turn only, answers
pending requests as cancelled, and ends the turn with "⏹ Stopped.". In plan mode the waiting
step shows "🔐 Waiting for approval: …" and the plan stays open. Prompt text, tool arguments and
outputs are never logged; only the title, kind, command and paths are shown on the card.

### Session persistence and resume (M4, optional)

Inject a store: `new AcpChat(config, undefined, { store: new JsonFileSessionStore(".data/sessions.json") })`.
`SessionStore` is `{ get(conversationId), set(entry) }` (sync or async), so hosts can use their own storage.
Entries are metadata only: `conversationId`, lower-cased `userId`, ACP `sessionId`, `cwd`, `updatedAt`.
Prompts, replies, tool payloads, approvals and agent error text are never stored or shown. The JSON
file store writes atomically with mode 0600, treats corrupt files as empty and rejects malformed entries.

- `/new` saves the entry. If saving fails the session still works and the reply says it will not survive a restart.
- After a restart nothing resumes eagerly. The next prompt in a conversation with no live session loads
  the stored one, only if the stored user and conversation equal the authenticated ones and the stored
  `cwd` still resolves (realpath) inside the allowed roots. The agent must advertise
  `agentCapabilities.loadSession`; otherwise, or if `session/load` fails, the prompt is **not** sent and the
  user is told to send `/new`. The adapter never silently starts a replacement session.
- History replayed by `session/load` is dropped, never sent to Teams.
- Errors shown to users are fixed generic texts.

### Long replies (M4)

Agent text is emitted in order and exactly (never trimmed or altered). The text stream is closed and
a new one opened before it reaches `streamRolloverMs` (default 540,000, i.e. 9 minutes; the clock is
checked as chunks arrive) or `maxStreamBytes` of UTF-8 (default 20,000, clamped to >= 1,024), splitting
only at code point boundaries. A rollover is just `stream.close()` followed by `stream.emit()`, so it
keeps one open surface and composes with plans, approval cards and Stop. The host's `stream` must open a
fresh stream on the next `emit` after `close` (as for M3).

### Verify with the real CLI and Teams (not covered by unit tests)

- Real `copilot --acp` advertises `loadSession`, resumes with the same `cwd`, and does not replay into the reply.
- Teams actually closes streams at ~10 minutes, and the default byte limit has headroom under the real
  message/stream text limit (lower `maxStreamBytes` if not). Rollover mid-turn renders cleanly, including
  around plans, approval cards and Stop, and after a bot restart.

Env: `ACP_ALLOWED_AAD_IDS`, `ACP_ALLOWED_ROOTS` (comma/semicolon lists),
`ACP_COMMAND` (default `copilot --acp`), `ACP_ALLOW_PERMISSIONS=once` (opt-in), `ACP_MANUAL_APPROVAL=1` (opt-in).
Teams/bot SDK wiring belongs in the host, not here.

## Build and test

```sh
cd packages/acp-teams-adapter
npm install        # uses the repo's approved Microsoft npm mirror (.npmrc)
npm run typecheck
npm test           # focused unit tests with a fake ACP agent
npm run test:consumer  # build, npm pack, install tarball in a temp project, run it
```

## Consume locally from another repo (e.g. the real bot)

```sh
cd <path-to>/acp-teams-bot-adapter/packages/acp-teams-adapter
npm install && npm pack          # builds via prepack; writes acp-teams-adapter-0.1.0.tgz
cd <bot-repo>
npm install <path-to>/acp-teams-bot-adapter/packages/acp-teams-adapter/acp-teams-adapter-0.1.0.tgz
```

Requires Node >= 22.12; ESM only. Repack and reinstall after changes.
