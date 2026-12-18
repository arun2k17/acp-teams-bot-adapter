# M0: Teams plans + streaming

Throwaway timer-driven bot, not the adapter or reference bot. No ACP, agent process,
file access, or real approvals. Findings and owner-only Teams setup are in
[docs/spike-m0.md](../../docs/spike-m0.md).

Requires Node **22.12+** (the installed Teams SDK 2.2.1 minimum), npm, and two terminals:

```sh
cd spikes/m0
npm ci
cp .env.example .env
npm run build
npm start
```

In the other terminal, from `spikes/m0`:

```sh
npm run playground
```

Open <http://127.0.0.1:56150>, use **Personal Chat**, and send one command at a time:

| Command | Simulated sequence | Approximate duration |
| --- | --- | --- |
| `a` | Start plan; stream text; update steps twice while stream stays open; complete on that stream. | 6 s |
| `b` | Start plan + text; close stream without completion; send card; wait 4 s; update same plan; new stream + completion. | 12 s |
| `c` | Start plan + text; close without completion; wait/update same plan; later stream carries completion. | 10 s |
| `d` | Finalize text; complete a 2-step plan; finalize more text; complete a 3-step plan; finalize the answer. Never overlap text and a plan. | 14 s |

Other text prints help. A second command in a running conversation is refused.
The console prints JSON events, actual sent activities, elapsed times, stream IDs,
and the original prompt ID. Each changed step increments its version. The same
`ctx.stream` object is reused after closing; SDK 2.2.1 opens a fresh stream cycle.
Scenario `d` restarts the same original-prompt plan binding for each tool run,
with distinct tool-step IDs, and sends each completion as a plain message before
the next stream. It intentionally tests multiple plans for one prompt; a/b/c
retain the earlier concurrency experiments and are not the default strategy.

Playground 0.2.30 rejects `extendedmarkdown`, so **Playground mode explicitly uses
`markdown`**; Teams mode uses `extendedmarkdown`. Playground accepts the plan
entities but does not show the plan steps. Successful HTTP responses are not
proof of Teams plan rendering. Failures are reported, not silently replaced by
one of the spec fallbacks.

```sh
npm test
npm run build
# With the two servers running, and Google Chrome installed:
npm run verify:playground
```

The last command uses an isolated headless Chrome profile, exercises the actual
Playground UI, asserts connector ordering, and refreshes the eight screenshots and
projected activity transcript in `docs/assets/m0/`. It does **not** validate the
Teams plan UI. Scenario `d` checks every actual connector activity for strict
text/plan alternation, not just final message counts. CI runs only the build and
six focused ordering/error tests.

**Do not tunnel Playground mode or port 56150.** It deliberately disables inbound
authentication, has no credentials, and accepts only loopback connections. Teams
mode requires bot credentials plus `OWNER_AAD_ID`, validates inbound service tokens,
and rejects messages not from that owner. The bot HTTP listener also rejects
non-loopback connections; the owner's Dev Tunnel must forward locally. Stop both
processes with Ctrl-C after testing; do not commit `.env` or paste secrets in logs.
