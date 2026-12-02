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
  'trader-radar-state.json'
];
const DEBOUNCE_MS = Math.max(1000, Number(process.env.REDIS_WRITE_DEBOUNCE_MS) || 15000);
const MAX_BATCH_WAIT_MS = Math.max(DEBOUNCE_MS, Number(process.env.REDIS_WRITE_MAX_WAIT_MS) || 30000);

let lastWriteAt = null;
let lastWriteError = null;
let lastSuccessfulCheckAt = null;
let restoredFiles = 0;
let seededFiles = 0;
const pendingWrites = new Map();
let writesInFlight = 0;

function config() {
  const url = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\\/+$/, '');
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || '');
  return { configured: Boolean(url && token), url, token };
}

function status() {
  const configured = config().configured;
  const healthy = configured && !lastWriteError && Boolean(lastSuccessfulCheckAt);
  return {
    provider: 'Upstash Redis REST',
    configured,
    persistenceEnabled: healthy,
    connected: healthy,
    restoredFiles,
    seededFiles,
    pendingWrites: pendingWrites.size,
    writesInFlight,
    debounceMs: DEBOUNCE_MS,
    maxBatchWaitMs: MAX_BATCH_WAIT_MS,
    lastWriteAt,
    lastSuccessfulCheckAt,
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

async function checkConnection() {
  try {
    await command(['PING']);
    lastSuccessfulCheckAt = new Date().toISOString();
    lastWriteError = null;
    return true;
  } catch (error) {
    lastWriteError = String(error && error.message || error);
    return false;
  }
}

async function writeNow(name, filePath) {
  writesInFlight++;
  try {
    const content = await fs.promises.readFile(filePath, 'utf8');
    await command(['SET', PREFIX + name, content]);
    lastWriteAt = new Date().toISOString();
    lastSuccessfulCheckAt = lastWriteAt;
    lastWriteError = null;
    return true;
  } catch (error) {
    lastWriteError = String(error && error.message || error);
    return false;
  } finally {
    writesInFlight--;
  }
}

function settle(waiters, value) {
  for (const resolve of waiters) resolve(value);
}

async function flush(name) {
  const item = pendingWrites.get(name);
  if (!item || item.flushing) return item ? item.promise : true;
  item.flushing = true;
  clearTimeout(item.timer);
  const ok = await writeNow(name, item.filePath);
  pendingWrites.delete(name);
  settle(item.waiters, ok);
  return ok;
}

function persistFile(filePath, options = {}) {
  const name = path.basename(filePath);
  if (!FILES.includes(name)) return Promise.resolve(false);
  if (options && options.immediate === true) {
    const existing = pendingWrites.get(name);
    if (existing) {
      clearTimeout(existing.timer);
      pendingWrites.delete(name);
    }
    return writeNow(name, filePath).then(ok => {
      if (existing) settle(existing.waiters, ok);
      return ok;
    });
  }

  let item = pendingWrites.get(name);
  if (!item) {
    item = { filePath, firstQueuedAt: Date.now(), waiters: [], timer: null, flushing: false, promise: null };
    item.promise = new Promise(resolve => item.waiters.push(resolve));
    pendingWrites.set(name, item);
  } else {
    item.filePath = filePath;
    item.waiters.push(() => {});
  }

  if (!item.flushing) {
    clearTimeout(item.timer);
    const elapsed = Date.now() - item.firstQueuedAt;
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, MAX_BATCH_WAIT_MS - elapsed));
    item.timer = setTimeout(() => { flush(name).catch(error => { lastWriteError = String(error && error.message || error); }); }, delay);
    if (typeof item.timer.unref === 'function') item.timer.unref();
  }
  return item.promise;
}

async function flushAll() {
  const names = [...pendingWrites.keys()];
  const results = await Promise.all(names.map(name => flush(name)));
  return { flushed: names.length, succeeded: results.filter(Boolean).length, failed: results.filter(x => !x).length };
}

async function restoreFiles(dataDir) {
  if (!config().configured) return { configured: false, healthy: false, restoredFiles: 0 };
  fs.mkdirSync(dataDir, { recursive: true });
  let healthy = true;
  for (const name of FILES) {
    const target = path.join(dataDir, name);
    try {
      const value = await command(['GET', PREFIX + name]);
      if (typeof value === 'string' && value) {
        JSON.parse(value);
        const temp = target + '.restore.tmp';
        await fs.promises.writeFile(temp, value, 'utf8');
        await fs.promises.rename(temp, target);
        restoredFiles++;
      } else if (fs.existsSync(target)) {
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
  if (healthy) {
    lastWriteError = null;
    lastSuccessfulCheckAt = new Date().toISOString();
  }
  return { configured: true, healthy, restoredFiles, seededFiles, error: lastWriteError };
}

module.exports = {
  persistFile,
  restoreFiles,
  status,
  checkConnection,
  flushAll,
  isConfigured: () => config().configured
};
