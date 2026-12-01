'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { restoreFiles, status } = require('../durable-storage');

test('Upstash restore seeds existing local snapshots and restores cloud snapshots', async () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-cycle-storage-'));
  const values = new Map();
  const calls = [];

  process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  fs.writeFileSync(path.join(dir, 'subscriptions.json'), JSON.stringify([{ endpoint: 'https://push.example/1' }]));

  global.fetch = async (_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const command = JSON.parse(options.body);
    calls.push(command[0]);
    if (command[0] === 'GET') {
      return { ok: true, json: async () => ({ result: values.get(command[1]) ?? null }) };
    }
    if (command[0] === 'SET') {
      values.set(command[1], command[2]);
      return { ok: true, json: async () => ({ result: 'OK' }) };
    }
    throw new Error('Unexpected Redis command');
  };

  try {
    const first = await restoreFiles(dir);
    assert.equal(first.configured, true);
    assert.equal(first.healthy, true);
    assert.equal(first.seededFiles, 1);
    assert.equal(JSON.parse(values.get('btc-cycle-intelligence:v1:file:subscriptions.json')).length, 1);

    fs.writeFileSync(path.join(dir, 'subscriptions.json'), '[]');
    const second = await restoreFiles(dir);
    assert.equal(second.healthy, true);
    assert.equal(second.restoredFiles, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'subscriptions.json'), 'utf8')).length, 1);
    assert.ok(calls.includes('GET'));
    assert.ok(calls.includes('SET'));
    assert.equal(status().configured, true);
  } finally {
    global.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    if (originalToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
