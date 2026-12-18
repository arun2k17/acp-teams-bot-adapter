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
- Out of scope: approval cards, concurrent mode, cancellation, reload.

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

Env: `ACP_ALLOWED_AAD_IDS`, `ACP_ALLOWED_ROOTS` (comma/semicolon lists),
`ACP_COMMAND` (default `copilot --acp`), `ACP_ALLOW_PERMISSIONS=once` (opt-in).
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
