import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const output = new URL('../../../docs/assets/m0/', import.meta.url);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const results = [];

try {
  for (const command of ['a', 'b', 'c', 'd']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const activities = [];
    page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
      const { log } = JSON.parse(String(payload));
      if (log?.from !== 'User Application' || !log.request?.body) return;
      const body = log.request.body;
      activities.push({
        timestamp: log.timestamp,
        type: body.type,
        id: body.id,
        replyToId: body.replyToId,
        status: log.response.statusCode,
        plan: body.entities?.find((entity) => entity.type === 'planInfo'),
        stream: body.entities?.find((entity) => entity.type === 'streaminfo'),
        text: body.text,
        textFormat: body.textFormat,
        attachmentTypes: body.attachments?.map((attachment) => attachment.contentType),
      });
    }));
    const waitFor = async (predicate) => {
      const deadline = Date.now() + 45000;
      while (!predicate() && Date.now() < deadline) await page.waitForTimeout(50);
      assert.ok(predicate(), `${command}: expected connector activity did not arrive`);
    };
    const screenshot = (name) => page.screenshot({ path: fileURLToPath(new URL(name, output)), fullPage: true });
    await page.goto('http://127.0.0.1:56150');
    await page.getByRole('textbox').fill(command);
    await page.getByRole('textbox').press('Enter');
    if (command === 'a') {
      await waitFor(() => activities.some((activity) => activity.plan?.steps?.[0].version === 2));
    } else if (command === 'b') {
      await waitFor(() => activities.some((activity) => activity.attachmentTypes?.length));
      await page.getByText('B: mid-plan Adaptive Card', { exact: true }).waitFor();
    } else if (command === 'c') {
      await waitFor(() => activities.some((activity) => activity.stream?.streamType === 'final'));
    } else {
      await waitFor(() => activities.filter((activity) => activity.plan?.planType === 'start').length === 2);
    }
    await screenshot(`${command}-mid.png`);
    await waitFor(() => command === 'd'
      ? activities.filter((activity) => activity.stream?.streamType === 'final').length === 3
      : activities.some((activity) => activity.plan?.planType === 'complete'));
    await page.waitForTimeout(300);
    await screenshot(`${command}-final.png`);

    assert.ok(activities.every((activity) => activity.status >= 200 && activity.status < 300));
    const plans = activities.filter((activity) => activity.plan);
    assert.equal(plans.filter((activity) => activity.plan.planType === 'start').length, command === 'd' ? 2 : 1);
    assert.equal(plans.filter((activity) => activity.plan.planType === 'complete').length, command === 'd' ? 2 : 1);
    const streaming = activities.filter((activity) => activity.stream);
    assert.ok([...plans, ...streaming].every((activity) => activity.replyToId === plans[0].replyToId));
    const finals = streaming.filter((activity) => activity.stream.streamType === 'final');
    assert.equal(finals.length, command === 'd' ? 3 : command === 'a' ? 1 : 2);
    assert.equal(finals.at(-1).textFormat, 'markdown');
    assert.equal(finals.at(-1).stream.streamSequence, undefined);
    if (command === 'd') {
      let streamOpen = false;
      let planOpen = false;
      let run = 0;
      const stepVersions = new Map();
      const segments = [];
      for (const activity of activities) {
        if (activity.stream) {
          assert.equal(planOpen, false, 'd: a completed plan must precede text');
          assert.equal(activity.plan, undefined, 'd: text never carries plan completion');
          if (activity.stream.streamSequence === 1) {
            assert.equal(streamOpen, false);
            streamOpen = true;
            segments.push('text');
          } else {
            assert.ok(streamOpen);
          }
          if (activity.stream.streamType === 'final') {
            streamOpen = false;
            segments.push('text.closed');
          }
        }
        if (activity.plan) {
          assert.equal(streamOpen, false, 'd: no plan activity while text is streaming');
          if (activity.plan.planType === 'start') {
            assert.equal(planOpen, false);
            planOpen = true;
            run++;
            assert.equal(activity.plan.steps.length, run === 1 ? 2 : 3);
            segments.push('plan');
          } else {
            assert.ok(planOpen);
          }
          for (const step of activity.plan.steps ?? []) {
            assert.equal(step.version, (stepVersions.get(step.id) ?? 0) + 1);
            stepVersions.set(step.id, step.version);
          }
          if (activity.plan.planType === 'complete') {
            assert.equal(activity.type, 'message');
            assert.equal(activity.stream, undefined);
            planOpen = false;
            segments.push('plan.completed');
          }
        }
      }
      assert.equal(streamOpen || planOpen, false);
      assert.equal(stepVersions.size, 5);
      assert.equal(new Set(finals.map((activity) => activity.stream.streamId)).size, 3);
      assert.deepEqual(segments, [
        'text', 'text.closed', 'plan', 'plan.completed',
        'text', 'text.closed', 'plan', 'plan.completed',
        'text', 'text.closed',
      ]);
    } else {
      assert.deepEqual(plans.filter((activity) => activity.plan.steps).map((activity) => activity.plan.steps[0].version), command === 'c' ? [1, 2, 3] : [1, 2, 3, 4]);
      assert.equal(finals.at(-1).plan?.planType, 'complete');
    }
    if (command === 'a') {
      const liveUpdate = activities.findIndex((activity) => activity.plan?.steps?.[0].version === 2);
      assert.ok(activities.findIndex((activity) => activity.stream) < liveUpdate);
      assert.ok(liveUpdate < activities.indexOf(finals[0]));
    } else if (command !== 'd') {
      assert.equal(finals[0].plan, undefined);
      assert.notEqual(finals[0].stream.streamId, finals[1].stream.streamId);
      const restarted = activities.findIndex((activity, index) => index > activities.indexOf(finals[0]) && activity.stream?.streamSequence === 1);
      assert.ok(restarted > activities.indexOf(finals[0]));
      if (command === 'b') {
        const card = activities.findIndex((activity) => activity.attachmentTypes?.length);
        assert.ok(card > activities.indexOf(finals[0]) && card < restarted);
        assert.ok(activities.findIndex((activity) => activity.plan?.steps?.[0].version === 3) > card);
      }
    }
    const body = await page.locator('body').innerText();
    assert.ok(body.includes(`Scenario ${command.toUpperCase()} / first stream`));
    if (command !== 'a') assert.ok(body.includes(`Scenario ${command.toUpperCase()} / second stream`));
    if (command === 'd') {
      assert.ok(body.includes('Scenario D / final answer'));
      assert.ok(await page.getByRole('paragraph').filter({ hasText: /^D: tool run 1 completed$/ }).isVisible());
      assert.ok(await page.getByRole('paragraph').filter({ hasText: /^D: tool run 2 completed$/ }).isVisible());
    }
    const start = activities[0].timestamp;
    results.push({
      command,
      transportAssertions: 'passed',
      visiblePlanStep: body.includes(command === 'd' ? 'D2: Review the result' : `${command.toUpperCase()}: simulated tool completed`),
      activities: activities.map(({ timestamp, ...activity }) => ({ elapsedMs: timestamp - start, ...activity })),
    });
    console.log(`${command}: connector ordering and visible content passed (plan UI is not verified)`);
    await page.close();
  }
  await writeFile(new URL('playground-evidence.json', output), JSON.stringify({
    capturedAt: new Date().toISOString(),
    sdk: '2.2.1', playground: '0.2.30',
    scope: 'Playground only, unverified in Teams',
    scenarios: results,
  }, null, 2) + '\n');
} finally {
  await browser.close();
}
