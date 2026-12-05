# M0 findings: plans, streams, and a mid-plan card

**Playground only, unverified in Teams. M0 is not complete against its full
Playground-and-Teams acceptance criterion.** The throwaway bot and local evidence
are ready; real Teams requires the owner's bot registration, app sideload, and
Dev Tunnel. No Azure resources or app registrations were created.

## Environment and method

Initial a/b/c run on 2026-12-03; refreshed a/b/c and added d on 2026-12-04
(America/Los_Angeles; the refreshed evidence timestamps are UTC on Dec 5),
macOS, Node 24.22.1, TypeScript, Teams SDK `@microsoft/teams.apps`, `teams.api`,
and `teams.cards` **2.2.1**, Microsoft 365 Agents Playground **0.2.30**, personal
chat. The SDK requires Node **22.12+**, despite the v0 spec's older Node 20 baseline.
All agent activity is simulated with timers in [`spikes/m0`](../spikes/m0/README.md).

The initial `extendedmarkdown` run received HTTP 400 on content chunks: this
Playground version only accepts `markdown`, `plain`, or `xml` in its connector
validation. Playground mode now explicitly uses `markdown`; real Teams mode
retains `extendedmarkdown`. This is a local-test compatibility change, not a
successful test of extended Markdown rendering.

The SDK DevTools package available in this environment (`@microsoft/teams.dev`
2.0.12) has an exact 2.0.12 peer dependency on `teams.apps`, so it was not forced
onto the 2.2.1 bot. The standalone Playground was used instead. The Playwright MCP
Chrome extension was unavailable; screenshots came from isolated headless Chrome
via `playwright-core`, driving the actual Playground UI, not a fabricated page.

The [projected connector transcript](assets/m0/playground-evidence.json) preserves
the actual request metadata and response status for each scenario. The capture
script asserts monotonically increasing step versions, shared original
`replyToId`, separate stream IDs after reopening, and card ordering. For a/b/c
it checks one plan start and one completion on the last stream final. For d it
checks two starts and two plain-message completions, three finalized streams,
five distinct tool-step IDs, and no plan/stream overlap at any point in the
connector transcript. Those are **transport observations**, not proof of Teams
service lifecycle or plan UX support.

## Results

| Scenario | Observed in Playground | Conclusion and fallback |
| --- | --- | --- |
| **a: plan changes during content stream** | Content stream began at +1 ms; plan versions 2 and 3 were accepted (HTTP 202) at +1804/+3608 ms while subsequent text updated the same bubble. Final stream message with `planInfo: complete` was accepted at +5516 ms. No plan steps or progress anchor were displayed. | Concurrent requests and streamed content work in this mock connector; **visible concurrent plan updates remain inconclusive**. **Playground only, unverified in Teams.** Concurrent mode is opt-in; use segmented rendering by default. If plan rendering itself fails, use §10.1's text-only step-progress fallback. |
| **b: card between streams, same plan** | First stream finalized without completion at +1806 ms. An Adaptive Card appeared at +3612 ms (HTTP 201). The same plan's next version was accepted at +7617 ms, then a different stream ID carried more text and the only completion at +11326 ms. The final chat showed first text, card, second text in order. | Card visibility, bubble ordering, and continued plan requests passed locally. The card auto-continues; it is not an approval/card-action test. Plan survival is not visually provable here. **Playground only, unverified in Teams.** There is no separate §10 fallback for b; retain the §5.3 close-before-card ordering and gate approval UX on Teams verification. |
| **c: close without completion, later stream completes** | First final at +1805 ms contained no `planInfo`. A later stream began at +5409 ms with a new stream ID and sequence 1. Its final at +9116 ms carried `planInfo: complete`, with the original prompt binding preserved and no final `streamSequence`. Two complete bubbles remained, without duplicated text or a visible unfinished text stream. | Clean text bubble rollover passed locally; **plan completion rendering remains inconclusive** because no plan UI exists here. **Playground only, unverified in Teams.** §10.2 fallback: complete on a plain final message, not the reopened stream. Segmented per-run plans already complete on plain messages before more text. |
| **d: alternating text and completed tool-run plans** | First text finalized at +2403 ms, then a 2-step plan started at +2406 ms and completed on a plain message at +4817 ms (HTTP 201). Second text finalized at +7223 ms; a 3-step plan started at +7227 ms and completed at +10839 ms (HTTP 201). Final answer stream closed at +13243 ms. Every start/update/completion was outside an open text stream, all activities kept the original prompt ID, and the three streams had distinct IDs. Five bot bubbles appeared in order: text, run-1 completion, text, run-2 completion, answer. | Alternating transport and visible message order passed locally. The same prompt binding accepted two start/complete cycles; this mock does not establish that Teams permits them. No collapsed **Completed steps** blocks were rendered, only summary bubbles. **Playground only, unverified in Teams.** §10.5 fallback if multiple plans are rejected: one whole-turn plan, retained between text segments, never updated while a stream is open, completed on the last message. |

Playground rendered plan typing activities as ordinary typing signals, not plan
steps. None of a/b/c/d establishes that Teams supports the plan lifecycle; HTTP
202 from a mock service must not be interpreted as that guarantee. **Do not mark
§10 questions 1, 2, or 5 resolved solely from this spike.** The owner-selected
default is segmented rendering: text/thought burst, completed tool-run plan,
repeat. Concurrent rendering is an optional mode only after real Teams evidence
shows a coherent UX; scenario a passing is not a prerequisite for segmented
rendering. Scenario d tests the default; a/b/c remain diagnostic experiments.
The plain-final-message fallback matters for concurrent rendering or the
single-plan fallback if c fails. If plans themselves fail, use text-only progress.
No fallback is silently substituted by the spike.

## Owner questions for segmented rendering

Run **d** in the owner's Teams 1:1 bot chat and record these separately from
transport success:

1. Can the **same user prompt** have several plans in a row after the previous
   plan completes, or does the second start return `PlanConflict`/replace the
   earlier plan? Both cycles intentionally use `ctx.plan()`'s original prompt
   binding; the second run is not bound to a synthetic/new user message.
2. Does each tool run remain as its **own collapsed "Completed steps" block**,
   positioned after the preceding text and before the following text? Expand
   both blocks and confirm the first contains two steps and the second three,
   with no lost/replaced block, reordered completion, or dangling spinner.
3. How noisy are three text bursts plus two tool-run completions? Does Teams
   show extra summary bubbles alongside completed-step blocks? Capture the whole
   transcript and judge whether the configurable text-burst defaults need tuning.
   The Playground run shows five bot bubbles but cannot answer Teams block noise.

If multiple plans are not permitted, select the single-plan fallback in §5.2:
keep one plan for the whole turn, leave it open between text segments, buffer
plan changes while a text stream is open, flush them only after the stream
finalizes, and complete that plan on the last message. Do not retry a rejected
second start without recording the failure. If even one prompt-bound plan fails,
fall back to text-only progress. **Playground only, unverified in Teams.**

## Screenshots

These are real Playground captures. The missing plan UI is itself a limitation
of the result, not a successful visual plan test.

### a: content still open after a live plan update

![Scenario a while open](assets/m0/a-mid.png)

[Final bubble](assets/m0/a-final.png).

### b: card visible between the two streams

![Scenario b mid-plan card](assets/m0/b-mid.png)

[Final first text / card / second text ordering](assets/m0/b-final.png).

### c: first stream closed, before the second stream

![Scenario c between streams](assets/m0/c-mid.png)

[Final two clean bubbles](assets/m0/c-final.png).

### d: second tool-run plan after finalized intermediate text

![Scenario d at the second plan start](assets/m0/d-mid.png)

[Final alternating transcript: three text bubbles and two completion summaries](assets/m0/d-final.png).
The absent collapsed plan blocks must be checked in real Teams.

## Reproduce the local run

Follow the [spike README](../spikes/m0/README.md). With both local processes running,
`npm run verify:playground` from `spikes/m0` refreshes these screenshots and the
transcript. It requires an installed Google Chrome and validates **Playground
only, unverified in Teams**. Unit tests cover a/b/c/d ordering, strict plan/stream
mutual exclusion across asynchronous segment finalization, rejected plan calls,
and the SDK returning from `close()` without finalizing; the latter is an error,
not success. The initial rejected-format run exposed this SDK behavior.

## Owner setup required for real Teams

**Owner action requested:** please provision or supply an approved test bot, the
owner's Entra object ID, a personal-scope Teams app, and a local Dev Tunnel, then
run a/b/c/d below. Keep all credentials in your local `.env`, never the PR or chat.
This worker has not created any registration, Azure resource, or public tunnel.

1. Use a tenant where you can register a test bot and upload custom Teams apps.
   If custom app upload is disabled, have your Teams admin enable it for your
   test account before continuing. Use an existing approved bot if available.
2. If a new registration is needed, **you** create a single-tenant app in Microsoft
   Entra ID -> App registrations -> New registration. Record the Application
   (client) ID and Directory (tenant) ID. Under Certificates & secrets, create a
   short-lived client secret and copy its **value**, not its secret ID. Under
   Entra ID -> Users -> your account, copy your **Object ID** as `OWNER_AAD_ID`.
3. **You** create an Azure Bot resource using that existing Microsoft App ID,
   single-tenant identity, and tenant ID. In the bot's Channels page, add/enable
   **Microsoft Teams**. Do not select managed identity for this sample; it uses
   the client secret. Resource creation, subscription selection, and tenant
   consent remain owner/admin decisions.
4. Stop the Playground and bot processes. In `spikes/m0/.env`, replace the local
   example with the following; do not leave the mode as `playground`:

   ```dotenv
   M0_MODE=teams
   PORT=3978
   CLIENT_ID=<application-client-id>
   CLIENT_SECRET=<client-secret-value>
   TENANT_ID=<directory-tenant-id>
   OWNER_AAD_ID=<your-user-object-id>
   ```

   Run `npm ci && npm run build && npm start` from `spikes/m0` and confirm
   `curl --fail http://127.0.0.1:3978/health` reports `"mode":"teams"`.
   The bot must not log the Playground unauthenticated-requests warning. Do not
   set `DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS`; Teams mode explicitly disables
   it. Keep the bot on your own machine and never tunnel port 56150.
5. Install the [Dev Tunnel CLI](https://learn.microsoft.com/azure/developer/dev-tunnels/get-started),
   then **you** run the following in a separate terminal (pick another tunnel name
   if `m0-plans` already exists):

   ```sh
   devtunnel user login
   devtunnel create m0-plans --allow-anonymous
   devtunnel port create m0-plans -p 3978 --protocol http
   devtunnel host m0-plans
   ```

   Anonymous **tunnel** access lets the Bot Framework reach the endpoint; the bot
   itself still validates service tokens and enforces `OWNER_AAD_ID`. The tunnel
   forwards to the loopback bot listener. Copy the HTTPS **3978 forwarding URL**
   printed by `host`, not its inspection URL. Set the Azure Bot's Configuration
   -> Messaging endpoint to `https://<forwarding-host>/api/messages`, then Save.
6. Open [Developer Portal for Teams](https://dev.teams.microsoft.com/), Apps ->
   New app, give it a test-only name, and fill its required Basic information
   (developer name, website, privacy, terms URLs) with your approved test values.
   Under Configure -> App features -> Bot, choose **Enter a bot ID**, paste the
   same `CLIENT_ID`, enable **Personal** scope only, and Save. Supply the required
   app icons in Branding, then Publish -> App package -> Download app package.
   In Teams, Apps -> Manage your apps -> Upload an app -> Upload a custom app,
   select that ZIP, then Add to your personal chat. Portal labels can vary by
   tenant; do not publish to the organization catalog. This packaging creates
   no bot identity on behalf of this spike.
7. In that bot's 1:1 chat, send `d` to evaluate the default segmented strategy,
   then run `a`, `b`, and `c` individually to evaluate the optional concurrency
   and whole-turn-plan paths. Wait for each scenario to finish. Also
   send `help` first to confirm delivery. If you see 401/403 or no messages, check
   the saved messaging endpoint, Teams channel, app/bot/client IDs, single-tenant
   settings, secret value/expiry, tunnel process, and owner Object ID. A
   `PlanConflict` or platform feature/permission error is evidence to record,
   not a reason to disable auth or forge successful results.
8. Record Teams web/desktop version, tenant/test account, date, exact visible
   behavior and service errors, and screenshots: **a** must show changing plan
   steps while text is actively streaming; **b** must show the card after the
   first stream closes, then the same plan continuing; **c** must leave two clean
   bubbles and one completed original plan, with no dangling spinner or duplicate
   answer. For **d**, answer all three segmented-rendering questions above and
   confirm two independent completed blocks in the correct transcript positions.
   Confirm the console's original `promptId` is unchanged and each reopened
   stream has a new ID. Update this document with the result and retain/select
   the applicable fallbacks before enabling the preferred path.
9. Stop the bot and tunnel after the test. Delete test-only Azure resources and
   revoke the short-lived secret when no longer needed, according to your
   tenant's policy. Do not commit credentials or screenshots containing secrets.

Until step 8 is performed, **all findings remain Playground only, unverified in
Teams**, and the real Teams portion of M0 is blocked on the owner.
