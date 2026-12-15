'use strict';
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const { SignalObserver } = require('./signal-observer');
const { getAnalysis: getEtfFlowAnalysis } = require('./etf-flow');
const { persistFile, restoreFiles, status: persistentStorageStatus, isConfigured } = require('./durable-storage');
const { registerAsaasBillingRoutes } = require('./asaas-billing');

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
  const now=Date.now();
  if(supplyPressureCache.data.length&&now-supplyPressureCache.fetchedAt<24*60*60*1000)
    return res.set('Cache-Control','public, max-age=86400, stale-while-revalidate=86400').json({ok:true,...supplyPressureCache,stale:false,cache:'fresh'});
  if(supplyPressurePending){
    try{return res.set('Cache-Control','no-store').json(await supplyPressurePending);}
    catch(error){return res.status(502).json({ok:false,error:'supply_pressure_unavailable',details:String(error.message||error)});}
  }
  supplyPressurePending=(async()=>{
    const metricId='bitcoin-percent-supply-in-profit';
    const csvUrl='https://charts.explore21.com/data/'+metricId+'.csv';
    const response=await fetch(csvUrl,{
      headers:{accept:'text/csv','user-agent':'BTC-Cycle-Intelligence/1.0'},
      signal:AbortSignal.timeout(25000)
    });
    if(!response.ok)throw new Error('Explore21 CSV HTTP '+response.status);
    const csv=(await response.text()).replace(/^\uFEFF/,'').trim();
    const lines=csv.split(/\r?\n/);
    if(lines.length<1000)throw new Error('Explore21 CSV sem histórico suficiente ('+lines.length+' linhas)');
    const headers=lines[0].split(',').map(v=>v.trim().toLowerCase());
    const dateIndex=headers.indexOf('date');
    const profitIndex=headers.indexOf('percent_supply_in_profit');
    const priceIndex=headers.indexOf('btc_close_usd');
    if(dateIndex<0||profitIndex<0||priceIndex<0)
      throw new Error('Colunas CSV Explore21 inesperadas: '+headers.join(','));
    const rows=[];
    for(let i=1;i<lines.length;i++){
      const columns=lines[i].split(',');
      const date=String(columns[dateIndex]||'').trim();
      const profit=Number(columns[profitIndex]);
      const price=Number(columns[priceIndex]);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(profit)||profit<0||profit>100||!Number.isFinite(price)||price<=0)continue;
      rows.push({
        date,
        supplyInProfitPct:Number(profit.toFixed(4)),
        supplyInLossPct:Number((100-profit).toFixed(4)),
        btcCloseUsd:price
      });
    }
    rows.sort((a,b)=>a.date.localeCompare(b.date));
    if(rows.length<1000)throw new Error('Explore21 CSV com poucos registros válidos ('+rows.length+')');
    const latest=rows[rows.length-1];
    return {
      ok:true,
      fetchedAt:Date.now(),
      source:'Explore21',
      sourceMode:'CSV oficial',
      sourceUrl:'https://charts.explore21.com/bitcoin-percent-supply-in-profit',
      license:'CC-BY-4.0',
      attribution:'Data: Explore21 — https://charts.explore21.com/bitcoin-percent-supply-in-profit',
      methodology:'Supply in Loss = 100% − percent_supply_in_profit. A métrica pondera cada moeda pela quantidade e compara o último preço de movimentação com o fechamento diário.',
      latest,
      data:rows,
      cache:'refreshed',
      stale:false
    };
  })().then(result=>{
    supplyPressureCache={
      fetchedAt:result.fetchedAt,
      data:result.data,
      latest:result.latest,
      source:result.source,
      sourceMode:result.sourceMode,
      sourceUrl:result.sourceUrl,
      license:result.license,
      attribution:result.attribution,
      methodology:result.methodology
    };
    return result;
  }).finally(()=>{supplyPressurePending=null;});
  try{
    const result=await supplyPressurePending;
    res.set('Cache-Control','public, max-age=86400, stale-while-revalidate=86400').json(result);
  }catch(error){
    console.error('BTC Supply Pressure feed unavailable:',error.message);
    if(supplyPressureCache.data.length)
      return res.set('Cache-Control','no-store').json({ok:true,...supplyPressureCache,stale:true,cache:'stale',warning:'Fonte atual indisponível; último histórico validado preservado.'});
    res.status(502).set('Cache-Control','no-store').json({
      ok:false,
      error:'supply_pressure_unavailable',
      message:'Não foi possível validar a série Supply in Loss.',
      details:String(error.message||error)
    });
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
  const pushRequirementsMissing = [];
  if (!publicKey || !privateKey || publicKey.startsWith('REPLACE_') || privateKey.startsWith('REPLACE_')) pushRequirementsMissing.push('VAPID_KEYS');
  if (!subjectConfigured) pushRequirementsMissing.push('VAPID_SUBJECT');
  if (!persistentStorageConfigured) pushRequirementsMissing.push('PERSISTENT_STORAGE');
  res.json({ ok: true, service: 'BTC Cycle Desk Push', pushReady, pushRequirementsMissing, persistentStorageConfigured, subscribers: subscriptions().length, pollingMinutes: Math.max(5, Number(process.env.POLL_MINUTES || 15)), officialMarketEngineIntegrated: false, officialSignalObserverIntegrated: true, officialMarketTimeframe: '3d', aiObserver: signalObserver.status(), legacyMarketEngineTimeframe: '1d', marketSignalAlertsEnabled: false, marketSignalAlertNote: 'Public market-signal endpoint is blocked until backend and dashboard use the same official 3-day engine.', persistentStorage: persistentStorageStatus(), pulseNotifications: pulseTransitionTracker.status() });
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
const intervalMs = Math.max(5, Number(process.env.POLL_MINUTES || 15)) * 60 * 1000;
let monitorBusy = false;
async function safeMonitor() { if (monitorBusy) return; monitorBusy = true; try { await monitorOnce(); } catch (e) { console.error('Market monitor failed:', e.message); } finally { monitorBusy = false; } }
async function startServer() {
  const restore = await restoreFiles(DATA_DIR);
  persistentStorageConfigured = Boolean(restore.configured && restore.healthy);
  pushReady = Boolean(vapidCredentialsValid && persistentStorageConfigured);
  if (pushReady) webpush.setVapidDetails(subject, publicKey, privateKey);
  console.log('Durable storage restore:', JSON.stringify(restore));
  // Temporary, privacy-minimized billing diagnostic for the explicitly requested account.
  try {
    const billingOrders = readJson(path.join(DATA_DIR, 'billing-orders.json'), []);
    const billingEvents = readJson(path.join(DATA_DIR, 'billing-events.json'), []);
    const targetEmail = 'thaispavanello@hotmail.com';
    const matchedOrders = billingOrders.filter(item => String(item.email || '').trim().toLowerCase() === targetEmail);
    const matchedIds = new Set(matchedOrders.map(item => item.orderId).filter(Boolean));
    const safeOrders = matchedOrders.map(item => ({
      orderId: item.orderId || null,
      email: item.email || null,
      status: item.status || null,
      price: item.price ?? null,
      createdAt: item.createdAt || null,
      expiresAt: item.expiresAt || null,
      customerId: item.customerId || null,
      subscriptionId: item.subscriptionId || null,
      paymentId: item.paymentId || null,
      memberId: item.memberId || null,
      provisioningStatus: item.provisioningStatus || null,
      trialEndsAt: item.trialEndsAt || null,
      paidAt: item.paidAt || null,
      accessReviewRequired: item.accessReviewRequired === true
    }));
    const safeEvents = billingEvents.filter(item => matchedIds.has(item.orderId)).map(item => ({
      orderId: item.orderId || null,
      event: item.event || item.eventType || null,
      createdAt: item.createdAt || null,
      processedAt: item.processedAt || null,
      status: item.status || null
    }));
    console.log('BILLING_DIAGNOSTIC_THais:', JSON.stringify({ orderCount: safeOrders.length, orders: safeOrders, events: safeEvents }));
  } catch (diagnosticError) {
    console.error('BILLING_DIAGNOSTIC_FAILED:', String(diagnosticError && diagnosticError.message || diagnosticError));
  }
  signalObserver = new SignalObserver({ dataDir: DATA_DIR, persistent: persistentStorageConfigured });
  pulseTransitionTracker = new PulseTransitionTracker({ dataDir: DATA_DIR, sendPush, allowedOrigins: pulseAllowedOrigins });
  registerAsaasBillingRoutes(app, { dataDir: DATA_DIR, persistFile, requireAdmin, storageStatus: persistentStorageStatus, logger: console });
  app.listen(Number(process.env.PORT || 8080), () => {
    console.log(`BTC Cycle Desk Push listening on ${process.env.PORT || 8080}`);
    safeMonitor();
    if (process.env.BILLING_RECONCILE_ON_START === 'true') {
      setTimeout(async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${Number(process.env.PORT || 8080)}/api/admin/billing/reconcile`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + adminSecret },
            body: JSON.stringify({
              email: 'thaispavanello@hotmail.com',
              orderId: '2c6c778d-8fa5-40e2-a793-706bea9eb717',
              subscriptionId: 'sub_p03gn9h32lmabg3w'
            }),
            signal: AbortSignal.timeout(30000)
          });
          const result = await response.json().catch(() => ({}));
          console.log('BILLING_RECONCILE_RESULT:', JSON.stringify({
            httpStatus: response.status,
            ok: result.ok === true,
            reconciled: result.reconciled === true,
            orderId: result.orderId || null,
            accessMode: result.accessMode || null,
            subscriptionStatus: result.subscriptionStatus || null,
            paymentStatus: result.paymentStatus || null,
            stage: result.stage || null,
            subscriptionDiagnostics: result.subscriptionDiagnostics || null,
            message: result.message || null,
            error: result.error || null
          }));
        } catch (error) {
          console.error('BILLING_RECONCILE_FAILED:', String(error && error.message || error));
        }
      }, 3000);
    }
    setInterval(safeMonitor, intervalMs);
  });
}
startServer().catch(error => { console.error('Backend startup failed:', error); process.exitCode = 1; });
