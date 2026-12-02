'use strict';
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const { TraderRadar } = require('./trader-radar');
const { SignalObserver } = require('./signal-observer');
const { getAnalysis: getEtfFlowAnalysis } = require('./etf-flow');
const { persistFile, restoreFiles, status: persistentStorageStatus, isConfigured } = require('./durable-storage');

const app = express();
app.use(express.json({ limit: '64kb' }));
const allowedOrigin = process.env.ALLOWED_ORIGIN || '*';
app.use(cors({ origin: allowedOrigin === '*' ? true : allowedOrigin.split(',').map(s => s.trim()), methods: ['GET','POST','DELETE','OPTIONS'], allowedHeaders: ['Content-Type','Authorization'] }));

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SUBS_FILE = path.join(DATA_DIR, 'subscriptions.json');
const STATE_FILE = path.join(DATA_DIR, 'last-signal.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2)); persistFile(file).catch(() => {}); }
function subscriptions() { return readJson(SUBS_FILE, []); }
async function saveSubscriptions(value) { fs.writeFileSync(SUBS_FILE, JSON.stringify(value, null, 2)); return await persistFile(SUBS_FILE); }
const publicKey = process.env.VAPID_PUBLIC_KEY || '';
const privateKey = process.env.VAPID_PRIVATE_KEY || '';
const subject = process.env.VAPID_SUBJECT || '';
const subjectConfigured = (subject.startsWith('mailto:') && subject.includes('@') && subject.includes('.') && !subject.toLowerCase().includes('example.com') && !subject.toLowerCase().includes('example.org') && !subject.toLowerCase().includes('example.net')) || (subject.startsWith('https://') && !subject.includes(' '));
// Do not report push as ready unless the credentials, contact subject, and durable storage are all configured.
let persistentStorageConfigured = isConfigured();
let pushReady = false;
const vapidCredentialsValid = Boolean(publicKey && privateKey && !publicKey.startsWith('REPLACE_') && !privateKey.startsWith('REPLACE_') && subjectConfigured);
const adminSecret = process.env.ADMIN_SECRET || '';
let signalObserver;
const observerRate = new Map();
function observerRateLimit(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const previous = observerRate.get(key) || { start: now, count: 0 };
  if (now - previous.start > 60000) { previous.start = now; previous.count = 0; }
  previous.count++;
  observerRate.set(key, previous);
  if (previous.count > 30) return res.status(429).json({ error: 'rate_limited' });
  next();
}
let traderRadar;

function requireAdmin(req, res, next) {
  if (!adminSecret || req.get('authorization') !== `Bearer ${adminSecret}`) return res.status(401).json({ error: 'unauthorized' });
  next();
}
function validSubscription(s) { return s && s.endpoint && s.keys && s.keys.p256dh && s.keys.auth; }
async function sendPush(payload) {
  if (!pushReady) return { sent: 0, failed: 0, skipped: 'VAPID_NOT_CONFIGURED' };
  const all = subscriptions(); let sent = 0, failed = 0; const keep = [];
  for (const sub of all) {
    try { await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 300 }); sent++; keep.push(sub); }
    catch (err) { failed++; if (err.statusCode !== 404 && err.statusCode !== 410) keep.push(sub); }
  }
  saveSubscriptions(keep);
  return { sent, failed };
}

function ema(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1); let prev = values.slice(0, period).reduce((a,b)=>a+b,0) / period;
  const out = Array(period - 1).fill(null); out.push(prev);
  for (let i = period; i < values.length; i++) { prev = values[i] * k + prev * (1-k); out.push(prev); }
  return out;
}
function rsi(values, period = 14) {
  if (values.length <= period) return 50;
  let gain = 0, loss = 0;
  for (let i = values.length - period; i < values.length; i++) { const d = values[i] - values[i-1]; if (d > 0) gain += d; else loss -= d; }
  if (!loss) return 100;
  const rs = (gain / period) / (loss / period);
  return 100 - 100 / (1 + rs);
}
async function computeSignal() {
  const url = 'https://api.binance.us/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=220';
  const response = await fetch(url, { headers: { 'accept': 'application/json' } });
  if (!response.ok) throw new Error(`Binance HTTP ${response.status}`);
  const rows = await response.json();
  const closes = rows.map(r => Number(r[4]));
  const volumes = rows.map(r => Number(r[5]));
  const e20 = ema(closes, 20), e50 = ema(closes, 50);
  const price = closes[closes.length - 1], fast = e20[e20.length - 1], slow = e50[e50.length - 1];
  const currentRsi = rsi(closes, 14);
  const avgVol = volumes.slice(-21, -1).reduce((a,b)=>a+b,0) / Math.max(1, volumes.slice(-21,-1).length);
  const volRatio = volumes[volumes.length - 1] / (avgVol || 1);
  let score = 50;
  score += price > fast ? 10 : -10;
  score += fast > slow ? 15 : -15;
  score += currentRsi >= 50 && currentRsi <= 68 ? 10 : currentRsi < 35 ? 5 : currentRsi > 75 ? -10 : -3;
  score += volRatio >= 1.15 && price > fast ? 5 : 0;
  score = Math.max(0, Math.min(100, Math.round(score)));
  const signal = score >= 70 ? 'COMPRA POTENCIAL' : score <= 35 ? 'VENDA POTENCIAL' : 'AGUARDAR';
  return { signal, score, price, rsi: Number(currentRsi.toFixed(1)), ema20: Number(fast.toFixed(2)), ema50: Number(slow.toFixed(2)), volumeRatio: Number(volRatio.toFixed(2)), checkedAt: new Date().toISOString(), source: 'Binance public API', model: 'legacy server heuristic v1 (not synchronized with the official app engine)', alertsEnabled: false };
}
async function monitorOnce() {
  const current = await computeSignal();
  const previous = readJson(STATE_FILE, null);
  const changed = Boolean(previous && previous.signal !== current.signal);
  // Do not send market-signal pushes from this legacy server heuristic.
  // The published app's official motor is the source of truth; until a shared
  // signal contract is wired end-to-end, suppressing these pushes prevents
  // alerts from contradicting the dashboard.
  writeJson(STATE_FILE, current);
  return {
    ...current,
    changed,
    notificationSuppressed: changed,
    notificationReason: changed
      ? 'Alert suppressed: server heuristic is not synchronized with the official app engine.'
      : null
  };
}


/* Historical Bitcoin halving cycles proxy: server-side fetch avoids browser CORS restrictions. */
app.get('/api/halving-history', async (req,res) => {
  const cycle = Number(req.query.cycle);
  const ranges = {
    1: { start: Date.UTC(2012,10,28), end: Date.UTC(2016,6,9) },
    2: { start: Date.UTC(2016,6,9), end: Date.UTC(2020,4,11) }
  };
  const range = ranges[cycle];
  if (!range) return res.status(400).json({ ok:false, error:'invalid_cycle', message:'Use cycle=1 ou cycle=2.' });
  const expectedDays = Math.round((range.end-range.start)/86400000);
  const validate = (points, source) => {
    const clean = points.filter(p => Number.isFinite(p.t) && Number.isFinite(p.p) && p.p > 0 && p.t >= range.start-172800000 && p.t <= range.end+172800000).sort((a,b)=>a.t-b.t);
    const unique = clean.filter((p,i)=>i===0 || p.t-clean[i-1].t >= 43200000);
    const coverage = unique.length / Math.max(1,expectedDays);
    const startGap = unique.length ? Math.abs(unique[0].t-range.start)/86400000 : Infinity;
    const endGap = unique.length ? Math.abs(unique[unique.length-1].t-range.end)/86400000 : Infinity;
    if (unique.length < expectedDays*.70 || startGap > 14 || endGap > 14) throw new Error(source+' incompleto: '+unique.length+' pontos; cobertura '+Math.round(coverage*100)+'%; início '+Math.round(startGap)+'d; fim '+Math.round(endGap)+'d');
    return { ok:true, cycle, source, count:unique.length, points:unique };
  };
  const errors = [];
  try {
    const url = 'https://min-api.cryptocompare.com/data/v2/histoday?fsym=BTC&tsym=USD&limit=2000&toTs='+Math.floor(range.end/1000);
    const response = await fetch(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('HTTP '+response.status);
    const json = await response.json();
    if (json && json.Response === 'Error') throw new Error(json.Message || 'resposta de erro');
    const rows = json && json.Data && json.Data.Data;
    if (!Array.isArray(rows)) throw new Error('formato de dados inválido');
    const result = validate(rows.map(x=>({t:Number(x.time)*1000,p:Number(x.close)})).filter(x=>x.t>=range.start&&x.t<=range.end),'CryptoCompare');
    res.set('Cache-Control','public, max-age=21600, stale-while-revalidate=86400').json(result);
    return;
  } catch (error) { errors.push('CryptoCompare: '+String(error.message||error)); }
  try {
    const startISO = new Date(range.start).toISOString().slice(0,10);
    const endISO = new Date(range.end).toISOString().slice(0,10);
    const url = 'https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=PriceUSD&frequency=1d&start_time='+startISO+'&end_time='+endISO+'&page_size=10000';
    const response = await fetch(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(20000)});
    if (!response.ok) throw new Error('HTTP '+response.status);
    const json = await response.json();
    if (!json || !Array.isArray(json.data)) throw new Error('formato de dados inválido');
    const result = validate(json.data.map(x=>({t:Date.parse(x.time),p:Number(x.PriceUSD)})),'Coin Metrics');
    res.set('Cache-Control','public, max-age=21600, stale-while-revalidate=86400').json(result);
    return;
  } catch (error) { errors.push('Coin Metrics: '+String(error.message||error)); }
  try {
    const startISO = new Date(range.start).toISOString().slice(0,10);
    const url = 'https://api.blockchain.info/charts/market-price?format=json&timespan=all&start='+startISO+'&sampled=false';
    const response = await fetch(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(20000)});
    if (!response.ok) throw new Error('HTTP '+response.status);
    const json = await response.json();
    if (!json || !Array.isArray(json.values)) throw new Error('formato de dados inválido');
    const result = validate(json.values.map(x=>({t:Number(x.x)*1000,p:Number(x.y)})),'Blockchain.com');
    res.set('Cache-Control','public, max-age=21600, stale-while-revalidate=86400').json(result);
    return;
  } catch (error) { errors.push('Blockchain.com: '+String(error.message||error)); }
  console.error('Halving historical series unavailable, cycle '+cycle+': '+errors.join(' | '));
  res.status(502).set('Cache-Control','no-store').json({ok:false,error:'halving_history_unavailable',cycle,message:'Fontes históricas indisponíveis no momento.',details:errors});
});

/* On-chain metrics proxy: keeps Coin Metrics requests server-side and returns partial, validated data. */
let onchainMetricsCache = { fetchedAt: 0, data: [], source: 'Coin Metrics Community API' };
let onchainMetricsPending = null;
app.get('/api/onchain-metrics', async (req,res) => {
  const now = Date.now();
  if (onchainMetricsCache.data.length && now - onchainMetricsCache.fetchedAt < 15 * 60 * 1000 && String(req.query.refresh || '') !== '1') {
    return res.set('Cache-Control','public, max-age=300, stale-while-revalidate=900').json({ ok:true, ...onchainMetricsCache, stale:false, cache:'fresh' });
  }
  if (onchainMetricsPending) {
    try { return res.set('Cache-Control','no-store').json(await onchainMetricsPending); }
    catch (error) { return res.status(502).json({ ok:false, error:'onchain_metrics_unavailable', message:'Fonte on-chain indisponível no momento.', details:String(error.message || error) }); }
  }
  onchainMetricsPending = (async () => {
    // Request metrics independently: Community API entitlements can differ by metric.
    // A single restricted metric must not discard the other valid BTC series.
    const metrics = ['CapMVRVCur','IssTotUSD','CapMrktCurUSD','CapRealUSD'];
    const metricErrors = {};
    const seriesByTime = new Map();
    const results = await Promise.all(metrics.map(async metric => {
      const params = new URLSearchParams({
        assets:'btc', metrics:metric, frequency:'1d', page_size:'400', sort:'time'
      });
      const url = 'https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?' + params.toString();
      try {
        const response = await fetch(url,{
          headers:{accept:'application/json','user-agent':'BTC-Cycle-Desk/1.0'},
          signal:AbortSignal.timeout(18000)
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const json = await response.json();
        if (!json || !Array.isArray(json.data)) throw new Error('formato de resposta inválido');
        if (!json.data.length) throw new Error('série vazia');
        return {metric, rows:json.data};
      } catch (error) {
        metricErrors[metric] = String(error.message || error);
        return {metric, rows:[]};
      }
    }));
    for (const result of results) {
      for (const row of result.rows) {
        if (!row || !row.time) continue;
        if (!seriesByTime.has(row.time)) seriesByTime.set(row.time,{time:row.time,asset:'btc'});
        const target = seriesByTime.get(row.time);
        if (row[result.metric] !== undefined && row[result.metric] !== null) {
          target[result.metric] = row[result.metric];
        }
      }
    }
    const rows = Array.from(seriesByTime.values()).sort((a,b) => String(a.time).localeCompare(String(b.time)));
    const availableMetrics = metrics.filter(metric => rows.some(row => row[metric] !== undefined && row[metric] !== null));
    if (!availableMetrics.length) {
      throw new Error('Nenhuma métrica on-chain disponível na Community API: ' +
        metrics.map(metric => metric + '=' + (metricErrors[metric] || 'sem dados')).join('; '));
    }
    // Realized Cap = Market Cap / MVRV. Derive only when both source values exist.
    let derivedRealizedCap = false;
    for (const row of rows) {
      const marketCap = Number(row.CapMrktCurUSD);
      const mvrv = Number(row.CapMVRVCur);
      if ((row.CapRealUSD === undefined || row.CapRealUSD === null) &&
          Number.isFinite(marketCap) && marketCap > 0 &&
          Number.isFinite(mvrv) && mvrv > 0) {
        row.CapRealUSD = String(marketCap / mvrv);
        row.CapRealUSDDerived = true;
        derivedRealizedCap = true;
      }
    }
    return {
      ok:true,
      fetchedAt:Date.now(),
      data:rows,
      source:'Coin Metrics Community API',
      availableMetrics,
      unavailableMetrics:metricErrors,
      derivedMetrics:derivedRealizedCap ? ['CapRealUSD'] : [],
      cache:'refreshed',
      stale:false
    };
  })().then(result => {
    onchainMetricsCache = { fetchedAt:result.fetchedAt, data:result.data, source:result.source };
    return result;
  }).finally(() => { onchainMetricsPending = null; });
  try {
    const result = await onchainMetricsPending;
    res.set('Cache-Control','public, max-age=300, stale-while-revalidate=900').json(result);
  } catch (error) {
    console.error('On-chain metrics feed unavailable:', error.message);
    if (onchainMetricsCache.data.length) {
      return res.set('Cache-Control','no-store').json({ ok:true, ...onchainMetricsCache, stale:true, cache:'stale', warning:'Fonte atual indisponível; último snapshot validado preservado.' });
    }
    res.status(502).set('Cache-Control','no-store').json({ ok:false, error:'onchain_metrics_unavailable', message:'Fonte on-chain indisponível no momento.', details:String(error.message || error) });
  }
});

/* BTC Supply Pressure: Explore21 CC-BY-4.0 daily % supply in profit, inverted to supply in loss. */
let supplyPressureCache = { fetchedAt: 0, data: [], source: 'Explore21' };
let supplyPressurePending = null;
app.get('/api/supply-pressure', async (req,res) => {
  const now = Date.now();
  if (supplyPressureCache.data.length && now - supplyPressureCache.fetchedAt < 15 * 60 * 1000 && String(req.query.refresh || '') !== '1') {
    return res.set('Cache-Control','public, max-age=300, stale-while-revalidate=900').json({ ok:true, ...supplyPressureCache, stale:false, cache:'fresh' });
  }
  if (supplyPressurePending) {
    try { return res.set('Cache-Control','no-store').json(await supplyPressurePending); }
    catch (error) { return res.status(502).json({ ok:false, error:'supply_pressure_unavailable', message:'Métrica Supply in Loss indisponível.', details:String(error.message || error) }); }
  }
  supplyPressurePending = (async () => {
    const base = 'https://data.explore21.com/v1/metrics/bitcoin-percent-supply-in-profit';
    let rows = [], sourceMode = 'JSON';
    let jsonError = null;
    try {
      const response = await fetch(base + '?from=2011-08-18', {
        headers:{ accept:'application/json', 'user-agent':'BTC-Cycle-Intelligence/1.0' },
        signal:AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error('Explore21 JSON HTTP ' + response.status);
      const payload = await response.json();
      const candidates = Array.isArray(payload) ? payload :
        Array.isArray(payload.data) ? payload.data :
        Array.isArray(payload.rows) ? payload.rows :
        Array.isArray(payload.results) ? payload.results : [];
      for (const item of candidates) {
        if (!item || typeof item !== 'object') continue;
        const date = String(item.date ?? item.day ?? item.d ?? '').slice(0,10);
        const rawProfit = item.percent_supply_in_profit ?? item.supply_in_profit_pct ??
          item.supplyInProfitPct ?? item.value ?? item.metric_value;
        const rawPrice = item.btc_close_usd ?? item.btcCloseUsd ?? item.close_usd ?? item.price_usd;
        const profit = Number(rawProfit), price = Number(rawPrice);
        if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date) || !Number.isFinite(profit) || profit < 0 || profit > 100) continue;
        rows.push({ date, supplyInProfitPct:Number(profit.toFixed(4)),
          supplyInLossPct:Number((100-profit).toFixed(4)),
          btcCloseUsd:Number.isFinite(price) && price > 0 ? price : null });
      }
      if (rows.length < 1000) throw new Error('JSON Explore21 sem cobertura diária suficiente (' + rows.length + ' registros)');
    } catch (error) {
      jsonError = String(error.message || error);
      rows = [];
      sourceMode = 'CSV fallback';
      const csvUrl = 'https://charts.explore21.com/data/bitcoin-percent-supply-in-profit.csv';
      const response = await fetch(csvUrl, {
        headers:{ accept:'text/csv', 'user-agent':'BTC-Cycle-Intelligence/1.0' },
        signal:AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error(jsonError + '; CSV HTTP ' + response.status);
      const csv = await response.text();
      const lines = csv.replace(/^\\uFEFF/, '').trim().split(/\\r?\\n/);
      if (lines.length < 1000) throw new Error(jsonError + '; CSV sem cobertura histórica (' + lines.length + ' linhas)');
      const headers = lines[0].split(',').map(value => value.trim().toLowerCase());
      const dateIndex = headers.indexOf('date');
      const profitIndex = headers.indexOf('percent_supply_in_profit');
      const priceIndex = headers.indexOf('btc_close_usd');
      if (dateIndex < 0 || profitIndex < 0) throw new Error('Colunas esperadas não encontradas no CSV Explore21');
      for (let i=1;i<lines.length;i++) {
        const cols=lines[i].split(',');
        const date=String(cols[dateIndex]||'').trim(),profit=Number(cols[profitIndex]),price=Number(cols[priceIndex]);
        if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)||!Number.isFinite(profit)||profit<0||profit>100) continue;
        rows.push({date,supplyInProfitPct:Number(profit.toFixed(4)),supplyInLossPct:Number((100-profit).toFixed(4)),btcCloseUsd:Number.isFinite(price)&&price>0?price:null});
      }
    }
    rows.sort((a,b)=>a.date.localeCompare(b.date));
    const priceUrl='https://charts.explore21.com/data/bitcoin-price.csv';
    if (rows.some(row=>!Number.isFinite(row.btcCloseUsd))) {
      const priceResponse=await fetch(priceUrl,{headers:{accept:'text/csv'},signal:AbortSignal.timeout(20000)});
      if (!priceResponse.ok) throw new Error('Preço histórico indisponível: HTTP '+priceResponse.status);
      const priceLines=(await priceResponse.text()).replace(/^\\uFEFF/,'').trim().split(/\\r?\\n/);
      if(priceLines.length<2) throw new Error('CSV de preço histórico vazio');
      const priceHeaders=priceLines[0].split(',').map(v=>v.trim().toLowerCase());
      const di=priceHeaders.indexOf('date'),pi=priceHeaders.indexOf('btc_close_usd');
      if(di<0||pi<0) throw new Error('Colunas do preço histórico ausentes');
      const prices=new Map();
      for(let i=1;i<priceLines.length;i++){const c=priceLines[i].split(','),d=String(c[di]||'').trim(),p=Number(c[pi]);if(/^\\d{4}-\\d{2}-\\d{2}$/.test(d)&&Number.isFinite(p)&&p>0)prices.set(d,p);}
      rows=rows.map(row=>({...row,btcCloseUsd:row.btcCloseUsd||prices.get(row.date)||null})).filter(row=>Number.isFinite(row.btcCloseUsd));
    }
    if(rows.length<1000) throw new Error('Cobertura histórica insuficiente: '+rows.length+' registros válidos');
    const latest=rows[rows.length-1];
    return {
      ok:true,fetchedAt:Date.now(),source:'Explore21',sourceMode,
      sourceUrl:'https://charts.explore21.com/bitcoin-percent-supply-in-profit',
      license:'CC-BY-4.0',attribution:'Data: Explore21 — https://charts.explore21.com/bitcoin-percent-supply-in-profit',
      methodology:'Percentual de BTC em prejuízo = 100% menos percentual da oferta em lucro. Cada moeda é ponderada pela quantidade e classificada pelo preço de fechamento do dia em que se moveu pela última vez.',
      latest,data:rows,cache:'refreshed',stale:false
    };
  })().then(result => {
    supplyPressureCache = { fetchedAt:result.fetchedAt,data:result.data,latest:result.latest,source:result.source,sourceMode:result.sourceMode,sourceUrl:result.sourceUrl,license:result.license,attribution:result.attribution,methodology:result.methodology };
    return result;
  }).finally(() => { supplyPressurePending = null; });
  try {
    const result=await supplyPressurePending;
    res.set('Cache-Control','public, max-age=300, stale-while-revalidate=900').json(result);
  } catch(error) {
    console.error('BTC Supply Pressure feed unavailable:',error.message);
    if(supplyPressureCache.data.length) return res.set('Cache-Control','no-store').json({ok:true,...supplyPressureCache,stale:true,cache:'stale',warning:'Fonte atual indisponível; último histórico validado preservado.'});
    res.status(502).set('Cache-Control','no-store').json({ok:false,error:'supply_pressure_unavailable',message:'Não foi possível validar a série Supply in Loss.',details:String(error.message||error)});
  }
});

app.get('/api/etf-flow', async (req,res) => {
  try {
    const result = await getEtfFlowAnalysis(String(req.query.refresh || '') === '1');
    res.set('Cache-Control','no-store').json(result);
  } catch (error) {
    console.error('ETF Flow feed unavailable:', error.message);
    res.status(502).set('Cache-Control','no-store').json({
      ok:false, error:'etf_flow_unavailable',
      message:'Não foi possível validar a série oficial de ETF Flow neste momento.',
      retryable:true, source:'The Commoner Bitcoin ETF Tracker by TFTC'
    });
  }
});


// Fontes editoriais em português para o público brasileiro.
const newsFeeds = [
  // Fontes brasileiras: prioridade editorial em português.
  { id: 'livecoins', name: 'Livecoins', url: 'https://livecoins.com.br/feed/', language: 'pt-BR' },
  { id: 'guiadobitcoin', name: 'Guia do Bitcoin', url: 'https://guiadobitcoin.com.br/noticias/feed/', language: 'pt-BR' },
  { id: 'criptofacil', name: 'CriptoFácil', url: 'https://www.criptofacil.com/feed/', language: 'pt-BR' },
  // Fontes internacionais para ampliar cobertura e reduzir dependência de publishers locais.
  { id: 'cointelegraph', name: 'Cointelegraph', url: 'https://cointelegraph.com/rss', language: 'en' },
  { id: 'coindesk', name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/?outputType=xml', language: 'en' },
  { id: 'theblock', name: 'The Block', url: 'https://www.theblock.co/rss.xml', language: 'en' },
  { id: 'decrypt', name: 'Decrypt', url: 'https://decrypt.co/feed', language: 'en' },
  { id: 'cryptoslate', name: 'CryptoSlate', url: 'https://cryptoslate.com/feed/', language: 'en' },
  { id: 'bitcoincom', name: 'Bitcoin.com News', url: 'https://news.bitcoin.com/feed/', language: 'en' },
  { id: 'bitcoinmagazine', name: 'Bitcoin Magazine', url: 'https://bitcoinmagazine.com/feed', language: 'en' }
];
let newsCache = { fetchedAt: 0, items: [], sourceStatus: [] };
let newsPending = null;
function decodeXml(value) {
  return String(value || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}
function tagValue(xml, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i');
  const match = String(xml || '').match(re);
  return match ? decodeXml(match[1]) : '';
}
function sourceLanguage(source) {
  const feed = newsFeeds.find(item => item.name === source);
  return feed ? (feed.language || 'pt-BR') : 'pt-BR';
}
function parseRss(xml, source) {
  const blocks = String(xml || '').match(/<item[^>]*>[\s\S]*?<\/item>/gi) || [];
  return blocks.map(block => {
    const title = tagValue(block, 'title');
    const link = tagValue(block, 'link') || ((block.match(/<link[^>]*href=["']([^"']+)["']/i) || [])[1] || '');
    const published = tagValue(block, 'pubDate') || tagValue(block, 'published') || tagValue(block, 'updated');
    const description = tagValue(block, 'description') || tagValue(block, 'summary') || '';
    const timestamp = Date.parse(published);
    if (!title || !/^https:\/\//i.test(link) || !Number.isFinite(timestamp)) return null;
    const text = (title + ' ' + description).toLowerCase();
    const category = /hack|hacke|exploit|stolen|stolen|breach|security|ataque|roubo|golpe|fraud/.test(text) ? 'SEGURANÇA'
      : /ethereum|\beth\b|solana|\bsol\b|xrp|altcoin|chainlink/.test(text) ? 'ALTCOINS'
      : /bitcoin|\bbtc\b|etf|halving/.test(text) ? 'BITCOIN'
      : 'MERCADO';
    return { title, description: description.slice(0, 360), url: link, publishedAt: new Date(timestamp).toISOString(), source, language: sourceLanguage(source), category };
  }).filter(Boolean);
}
async function fetchCryptoNews(force = false) {
  const now = Date.now();
  if (!force && newsCache.items.length && now - newsCache.fetchedAt < 5 * 60 * 1000) {
    return { ...newsCache, cache: 'fresh' };
  }
  if (newsPending) return newsPending;
  newsPending = (async () => {
    const results = await Promise.all(newsFeeds.map(async feed => {
      const checkedAt = new Date().toISOString();
      const startedAt = Date.now();
      try {
        const response = await fetch(feed.url, {
          headers: { accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8', 'user-agent': 'CriptoManiaFun-NewsBot/1.0' },
          signal: AbortSignal.timeout(9000)
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const xml = await response.text();
        const items = parseRss(xml, feed.name);
        if (!items.length) throw new Error('Feed sem notícias válidas');
        return { source: feed.name, language: feed.language || 'pt-BR', ok: true, count: items.length, newestAt: items[0].publishedAt, checkedAt, durationMs: Date.now() - startedAt, items };
      } catch (error) {
        return { source: feed.name, language: feed.language || 'pt-BR', ok: false, count: 0, newestAt: null, checkedAt, durationMs: Date.now() - startedAt, error: String(error.message || error) };
      }
    }));
    const merged = results.flatMap(result => result.items || [])
      .sort((a,b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
    // Deduplicação editorial conservadora: só agrupa manchetes muito semelhantes,
    // publicadas em janela curta. Mantém a matéria mais recente e os créditos das fontes.
    const editorialStopWords = new Set(['para','com','sobre','como','mais','menos','após','antes','entre','pela','pelo','uma','umas','uns','dos','das','que','por','the','and','for','from','this','that','with','bitcoin','btc','criptomoeda','criptomoedas']);
    function editorialTokens(value) {
      return new Set(String(value || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\\s+/)
        .filter(word => word.length > 2 && !editorialStopWords.has(word)));
    }
    function titleSimilarity(a, b) {
      const aa = editorialTokens(a), bb = editorialTokens(b);
      if (aa.size < 3 || bb.size < 3) return 0;
      let intersection = 0;
      aa.forEach(word => { if (bb.has(word)) intersection++; });
      return intersection / (aa.size + bb.size - intersection);
    }
    const unique = [];
    for (const item of merged) {
      const published = Date.parse(item.publishedAt);
      const match = unique.find(existing =>
        Math.abs(published - Date.parse(existing.publishedAt)) <= 36 * 60 * 60 * 1000 &&
        titleSimilarity(item.title, existing.title) >= 0.62
      );
      if (!match) {
        unique.push({ ...item, relatedSources: [item.source], coverageCount: 1, editorialHighlight: false });
      } else {
        if (!match.relatedSources.includes(item.source)) match.relatedSources.push(item.source);
        match.coverageCount = match.relatedSources.length;
        match.editorialHighlight = match.coverageCount >= 2;
        if (item.description && item.description.length > (match.description || '').length) {
          match.description = item.description;
        }
      }
    }
    unique.splice(36);
    const sourceStatus = results.map(({source,language,ok,count,newestAt,checkedAt,durationMs,error}) => ({ source, language, ok, count, newestAt: newestAt || null, checkedAt, durationMs, error: error || null }));
    if (unique.length) newsCache = { fetchedAt: Date.now(), items: unique, sourceStatus };
    if (!newsCache.items.length) throw new Error('Nenhuma fonte de notícias respondeu com conteúdo válido.');
    return { ...newsCache, cache: 'refreshed', stale: results.every(x => !x.ok), sourceStatus };
  })().finally(() => { newsPending = null; });
  return newsPending;
}
app.get('/api/crypto-news', async (req,res) => {
  try {
    const result = await fetchCryptoNews(String(req.query.refresh || '') === '1');
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=240').json({
      ok: true, updatedAt: new Date(result.fetchedAt).toISOString(),
      stale: Boolean(result.stale), items: result.items,
      sources: result.sourceStatus, cache: result.cache,
      health: { totalSources: newsFeeds.length, activeSources: result.sourceStatus.filter(x => x.ok).length, failedSources: result.sourceStatus.filter(x => !x.ok).length, itemCount: result.items.length, newestNewsAt: result.items[0]?.publishedAt || null, language: 'pt-BR' }
    });
  } catch (error) {
    console.error('Crypto news feed unavailable:', error.message);
    res.status(502).set('Cache-Control','no-store').json({
      ok: false, error: 'crypto_news_unavailable',
      message: 'As fontes de notícias estão temporariamente indisponíveis.',
      retryable: true, updatedAt: newsCache.fetchedAt ? new Date(newsCache.fetchedAt).toISOString() : null,
      stale: newsCache.items.length > 0, items: newsCache.items
    });
  }
});

app.get('/health', (_req,res) => {
  const radar = traderRadar.status();
  const pushRequirementsMissing = [];
  if (!publicKey || !privateKey || publicKey.startsWith('REPLACE_') || privateKey.startsWith('REPLACE_')) pushRequirementsMissing.push('VAPID_KEYS');
  if (!subjectConfigured) pushRequirementsMissing.push('VAPID_SUBJECT');
  if (!persistentStorageConfigured) pushRequirementsMissing.push('PERSISTENT_STORAGE');
  res.json({ ok: true, service: 'BTC Cycle Desk Push', pushReady, pushRequirementsMissing, persistentStorageConfigured, subscribers: subscriptions().length, pollingMinutes: Math.max(5, Number(process.env.POLL_MINUTES || 15)), officialMarketEngineIntegrated: false, officialSignalObserverIntegrated: true, officialMarketTimeframe: '3d', aiObserver: signalObserver.status(), legacyMarketEngineTimeframe: '1d', marketSignalAlertsEnabled: false, marketSignalAlertNote: 'Public market-signal endpoint is blocked until backend and dashboard use the same official 3-day engine.', persistentStorage: persistentStorageStatus(), pulseNotifications: pulseTransitionTracker.status(), traderRadar: { running: radar.running, source: radar.source, watchedWallets: radar.watchedWallets, connectedWallets: radar.connectedWallets, eventCount: radar.eventCount, rankedEligible: radar.rankedEligible, lastDiscoveryAt: radar.lastDiscoveryAt, lastError: radar.lastError } });
});
app.post('/api/ai/observer/snapshot', observerRateLimit, (req,res) => {
  const origin = req.get('origin') || '';
  const allowedOrigins = (process.env.ALLOWED_ORIGIN || 'https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com')
    .split(',').map(value => value.trim()).filter(Boolean);
  if (!origin || !allowedOrigins.includes(origin)) return res.status(403).json({ error: 'origin_not_allowed' });
  try { res.status(202).json(signalObserver.ingest(req.body || {})); }
  catch (error) { res.status(400).json({ error: 'invalid_observer_snapshot', message: error.message }); }
});
app.get('/api/ai/observer/status', (_req,res) => res.json(signalObserver.status()));
app.get('/api/ai/observer/audit/:symbol', (req,res) => {
  try { res.json(signalObserver.audit(req.params.symbol)); }
  catch (error) { res.status(400).json({ error: 'invalid_symbol', message: error.message }); }
});

const pulseAllowedOrigins = (process.env.PULSE_INGEST_ORIGINS || 'https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com,https://bitcoinci.com.br,https://www.bitcoinci.com.br')
  .split(',').map(value => value.trim()).filter(Boolean);
const { PulseTransitionTracker } = require('./pulse-transitions');
let pulseTransitionTracker;
const pulseRequestRate = new Map();
function pulseOriginGuard(req, res, next) {
  const origin = req.get('origin') || '';
  if (!pulseAllowedOrigins.includes(origin)) return res.status(403).json({ error: 'origin_not_allowed' });
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const previous = pulseRequestRate.get(key) || { start: now, count: 0 };
  if (now - previous.start > 60000) { previous.start = now; previous.count = 0; }
  previous.count++;
  pulseRequestRate.set(key, previous);
  if (previous.count > 30) return res.status(429).json({ error: 'rate_limited' });
  next();
}

app.get('/api/push/public-key', (_req,res) => { if (!pushReady) return res.status(503).json({ error: 'PUSH_NOT_READY', message: 'Configure valid VAPID credentials, a real VAPID subject, and persistent storage before enabling Web Push.' }); res.json({ publicKey }); });
app.post('/api/push/subscribe', async (req,res) => {
  // Never claim a device is registered when the server cannot actually deliver Web Push.
  if (!pushReady) return res.status(503).json({ error: 'push_not_ready', message: 'Configure valid VAPID credentials, a real VAPID subject, and persistent storage before enabling Web Push.' });
  const sub = req.body && req.body.subscription;
  if (!validSubscription(sub) || typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://')) return res.status(400).json({ error: 'invalid_subscription' });
  const all = subscriptions();
  const next = all.filter(x => x.endpoint !== sub.endpoint);
  next.push({ endpoint: sub.endpoint, expirationTime: sub.expirationTime || null, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  const persisted = await saveSubscriptions(next);
  if (!persisted) return res.status(503).json({ error: 'persistent_storage_write_failed', message: 'A inscrição foi gravada localmente, mas o armazenamento externo não confirmou a persistência.' });
  res.status(201).json({ ok: true, subscribers: next.length, pushReady: true, storage: 'Upstash Redis persistent storage' });
});

app.post('/api/push/pulse-state', pulseOriginGuard, async (req, res) => {
  try {
    const result = await pulseTransitionTracker.submit({
      state: req.body && req.body.state,
      origin: req.get('origin') || '',
      clientEventId: req.body && req.body.eventId
    });
    const status = result.status || 200;
    const { status: _status, ...payload } = result;
    res.status(status).json(payload);
  } catch (error) {
    console.error('BTC Pulse transition processing failed:', error.message);
    res.status(500).json({ ok: false, error: 'pulse_transition_failed' });
  }
});
app.get('/api/push/pulse-status', pulseOriginGuard, (_req, res) => res.json(pulseTransitionTracker.status()));

app.post('/api/push/unsubscribe', async (req,res) => {
  const endpoint = req.body && req.body.endpoint;
  if (!endpoint) return res.status(400).json({ error: 'endpoint_required' });
  const next = subscriptions().filter(x => x.endpoint !== endpoint); const persisted = await saveSubscriptions(next); if (!persisted) return res.status(503).json({ error: 'persistent_storage_write_failed' }); res.json({ ok: true, subscribers: next.length });
});
app.post('/api/admin/notify', requireAdmin, async (req,res) => {
  const { title, body, tag, url, eventType } = req.body || {};
  if (!title || !body) return res.status(400).json({ error: 'title_and_body_required' });
  const result = await sendPush({ title: String(title).slice(0,120), body: String(body).slice(0,500), tag: tag || `btc-${Date.now()}`, url: url || '/', eventType: eventType || 'manual' });
  res.json({ ok: true, ...result });
});
app.get('/api/market/signal', (_req,res) => res.status(503).json({ error: 'official_engine_not_integrated', message: 'O motor público do backend não está sincronizado com o motor oficial do dashboard. O endpoint de sinal foi bloqueado para impedir que uma heurística diária seja confundida com o sinal oficial de 3 dias.', officialEngineIntegrated: false, officialTimeframe: '3d', legacyEngineTimeframe: '1d', marketSignalAlertsEnabled: false }));
app.post('/api/admin/check-now', requireAdmin, async (_req,res) => { try { res.json(await monitorOnce()); } catch (e) { res.status(502).json({ error: 'monitor_failed', message: e.message }); } });
app.get('/api/trader-radar/panel.js', (_req,res) => { res.type('application/javascript').set('Cache-Control','no-store').sendFile(path.join(__dirname,'public','trader-radar-panel.js')); });
// Short server-side cache and request coalescing prevent mobile refreshes from
// firing duplicate upstream candle requests. Keep stale data only as an explicitly
// labelled fallback when Hyperliquid is temporarily unavailable.
const traderRadarCandleCache = new Map();
const traderRadarCandleRequests = new Map();
app.get('/api/trader-radar/candles', async (req,res) => {
  const allowed = new Set(['1m','5m','15m','1h','4h','1d']);
  const interval = allowed.has(String(req.query.interval)) ? String(req.query.interval) : '1m';
  const limit = Math.min(500, Math.max(20, Number(req.query.limit) || 120));
  const duration = ({'1m':60000,'5m':300000,'15m':900000,'1h':3600000,'4h':14400000,'1d':86400000})[interval];
  const key = interval + ':' + limit;
  const now = Date.now();
  const cached = traderRadarCandleCache.get(key);
  if (cached && now - cached.fetchedAt < 5000) {
    return res.set('Cache-Control','no-store').json({...cached.payload, cache:{state:'fresh',ageMs:now-cached.fetchedAt}});
  }
  try {
    let pending = traderRadarCandleRequests.get(key);
    if (!pending) {
      const endTime = now;
      pending = (async () => {
        const response = await fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: {'content-type':'application/json','accept':'application/json'},
          body: JSON.stringify({type:'candleSnapshot',req:{coin:'BTC',interval,startTime:endTime-limit*duration,endTime}}),
          signal: AbortSignal.timeout(8000)
        });
        if (!response.ok) throw new Error('Hyperliquid HTTP ' + response.status);
        const candles = await response.json();
        if (!Array.isArray(candles) || candles.some(c => !c || !Number.isFinite(Number(c.t)) || !Number.isFinite(Number(c.c)))) {
          throw new Error('Resposta de candles inválida');
        }
        const payload = {source:'Hyperliquid BTC candles',interval,candles};
        traderRadarCandleCache.set(key,{fetchedAt:Date.now(),payload});
        return payload;
      })();
      traderRadarCandleRequests.set(key,pending);
    }
    const payload = await pending;
    res.set('Cache-Control','no-store').json({...payload,cache:{state:'refreshed',ageMs:0}});
  } catch (e) {
    const fallback = traderRadarCandleCache.get(key);
    if (fallback) {
      return res.set('Cache-Control','no-store').json({...fallback.payload,cache:{state:'stale-fallback',ageMs:Date.now()-fallback.fetchedAt,error:String(e.message||e)}});
    }
    res.status(502).json({error:'hyperliquid_candles_unavailable',message:String(e.message||e),retryable:true});
  } finally {
    traderRadarCandleRequests.delete(key);
  }
});

// Snapshot of currently open BTC positions for monitored public Hyperliquid wallets.
// This is deliberately limited to the Trader Radar's tracked wallets, not every Hyperliquid account.
let hyperliquidOpenPositionsCache = { updatedAt: 0, positions: [], error: null };
let hyperliquidOpenPositionsPromise = null;
async function refreshHyperliquidOpenPositions(force = false) {
  const now = Date.now();
  if (!force && now - hyperliquidOpenPositionsCache.updatedAt < 5000) return hyperliquidOpenPositionsCache;
  if (hyperliquidOpenPositionsPromise) return hyperliquidOpenPositionsPromise;
  hyperliquidOpenPositionsPromise = (async () => {
    const wallets = [...traderRadar.wallets.values()].filter(w => /^0x[a-f0-9]{40}$/i.test(String(w.address || ''))).sort((a,b) => (Number(b.accountValue) || 0) - (Number(a.accountValue) || 0)).slice(0, 50);
    const results = [];
    // Use bounded concurrency to reduce total refresh latency without flooding Hyperliquid.
    // Each wallet remains isolated: one timeout must not cancel or delay successful peers.
    for (let offset = 0; offset < wallets.length; offset += 20) {
      const batch = wallets.slice(offset, offset + 20);
      results.push(...await Promise.all(batch.map(async wallet => {
      try {
        const response = await fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: {'content-type':'application/json','accept':'application/json'},
          body: JSON.stringify({type:'clearinghouseState',user:wallet.address}),
          signal: AbortSignal.timeout(7000)
        });
        if (!response.ok) throw new Error('Hyperliquid HTTP ' + response.status);
        const state = await response.json();
        const assetPositions = Array.isArray(state.assetPositions) ? state.assetPositions : [];
        return assetPositions.map(item => {
          const p = item && item.position;
          if (!p || String(p.coin).toUpperCase() !== 'BTC') return null;
          const signedSize = Number(p.szi), entryPrice = Number(p.entryPx);
          const notional = Math.abs(Number(p.positionValue)) || Math.abs(signedSize) * entryPrice;
          if (!Number.isFinite(signedSize) || Math.abs(signedSize) < 1e-10 || !Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(notional) || notional <= 0) return null;
          const direction = signedSize > 0 ? 'LONG' : 'SHORT';
          const activeCycle = traderRadar.closeCycles && traderRadar.closeCycles[String(wallet.address).toLowerCase()];
          const cycleDirection = activeCycle && String(activeCycle.direction || '').toUpperCase();
          const entryTime = activeCycle && cycleDirection === direction && activeCycle.openedAt ? Date.parse(activeCycle.openedAt) : null;
          return {
            wallet: wallet.address,
            trader: wallet.displayName || wallet.address.slice(0,6) + '…' + wallet.address.slice(-4),
            symbol: 'BTC',
            direction,
            size: Math.abs(signedSize),
            entryPrice,
            notionalUsd: notional,
            unrealizedPnl: p.unrealizedPnl !== null && p.unrealizedPnl !== undefined && p.unrealizedPnl !== '' && Number.isFinite(Number(p.unrealizedPnl)) ? Number(p.unrealizedPnl) : null,
            leverage: p.leverage && Number.isFinite(Number(p.leverage.value)) ? Number(p.leverage.value) : null,
            entryTime: Number.isFinite(entryTime) && entryTime > 0 ? entryTime : null,
            entryTimeSource: Number.isFinite(entryTime) && entryTime > 0 ? 'active observed trade cycle' : 'not available with confidence; entry fill not linked to active cycle',
            source: 'Hyperliquid clearinghouseState',
            observedAt: now
          };
        }).filter(Boolean);
      } catch (error) {
        return { __error: error.message };
      }
      })));
    }
    const flatResults = results.flat();
    const failures = flatResults.filter(x => x && x.__error);
    const successfulWallets = Math.max(0, wallets.length - failures.length);
    const allPositions = flatResults.filter(x => x && !x.__error).sort((a,b) => b.notionalUsd - a.notionalUsd);
    // If every upstream wallet query failed, preserve the last good snapshot.
    // An outage must never be rendered as "no open positions".
    if (wallets.length > 0 && failures.length === wallets.length) {
      hyperliquidOpenPositionsCache = {
        ...hyperliquidOpenPositionsCache,
        stale: true,
        error: failures[0]?.__error || 'Todas as consultas de carteiras falharam',
        partial: false,
        failedWallets: failures.length,
        successfulWallets: 0,
        monitoredWallets: wallets.length,
        lastAttemptAt: new Date(now).toISOString(),
        source: 'Hyperliquid public clearinghouseState · último snapshot válido preservado'
      };
      return hyperliquidOpenPositionsCache;
    }
    hyperliquidOpenPositionsCache = {
      updatedAt: now,
      positions: allPositions.slice(0,5),
      allPositions,
      stale: false,
      error: failures.length ? failures[0].__error : null,
      partial: failures.length > 0,
      failedWallets: failures.length,
      successfulWallets,
      monitoredWallets: wallets.length,
      lastAttemptAt: new Date(now).toISOString(),
      source: 'Hyperliquid public clearinghouseState · monitored Trader Radar wallets'
    };
    return hyperliquidOpenPositionsCache;
  })().finally(() => { hyperliquidOpenPositionsPromise = null; });
  return hyperliquidOpenPositionsPromise;
}
app.get('/api/trader-radar/open-positions', async (req,res) => {
  try {
    const snapshot = await refreshHyperliquidOpenPositions(String(req.query.refresh || '') === '1');
    res.set('Cache-Control','no-store').json({ ok: true, ...snapshot, positions: snapshot.positions || [], allPositions: snapshot.allPositions || snapshot.positions || [], note: 'Top 5 by current BTC notional among monitored wallets only; not a scan of all Hyperliquid accounts.' });
  } catch (error) {
    res.status(502).json({ ok: false, error: 'hyperliquid_open_positions_unavailable', message: error.message, positions: [] });
  }
});

app.get('/api/trader-radar/status', (_req,res) => res.json(traderRadar.status()));
app.get('/api/trader-radar/events', (req,res) => { const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50)); const timestampOf = ev => { if (!ev) return NaN; const value = ev.timestamp ?? ev.executedAt ?? ev.time; const numeric = typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) ? Number(value) : Date.parse(String(value || '')); return Number.isFinite(numeric) && numeric > 0 ? (numeric < 1e12 ? numeric * 1000 : numeric) : NaN; }; const validEvents = traderRadar.events.filter(ev => Number.isFinite(timestampOf(ev)) && timestampOf(ev) > 0).sort((a,b) => timestampOf(b) - timestampOf(a)); const events = validEvents.slice(0,limit); res.set('Cache-Control','no-store').json({ events, count: events.length, totalStored: traderRadar.events.length, latestEventAt: events.length ? new Date(timestampOf(events[0])).toISOString() : null, oldestReturnedEventAt: events.length ? new Date(timestampOf(events[events.length-1])).toISOString() : null, note: 'Eventos observados ordenados por horário de execução decrescente; ausência de eventos recentes não significa posição zerada.' }); });
app.get('/api/trader-radar/wallets', (_req,res) => res.json({ wallets: [...traderRadar.wallets.values()] }));
app.get('/api/trader-radar/rankings', (_req,res) => { const traders = traderRadar.rankedTraders(); res.json({ traders, rankings: traders, criteria: { minimumClosedTrades: 20, minimumProfitFactor: 1.2, positiveRealizedPnl: true }, note: 'Ranking provisório baseado somente em fechamentos observados após o início do monitoramento; não representa o histórico completo da conta e ainda não normaliza drawdown/alavancagem.' }); });
app.post('/api/admin/trader-radar/wallets', requireAdmin, (req,res) => { try { res.status(201).json({ ok: true, wallet: traderRadar.addWallet(req.body && req.body.address, req.body || {}) }); } catch (e) { res.status(400).json({ error: 'invalid_wallet', message: e.message }); } });
app.delete('/api/admin/trader-radar/wallets/:address', requireAdmin, (req,res) => { if (!/^0x[a-fA-F0-9]{40}$/.test(req.params.address)) return res.status(400).json({ error: 'invalid_wallet' }); traderRadar.removeWallet(req.params.address); res.json({ ok: true }); });
app.post('/api/admin/trader-radar/discover', requireAdmin, async (_req,res) => { try { res.json({ ok: true, candidates: await traderRadar.discoverCandidates(), status: traderRadar.status() }); } catch (e) { res.status(502).json({ error: 'leaderboard_unavailable', message: e.message }); } });

const intervalMs = Math.max(5, Number(process.env.POLL_MINUTES || 15)) * 60 * 1000;
let monitorBusy = false;
async function safeMonitor() { if (monitorBusy) return; monitorBusy = true; try { await monitorOnce(); } catch (e) { console.error('Market monitor failed:', e.message); } finally { monitorBusy = false; } }
async function startServer() {
  const restore = await restoreFiles(DATA_DIR);
  persistentStorageConfigured = Boolean(restore.configured && restore.healthy);
  pushReady = Boolean(vapidCredentialsValid && persistentStorageConfigured);
  if (pushReady) webpush.setVapidDetails(subject, publicKey, privateKey);
  console.log('Durable storage restore:', JSON.stringify(restore));
  signalObserver = new SignalObserver({ dataDir: DATA_DIR, persistent: persistentStorageConfigured });
  pulseTransitionTracker = new PulseTransitionTracker({ dataDir: DATA_DIR, sendPush, allowedOrigins: pulseAllowedOrigins });
  traderRadar = new TraderRadar({ dataDir: DATA_DIR, sendPush, wallets: (process.env.TRADER_RADAR_WALLETS || '').split(',').map(s => s.trim()).filter(Boolean), WebSocketImpl: require('ws'), logger: console });
  app.listen(Number(process.env.PORT || 8080), () => {
    console.log(`BTC Cycle Desk Push listening on ${process.env.PORT || 8080}`);
    safeMonitor();
    setInterval(safeMonitor, intervalMs);
    traderRadar.start();
  });
}
startServer().catch(error => { console.error('Backend startup failed:', error); process.exitCode = 1; });
