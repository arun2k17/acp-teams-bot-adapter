import { setTimeout as sleep } from 'node:timers/promises';
import { MessageActivityInput, type Step } from '@microsoft/teams.api';
import type { IStreamer, Plan } from '@microsoft/teams.apps';
import { AdaptiveCard, TextBlock } from '@microsoft/teams.cards';

export type Scenario = 'a' | 'b' | 'c' | 'd';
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

  if (scenario === 'd') {
    const textBurst = async (label: string, text: string) => {
      emit(`**Scenario D / ${label}**\n\n${text} `);
      await pause(1200);
      emit('This text segment finishes before the next segment begins. ');
      await pause(1200);
      await close();
      trace('stream.segment.closed', { label });
    };
    const toolRun = async (run: number, titles: string[]) => {
      const steps: Step[] = titles.map((title, index) => ({
        id: `run-${run}-tool-${index + 1}`,
        version: 1,
        title: `D${run}: ${title}`,
        status: index === 0 ? 'active' : 'proposed',
      }));
      await plan.start(steps);
      trace('plan.segment.started', { run, streamClosed: stream.closed });
      for (let index = 0; index < steps.length; index++) {
        await pause(1200);
        steps[index] = { ...steps[index], version: steps[index].version + 1, status: 'completed' };
        const changes = [steps[index]];
        if (index + 1 < steps.length) {
          steps[index + 1] = { ...steps[index + 1], version: steps[index + 1].version + 1, status: 'active' };
          changes.push(steps[index + 1]);
        }
        await plan.update(changes);
        trace('plan.segment.updated', { run, streamClosed: stream.closed });
      }
      await io.send(plan.completion()
        .withText(`D: tool run ${run} completed`)
        .withTextFormat(io.textFormat ?? 'extendedmarkdown'));
      trace('plan.segment.completed', { run, streamClosed: stream.closed });
    };

    await textBurst('first stream', 'I will inspect the simulated project.');
    await toolRun(1, ['Read project files', 'Search for the implementation']);
    await textBurst('second stream', 'The simulated inspection suggests a small change.');
    await toolRun(2, ['Edit the implementation', 'Run focused tests', 'Review the result']);
    await textBurst('final answer', 'The simulated change is ready; both tool runs are complete.');
    trace('scenario.finished', { streamClosed: stream.closed });
    return;
  }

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
