import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const output = new URL('../../../docs/assets/m0/', import.meta.url);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const results = [];

try {
  for (const command of ['a', 'b', 'c']) {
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
    } else {
      await waitFor(() => activities.some((activity) => activity.stream?.streamType === 'final'));
    }
    await screenshot(`${command}-mid.png`);
    await waitFor(() => activities.some((activity) => activity.plan?.planType === 'complete'));
    await page.waitForTimeout(300);
    await screenshot(`${command}-final.png`);

    assert.ok(activities.every((activity) => activity.status >= 200 && activity.status < 300));
    const plans = activities.filter((activity) => activity.plan);
    assert.deepEqual(plans.filter((activity) => activity.plan.steps).map((activity) => activity.plan.steps[0].version), command === 'c' ? [1, 2, 3] : [1, 2, 3, 4]);
    assert.equal(plans.filter((activity) => activity.plan.planType === 'start').length, 1);
    assert.equal(plans.filter((activity) => activity.plan.planType === 'complete').length, 1);
    const streaming = activities.filter((activity) => activity.stream);
    assert.ok([...plans, ...streaming].every((activity) => activity.replyToId === plans[0].replyToId));
    const finals = streaming.filter((activity) => activity.stream.streamType === 'final');
    assert.equal(finals.length, command === 'a' ? 1 : 2);
    assert.equal(finals.at(-1).plan?.planType, 'complete');
    assert.equal(finals.at(-1).textFormat, 'markdown');
    assert.equal(finals.at(-1).stream.streamSequence, undefined);
    if (command === 'a') {
      const liveUpdate = activities.findIndex((activity) => activity.plan?.steps?.[0].version === 2);
      assert.ok(activities.findIndex((activity) => activity.stream) < liveUpdate);
      assert.ok(liveUpdate < activities.indexOf(finals[0]));
    } else {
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
    const start = activities[0].timestamp;
    results.push({
      command,
      transportAssertions: 'passed',
      visiblePlanStep: body.includes(`${command.toUpperCase()}: simulated tool completed`),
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
