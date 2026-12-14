'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PREFIX = 'btc-cycle-intelligence:v1:file:';
const FILES = [
  'subscriptions.json',
  'btc-pulse-state.json',
  'last-signal.json',
  'ai-signal-observer.json',
  'trader-radar-events.json',
  'trader-radar-seen.json',
  'trader-radar-wallets.json',
  'trader-radar-state.json',
  'billing-orders.json',
  'billing-events.json'
];

let lastWriteAt = null;
let lastWriteError = null;
let restoredFiles = 0;
let seededFiles = 0;
const pendingWrites = new Map();

function config() {
  const url = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || '');
  return { configured: Boolean(url && token), url, token };
}

function status() {
  return {
    provider: 'Upstash Redis REST',
    configured: config().configured,
    persistenceEnabled: config().configured && !lastWriteError,
    connected: config().configured && !lastWriteError,
    restoredFiles,
    seededFiles,
    lastWriteAt,
    lastWriteError
  };
}

async function command(args) {
  const c = config();
  if (!c.configured) throw new Error('UPSTASH_STORAGE_NOT_CONFIGURED');
  const response = await fetch(c.url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + c.token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('UPSTASH_HTTP_' + response.status);
  const payload = await response.json();
  if (payload && payload.error) throw new Error(String(payload.error));
  return payload ? payload.result : null;
}

async function persistFile(filePath) {
  const name = path.basename(filePath);
  if (!FILES.includes(name)) return false;
  const previous = pendingWrites.get(name) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const content = await fs.promises.readFile(filePath, 'utf8');
    await command(['SET', PREFIX + name, content]);
    lastWriteAt = new Date().toISOString();
    lastWriteError = null;
    return true;
  }).catch(error => {
    lastWriteError = String(error && error.message || error);
    return false;
  });
  pendingWrites.set(name, task);
  try { return await task; }
  finally { if (pendingWrites.get(name) === task) pendingWrites.delete(name); }
}

async function restoreFiles(dataDir) {
  if (!config().configured) return { configured: false, restoredFiles: 0 };
  fs.mkdirSync(dataDir, { recursive: true });
  let healthy = true;
  for (const name of FILES) {
    const target = path.join(dataDir, name);
    try {
      const value = await command(['GET', PREFIX + name]);
      if (typeof value === 'string' && value) {
        // Validate JSON before replacing a local snapshot.
        JSON.parse(value);
        const temp = target + '.restore.tmp';
        await fs.promises.writeFile(temp, value, 'utf8');
        await fs.promises.rename(temp, target);
        restoredFiles++;
      } else if (fs.existsSync(target)) {
        // First connection: migrate the existing Render snapshot to Upstash.
        const local = await fs.promises.readFile(target, 'utf8');
        JSON.parse(local);
        await command(['SET', PREFIX + name, local]);
        seededFiles++;
        lastWriteAt = new Date().toISOString();
      }
    } catch (error) {
      healthy = false;
      lastWriteError = String(error && error.message || error);
    }
  }
  if (healthy) lastWriteError = null;
  return { configured: true, healthy, restoredFiles, seededFiles, error: lastWriteError };
}

module.exports = { persistFile, restoreFiles, status, isConfigured: () => config().configured };
