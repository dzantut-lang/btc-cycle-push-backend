'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PulseTransitionTracker } = require('../pulse-transitions');

test('seeds initial official Pulse state without alerting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-pulse-'));
  const pushes = [];
  const tracker = new PulseTransitionTracker({
    dataDir: dir,
    allowedOrigins: ['https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com'],
    sendPush: async payload => { pushes.push(payload); return { sent: 1, failed: 0 }; }
  });
  const result = await tracker.submit({ state: 'buy', origin: 'https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com' });
  assert.equal(result.seeded, true);
  assert.equal(pushes.length, 0);
  assert.equal(tracker.status().currentState, 'buy');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sends one push for each distinct transition and deduplicates repeats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-pulse-'));
  const pushes = [];
  const origin = 'https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com';
  const tracker = new PulseTransitionTracker({
    dataDir: dir,
    allowedOrigins: [origin],
    sendPush: async payload => { pushes.push(payload); return { sent: 1, failed: 0 }; }
  });
  await tracker.submit({ state: 'buy', origin });
  const transition = await tracker.submit({ state: 'wait', origin });
  const duplicate = await tracker.submit({ state: 'wait', origin });
  await tracker.submit({ state: 'sell', origin });
  await tracker.submit({ state: 'strong_buy', origin });
  assert.equal(transition.changed, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(pushes.length, 3);
  assert.equal(pushes[0].previousState, 'buy');
  assert.equal(pushes[0].currentState, 'wait');
  assert.equal(pushes[1].previousState, 'wait');
  assert.equal(pushes[1].currentState, 'sell');
  assert.equal(pushes[2].currentState, 'strong_buy');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rejects unsupported states and origins', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-pulse-'));
  const tracker = new PulseTransitionTracker({
    dataDir: dir,
    allowedOrigins: ['https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com'],
    sendPush: async () => ({ sent: 1, failed: 0 })
  });
  assert.equal((await tracker.submit({ state: 'mystery', origin: 'https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com' })).status, 400);
  assert.equal((await tracker.submit({ state: 'buy', origin: 'https://evil.example' })).status, 403);
  fs.rmSync(dir, { recursive: true, force: true });
});
