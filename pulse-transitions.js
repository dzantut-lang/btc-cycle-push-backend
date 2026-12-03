'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { persistFile } = require('./durable-storage');

const LABELS = {
  buy: 'COMPRA',
  wait: 'AGUARDAR',
  sell: 'VENDA',
  strong_buy: 'COMPRA FORTE',
  strong_sell: 'VENDA FORTE'
};
const ALIASES = {
  compra: 'buy',
  buy: 'buy',
  compra_forte: 'strong_buy',
  'compra forte': 'strong_buy',
  strong_buy: 'strong_buy',
  buy_strong: 'strong_buy',
  aguardar: 'wait',
  wait: 'wait',
  venda: 'sell',
  sell: 'sell',
  venda_forte: 'strong_sell',
  'venda forte': 'strong_sell',
  strong_sell: 'strong_sell',
  sell_strong: 'strong_sell'
};

class PulseTransitionTracker {
  constructor({ dataDir, sendPush, allowedOrigins, now = () => Date.now() }) {
    this.file = path.join(dataDir, 'btc-pulse-state.json');
    this.sendPush = sendPush;
    this.allowedOrigins = new Set((allowedOrigins || []).filter(Boolean));
    this.now = now;
    this.state = this.read();
    this.queue = Promise.resolve();
    this.rate = new Map();
  }

  read() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value && typeof value === 'object' && typeof value.currentState === 'string') return value;
    } catch {}
    return { currentState: null, changedAt: null, eventId: null };
  }

  normalize(value) {
    const key = String(value || '').trim().toLowerCase().replace(/-/g, '_');
    return ALIASES[key] || null;
  }

  async ingest({ state, origin, clientEventId = null }) {
    const normalized = this.normalize(state);
    if (!normalized) return { ok: false, status: 400, error: 'invalid_pulse_state' };
    if (!origin || !this.allowedOrigins.has(origin)) return { ok: false, status: 403, error: 'origin_not_allowed' };

    const previous = this.state.currentState;
    if (previous === normalized) return { ok: true, changed: false, currentState: normalized, duplicate: true };

    const next = {
      currentState: normalized,
      changedAt: new Date(this.now()).toISOString(),
      eventId: clientEventId ? String(clientEventId).slice(0, 120) : null
    };
    const temp = this.file + '.tmp';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(next));
    fs.renameSync(temp, this.file);
    this.state = next;
    const persisted = await persistFile(this.file, { immediate: true });

    // The first observation seeds the official state; it is not a transition alert.
    if (!previous) return { ok: true, changed: false, seeded: true, currentState: normalized, persisted };

    const title = 'BTC Cycle Intelligence · Bitcoin Pulse';
    const body = 'Bitcoin Pulse mudou de ' + LABELS[previous] + ' para ' + LABELS[normalized] + '. Abra o painel para conferir o contexto e os indicadores.';
    const push = await this.sendPush({
      title,
      body,
      tag: 'btc-pulse-transition-' + previous + '-' + normalized + '-' + this.now(),
      url: '/',
      eventType: 'btc-pulse-transition',
      previousState: previous,
      currentState: normalized
    });
    return { ok: true, changed: true, previousState: previous, currentState: normalized, persisted, push };
  }

  submit(input) {
    const run = () => this.ingest(input);
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  status() {
    return {
      enabled: true,
      source: 'official-btc-pulse-ui-state',
      currentState: this.state.currentState,
      changedAt: this.state.changedAt,
      eventId: this.state.eventId,
      acceptedStates: Object.keys(LABELS)
    };
  }
}

module.exports = { PulseTransitionTracker };
