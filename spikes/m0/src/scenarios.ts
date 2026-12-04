import { setTimeout as sleep } from 'node:timers/promises';
import { MessageActivityInput, type Step } from '@microsoft/teams.api';
import type { IStreamer, Plan } from '@microsoft/teams.apps';
import { AdaptiveCard, TextBlock } from '@microsoft/teams.cards';

export type Scenario = 'a' | 'b' | 'c';
export type SpikeIO = {
  plan: Pick<Plan, 'start' | 'update' | 'completion'>;
  stream: Pick<IStreamer, 'emit' | 'close' | 'closed'>;
  send: (message: MessageActivityInput) => Promise<unknown>;
  trace: (event: string, detail?: Record<string, unknown>) => void;
  textFormat?: 'markdown' | 'extendedmarkdown';
};

export async function runScenario(
  scenario: Scenario,
  io: SpikeIO,
  pause: (ms: number) => Promise<unknown> = sleep,
): Promise<void> {
  const { plan, stream, trace } = io;
  const step = (version: number, title: string, status: Step['status']): Step => ({
    id: 'simulated-tool', version, title, status,
  });
  const emit = (text: string) => {
    stream.emit(new MessageActivityInput(text).withTextFormat(io.textFormat ?? 'extendedmarkdown'));
    trace('text.emitted', { text });
  };
  const update = async (version: number, title: string, status: Step['status']) => {
    await plan.update([step(version, title, status)]);
    trace('plan.updated', { version, title, status, streamClosed: stream.closed });
  };
  const close = async () => {
    await stream.close();
    if (!stream.closed) throw new Error('SDK close() returned without finalizing the stream; inspect connector errors.');
  };

  await plan.start([step(1, `${scenario.toUpperCase()}: simulated tool started`, 'active')]);
  trace('plan.started');
  emit(`**Scenario ${scenario.toUpperCase()} / first stream**\n\nFirst text chunk. `);
  await pause(1800);

  if (scenario === 'a') {
    await update(2, 'A: updated while the content stream is open', 'active');
    emit('Text after the first live plan update. ');
    await pause(1800);
    await update(3, 'A: second update with stream still open', 'active');
    emit('Text after the second live plan update. ');
    await pause(1800);
  } else {
    await close();
    trace('stream.first.closed.without-completion');
    await pause(1800);
    await update(2, `${scenario.toUpperCase()}: plan still active between streams`, 'active');

    if (scenario === 'b') {
      await io.send(new MessageActivityInput().addCard('adaptive', new AdaptiveCard(
        new TextBlock('B: mid-plan Adaptive Card').withWeight('Bolder'),
        new TextBlock('The first stream is closed. No plan completion has been sent. Continuation is automatic after 4 seconds; no approval or external action is performed.').withWrap(true),
      )));
      trace('card.sent', { streamClosed: stream.closed });
      await pause(4000);
      await update(3, 'B: continuing the same plan after the card', 'active');
    } else {
      await pause(1800);
    }

    emit(`**Scenario ${scenario.toUpperCase()} / second stream**\n\nResumed text on the original plan. `);
    await pause(1800);
    emit('The final activity carries plan.completion(). ');
    await pause(1800);
  }

  await update(scenario === 'c' ? 3 : 4, `${scenario.toUpperCase()}: simulated tool completed`, 'completed');
  stream.emit(plan.completion().withTextFormat(io.textFormat ?? 'extendedmarkdown'));
  trace('plan.completion.emitted');
  await close();
  trace('scenario.finished', { streamClosed: stream.closed });
}
