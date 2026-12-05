import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageActivityInput, getPlanInfo, type Step } from '@microsoft/teams.api';
import { runScenario, type Scenario, type SpikeIO } from './scenarios.js';

for (const scenario of ['a', 'b', 'c'] satisfies Scenario[]) {
  test(`${scenario}: keeps the plan alive until the last stream and preserves ordering`, async () => {
    const calls: string[] = [];
    const versions: number[] = [];
    const streams: MessageActivityInput[][] = [];
    let closed = true;
    const update = (steps: readonly Step[]) => {
      assert.equal(steps[0].id, 'simulated-tool');
      versions.push(steps[0].version);
    };
    const io: SpikeIO = {
      plan: {
        async start(steps) { update(steps); calls.push('start'); },
        async update(steps) {
          update(steps);
          calls.push(`update:${steps[0].version}:${closed ? 'closed' : 'open'}`);
        },
        completion() {
          calls.push('completion');
          return new MessageActivityInput('', { replyToId: 'original-prompt', entities: [{ type: 'planInfo', planType: 'complete' }] });
        },
      },
      stream: {
        get closed() { return closed; },
        emit(activity) {
          if (typeof activity === 'string' || activity.type !== 'message') throw new Error('Expected content message');
          if (closed) { streams.push([]); closed = false; }
          streams.at(-1)!.push(MessageActivityInput.from(activity));
          calls.push('emit');
        },
        close() { closed = true; calls.push('close'); return undefined; },
      },
      async send(message) {
        assert.ok(closed, 'the content stream must close before a card');
        assert.equal(message.attachments?.[0].contentType, 'application/vnd.microsoft.card.adaptive');
        assert.equal(calls.includes('completion'), false);
        calls.push('card');
      },
      trace() {},
    };
    await runScenario(scenario, io, async () => {});
    assert.deepEqual(versions, scenario === 'c' ? [1, 2, 3] : [1, 2, 3, 4]);
    assert.equal(streams.length, scenario === 'a' ? 1 : 2);
    assert.deepEqual(calls.slice(-3), ['completion', 'emit', 'close']);
    const finals = streams.flat().filter((message) => getPlanInfo(message));
    assert.equal(finals.length, 1);
    assert.equal(finals[0].replyToId, 'original-prompt');
    assert.equal(getPlanInfo(finals[0])?.planType, 'complete');
    assert.equal(finals[0].textFormat, 'extendedmarkdown');
    assert.equal(getPlanInfo(streams[0].at(-1)!) !== undefined, scenario === 'a');
    if (scenario === 'a') {
      assert.ok(calls.includes('update:2:open'));
      assert.ok(calls.includes('update:3:open'));
    } else {
      assert.ok(calls.includes('update:2:closed'));
      if (scenario === 'b') {
        assert.ok(calls.indexOf('close') < calls.indexOf('card'));
        assert.ok(calls.indexOf('card') < calls.indexOf('update:3:closed'));
      } else {
        assert.equal(calls.includes('card'), false);
      }
    }
  });
}

test('a rejected plan operation propagates instead of reporting success or falling back', async () => {
  let emitted = false;
  await assert.rejects(runScenario('a', {
    plan: {
      async start() { throw new Error('PlanConflict'); },
      async update() { throw new Error('unexpected update'); },
      completion() { throw new Error('unexpected completion'); },
    },
    stream: { closed: true, emit() { emitted = true; }, close() { return undefined; } },
    async send() { throw new Error('unexpected send'); },
    trace() {},
  }, async () => {}), /PlanConflict/);
  assert.equal(emitted, false);
});

test('a stream that never finalizes cannot be reported as a successful scenario', async () => {
  await assert.rejects(runScenario('c', {
    plan: {
      async start() {}, async update() {},
      completion() { throw new Error('must not complete an unclosed first stream'); },
    },
    stream: { closed: false, emit() {}, close() { return undefined; } },
    async send() { throw new Error('unexpected send'); },
    trace() {},
  }, async () => {}), /without finalizing/);
});

test('d: alternates three finalized text streams with two completed multi-step plans without overlap', async () => {
  const segments: string[] = [];
  const toolIds = new Set<string>();
  const states = new Map<string, Step>();
  let streamClosed = true;
  let planOpen = false;
  let run = 0;
  let chunks = 0;
  await runScenario('d', {
    plan: {
      async start(steps) {
        assert.ok(streamClosed, 'close text before starting a plan');
        assert.equal(planOpen, false, 'complete the previous plan before restarting');
        planOpen = true;
        run++;
        segments.push(`plan:${run}`);
        assert.equal(steps.length, run === 1 ? 2 : 3);
        states.clear();
        for (const step of steps) {
          assert.equal(step.version, 1);
          assert.equal(toolIds.has(step.id), false, 'each tool run has distinct step IDs');
          toolIds.add(step.id);
          states.set(step.id, step);
        }
      },
      async update(steps) {
        assert.ok(streamClosed, 'no plan updates during text streaming');
        assert.ok(planOpen);
        for (const step of steps) {
          assert.equal(step.version, states.get(step.id)!.version + 1);
          states.set(step.id, step);
        }
      },
      completion() {
        assert.ok(planOpen);
        assert.ok([...states.values()].every((step) => step.status === 'completed'));
        return new MessageActivityInput('', {
          replyToId: 'original-prompt',
          entities: [{ type: 'planInfo', planType: 'complete' }],
        });
      },
    },
    stream: {
      get closed() { return streamClosed; },
      emit(activity) {
        assert.equal(planOpen, false, 'complete the plan before any text resumes');
        assert.ok(typeof activity !== 'string' && activity.type === 'message');
        assert.equal(getPlanInfo(activity), undefined, 'text finals do not complete a plan');
        if (streamClosed) segments.push('text');
        streamClosed = false;
        chunks++;
      },
      async close() {
        assert.equal(planOpen, false);
        await Promise.resolve();
        streamClosed = true;
        segments.push('text.closed');
        return undefined;
      },
    },
    async send(message) {
      assert.ok(streamClosed);
      assert.ok(planOpen);
      assert.equal(getPlanInfo(message)?.planType, 'complete');
      assert.equal(message.replyToId, 'original-prompt');
      assert.equal(message.text, `D: tool run ${run} completed`);
      await Promise.resolve();
      planOpen = false;
      segments.push(`plan:${run}.completed`);
    },
    trace() {},
  }, async () => {});
  assert.deepEqual(segments, [
    'text', 'text.closed', 'plan:1', 'plan:1.completed',
    'text', 'text.closed', 'plan:2', 'plan:2.completed',
    'text', 'text.closed',
  ]);
  assert.equal(chunks, 6);
  assert.equal(toolIds.size, 5);
  assert.ok(streamClosed);
  assert.equal(planOpen, false);
});
