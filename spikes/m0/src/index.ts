import { App, ExpressAdapter } from '@microsoft/teams.apps';
import { runScenario } from './scenarios.js';

const mode = process.env.M0_MODE;
if (mode !== 'playground' && mode !== 'teams') {
  throw new Error('Set M0_MODE=playground or M0_MODE=teams (see .env.example).');
}
if (mode === 'teams') {
  for (const name of ['CLIENT_ID', 'CLIENT_SECRET', 'TENANT_ID', 'OWNER_AAD_ID']) {
    if (!process.env[name]) throw new Error(`Real Teams mode requires ${name}.`);
  }
} else if (process.env.CLIENT_ID || process.env.CLIENT_SECRET || process.env.TENANT_ID) {
  throw new Error('Playground mode must not use real bot credentials.');
}

const adapter = new ExpressAdapter();
// Even credential-free Playground traffic must originate on this machine.
adapter.use((req, res, next) => {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
    res.status(403).send('M0 accepts only local connections.');
    return;
  }
  next();
});
adapter.get('/health', (_req, res) => res.send({ status: 'ok', mode }));

const app = new App({
  httpServerAdapter: adapter,
  dangerouslyAllowUnauthenticatedRequests: mode === 'playground',
});
const running = new Set<string>();

app.on('message', async (ctx) => {
  if (mode === 'teams' && ctx.activity.from.aadObjectId !== process.env.OWNER_AAD_ID) {
    await ctx.send('This throwaway M0 bot is restricted to its owner.');
    return;
  }
  const command = ctx.activity.text?.trim().toLowerCase();
  if (command !== 'a' && command !== 'b' && command !== 'c' && command !== 'd') {
    await ctx.send('M0 commands: a = plan updates during a stream; b = close stream, card, continue plan; c = close stream, later stream completes the same plan; d = alternate text, completed tool plan, text, completed tool plan, final answer (never overlap). All tool activity is simulated.');
    return;
  }
  const conversation = ctx.activity.conversation.id;
  if (running.has(conversation)) {
    await ctx.send('A scenario is running. Wait for it to finish before sending another command.');
    return;
  }
  running.add(conversation);
  const started = Date.now();
  const trace = (event: string, detail?: Record<string, unknown>) => {
    console.log(JSON.stringify({ scenario: command, promptId: ctx.activity.id, elapsedMs: Date.now() - started, event, ...detail }));
  };
  const plan = ctx.plan();
  ctx.stream.events.on('chunk', (activity) => trace('stream.chunk.sent', { activity }));
  ctx.stream.events.on('close', (activity) => trace('stream.final.sent', { activity }));
  plan.events.on('sent', (activity) => trace('plan.activity.sent', { activity }));
  try {
    await runScenario(command, {
      plan, stream: ctx.stream, send: (message) => ctx.send(message), trace,
      // Playground 0.2.30 rejects extendedmarkdown before it reaches its renderer.
      textFormat: mode === 'playground' ? 'markdown' : 'extendedmarkdown',
    });
  } catch (error) {
    console.error('M0 scenario failed; this is not a successful rendering result.', error);
    trace('scenario.failed', { error: String(error) });
    try { await ctx.stream.close(); } catch (cleanupError) { console.error('M0 stream cleanup failed', cleanupError); }
    try { await plan.error(); } catch (cleanupError) { console.error('M0 plan error notification failed', cleanupError); }
    await ctx.send(`M0 scenario ${command} failed: ${String(error)}. See the bot console; no fallback was silently substituted.`);
  } finally {
    running.delete(conversation);
  }
});

app.event('error', (event) => console.error('M0 SDK error', event));
await app.start(Number(process.env.PORT ?? 3978));
