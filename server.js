import express from 'express';
import webpush from 'web-push';

const app = express();
const PORT = Number(process.env.PORT || 10000);
const SYMBOL = process.env.TWELVE_DATA_SYMBOL || 'XAU/USD';
const API_KEY = process.env.TWELVE_DATA_API_KEY;
const POLL_MS = Math.max(60_000, Number(process.env.MARKET_POLL_MS || 120_000));
const TIMEFRAMES = ['M1', 'M5', 'M15', 'H1', 'H4'];
const sentTelegram = new Set();
const subscriptions = new Map();
const latest = { price: null, timestamp: null, source: 'Twelve Data', timeframes: {}, signals: [], error: null };
const activeSignals = new Map();
const history = [];
let refreshing = false;
let lastFetch = 0;
let lastH4Fetch = 0;

app.use(express.json({ limit: '256kb' }));
app.use(express.static('public', { maxAge: 0 }));

const round = (n) => Number(Number(n).toFixed(3));
const avg = (values) => values.reduce((a, b) => a + b, 0) / values.length;
function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let value = avg(values.slice(0, period));
  for (const x of values.slice(period)) value = x * k + value * (1 - k);
  return value;
}
function rsi(values, period = 14) {
  if (values.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gains += d; else losses -= d;
  }
  let ag = gains / period, al = losses / period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    ag = (ag * (period - 1) + Math.max(0, d)) / period;
    al = (al * (period - 1) + Math.max(0, -d)) / period;
  }
  if (al === 0) return 100;
  return 100 - 100 / (1 + ag / al);
}
function atr(bars, period = 14) {
  if (bars.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], prev = bars[i - 1];
    trs.push(Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close)));
  }
  return avg(trs.slice(-period));
}
function resample(bars, minutes) {
  if (minutes === 1) return bars;
  const groups = new Map();
  for (const b of bars) {
    const ms = new Date(b.datetime).getTime();
    if (!Number.isFinite(ms)) continue;
    const key = Math.floor(ms / (minutes * 60_000)) * minutes * 60_000;
    const item = groups.get(key);
    if (!item) groups.set(key, { time: key, open: b.open, high: b.high, low: b.low, close: b.close });
    else { item.high = Math.max(item.high, b.high); item.low = Math.min(item.low, b.low); item.close = b.close; }
  }
  return [...groups.values()].sort((a, b) => a.time - b.time);
}
function timeframeMinutes(tf) { return ({ M1: 1, M5: 5, M15: 15, H1: 60, H4: 240 })[tf]; }
function analyze(tf, bars) {
  const closes = bars.map(b => b.close);
  const e9 = ema(closes, 9), e21 = ema(closes, 21), rv = rsi(closes), av = atr(bars);
  const last = bars.at(-1);
  if (!last || e9 == null || e21 == null || rv == null || av == null || av <= 0) return { timeframe: tf, bias: 'WAIT', reason: 'Waiting for enough candle data' };
  const bullish = last.close > e9 && e9 > e21 && rv >= 52 && rv <= 72;
  const bearish = last.close < e9 && e9 < e21 && rv <= 48 && rv >= 28;
  const bias = bullish ? 'BULLISH' : bearish ? 'BEARISH' : 'NEUTRAL';
  const gapStrength = Math.min(1, Math.abs(e9 - e21) / av);
  const rsiStrength = bias === 'BULLISH' ? Math.min(1, (rv - 50) / 18) : bias === 'BEARISH' ? Math.min(1, (50 - rv) / 18) : 0;
  const confidence = bias === 'NEUTRAL' ? 0 : Math.round(55 + 25 * gapStrength + 20 * Math.max(0, rsiStrength));
  return { timeframe: tf, bias, price: round(last.close), ema9: round(e9), ema21: round(e21), rsi: round(rv), atr: round(av), confidence: Math.min(95, confidence), candleTime: last.datetime || new Date(last.time).toISOString(), reason: bias === 'BULLISH' ? 'Price above EMA 9 and EMA 21; RSI confirms upward momentum.' : bias === 'BEARISH' ? 'Price below EMA 9 and EMA 21; RSI confirms downward momentum.' : 'Trend and momentum are not aligned; no trade.' };
}
function makeSignal(tf, analysis) {
  if (!['BULLISH', 'BEARISH'].includes(analysis.bias)) return null;
  const direction = analysis.bias === 'BULLISH' ? 'BUY' : 'SELL';
  const entry = latest.price ?? analysis.price;
  const risk = Math.max(analysis.atr * 1.2, entry * 0.0005);
  const sl = direction === 'BUY' ? entry - risk : entry + risk;
  const tps = [1, 2, 3].map(r => direction === 'BUY' ? entry + risk * r : entry - risk * r);
  const id = `${tf}-${direction}-${Date.now()}`;
  return { id, symbol: SYMBOL, timeframe: tf, direction, bias: analysis.bias, entry, sl: round(sl), tp1: round(tps[0]), tp2: round(tps[1]), tp3: round(tps[2]), rr: '1:3', atr: analysis.atr, confidence: analysis.confidence, tp1Estimate: Math.max(45, analysis.confidence - 5), tp2Estimate: Math.max(35, analysis.confidence - 15), tp3Estimate: Math.max(25, analysis.confidence - 25), status: 'ACTIVE', createdAt: new Date().toISOString(), reason: analysis.reason, source: latest.source };
}
async function sendTelegram(signal) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return;
  const key = `${signal.timeframe}:${signal.direction}:${Math.floor(Date.now() / 900000)}`;
  if (sentTelegram.has(key)) return;
  sentTelegram.add(key);
  const msg = [
    '🏆 Gold Sniper AI', `${signal.symbol} Signal`, `Timeframe: ${signal.timeframe}`,
    `Current Price: ${signal.entry}`, `Market Bias: ${signal.bias}`,
    `🎯 Trade: ${signal.direction}`, `Entry: ${signal.entry}`, `SL: ${signal.sl}`,
    `TP1: ${signal.tp1} — ~${signal.tp1Estimate}% heuristic estimate`,
    `TP2: ${signal.tp2} — ~${signal.tp2Estimate}% heuristic estimate`,
    `TP3: ${signal.tp3} — ~${signal.tp3Estimate}% heuristic estimate`,
    `R/R: ${signal.rr}`, 'Status: ACTIVE', `Analysis: ${signal.reason}`,
    'Percentages are heuristic estimates, not calibrated probabilities.'
  ].join('\n');
  try {
    await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: msg }), signal: AbortSignal.timeout(10000)
    });
  } catch (e) { console.error('Telegram send failed:', e.message); }
}
async function sendPush(signal) {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;
  try {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    const payload = JSON.stringify({ title: `Gold Sniper: ${signal.direction} ${signal.timeframe}`, body: `Entry ${signal.entry} | SL ${signal.sl} | TP3 ${signal.tp3}`, url: '/' });
    await Promise.all([...subscriptions.entries()].map(async ([key, sub]) => {
      try { await webpush.sendNotification(sub, payload); }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) subscriptions.delete(key); }
    }));
  } catch (e) { console.error('Push notification failed:', e.message); }
}
function updateSignalStatuses(price) {
  const events = [];
  for (const s of activeSignals.values()) {
    if (s.status === 'SL HIT' || s.status === 'TP3 HIT') continue;
    const old = s.status;
    if (s.direction === 'BUY') {
      if (price <= s.sl) s.status = 'SL HIT';
      else if (price >= s.tp3) s.status = 'TP3 HIT';
      else if (price >= s.tp2) s.status = 'TP2 HIT';
      else if (price >= s.tp1) s.status = 'TP1 HIT';
    } else {
      if (price >= s.sl) s.status = 'SL HIT';
      else if (price <= s.tp3) s.status = 'TP3 HIT';
      else if (price <= s.tp2) s.status = 'TP2 HIT';
      else if (price <= s.tp1) s.status = 'TP1 HIT';
    }
    if (s.status !== old) {
      s.updatedAt = new Date().toISOString();
      if (s.status === 'SL HIT' || s.status === 'TP3 HIT') s.closedAt = s.updatedAt;
      events.push({ signal: s, status: s.status });
    }
  }
  return events;
}
async function notifySignalUpdate(signal, status) {
  const title = `Gold Sniper ${signal.timeframe}: ${status}`;
  const body = `${signal.direction} ${SYMBOL} | Entry ${signal.entry} | Current status: ${status}`;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    try {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
      const payload = JSON.stringify({ title, body, url: '/' });
      await Promise.all([...subscriptions.entries()].map(async ([key, sub]) => {
        try { await webpush.sendNotification(sub, payload); }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) subscriptions.delete(key); }
      }));
    } catch (e) { console.error('Push status alert failed:', e.message); }
  }
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    try { await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: `${title}\n${body}` }), signal: AbortSignal.timeout(10000) }); }
    catch (e) { console.error('Telegram status alert failed:', e.message); }
  }
}
async function refreshMarket(force = false) {
  if (refreshing || !API_KEY) return;
  if (!force && Date.now() - lastFetch < POLL_MS) return;
  refreshing = true;
  try {
    const url = new URL('https://api.twelvedata.com/time_series');
    url.search = new URLSearchParams({ symbol: SYMBOL, interval: '1min', outputsize: '5000', order: 'ASC', timezone: 'UTC', apikey: API_KEY }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const data = await response.json();
    if (!response.ok || data.status === 'error' || !Array.isArray(data.values)) throw new Error(data.message || `Twelve Data HTTP ${response.status}`);
    const minuteBars = data.values.map(v => ({ datetime: v.datetime, open: Number(v.open), high: Number(v.high), low: Number(v.low), close: Number(v.close) })).filter(b => Object.values(b).every(v => typeof v === 'number' ? Number.isFinite(v) : !!v)).sort((a, b) => new Date(a.datetime) - new Date(b.datetime));
    if (minuteBars.length < 60) throw new Error('Not enough one-minute candles returned to calculate all timeframes.');
    const analyses = {};
    for (const tf of TIMEFRAMES.filter(x => x !== 'H4')) analyses[tf] = analyze(tf, resample(minuteBars, timeframeMinutes(tf)));
    // H4 needs more than 5,000 one-minute bars for a reliable EMA/RSI warm-up,
    // so fetch its native candles separately on a slower cadence.
    if (Date.now() - lastH4Fetch >= 30 * 60_000 || !latest.timeframes.H4) {
      const h4url = new URL('https://api.twelvedata.com/time_series');
      h4url.search = new URLSearchParams({ symbol: SYMBOL, interval: '4h', outputsize: '100', order: 'ASC', timezone: 'UTC', apikey: API_KEY }).toString();
      const h4res = await fetch(h4url, { signal: AbortSignal.timeout(20000) });
      const h4data = await h4res.json();
      if (!h4res.ok || h4data.status === 'error' || !Array.isArray(h4data.values)) throw new Error(h4data.message || `Twelve Data H4 HTTP ${h4res.status}`);
      const h4bars = h4data.values.map(v => ({ datetime: v.datetime, open: Number(v.open), high: Number(v.high), low: Number(v.low), close: Number(v.close) })).filter(b => [b.open,b.high,b.low,b.close].every(Number.isFinite)).sort((a,b) => new Date(a.datetime)-new Date(b.datetime));
      analyses.H4 = analyze('H4', h4bars);
      lastH4Fetch = Date.now();
    } else analyses.H4 = latest.timeframes.H4;
    latest.price = round(minuteBars.at(-1).close);
    latest.timestamp = minuteBars.at(-1).datetime;
    latest.timeframes = analyses;
    latest.error = null;
    const statusEvents = updateSignalStatuses(latest.price);
    for (const event of statusEvents) await notifySignalUpdate(event.signal, event.status);
    for (const tf of TIMEFRAMES) {
      const a = analyses[tf];
      if (!['BULLISH', 'BEARISH'].includes(a.bias)) continue;
      const previous = [...activeSignals.values()].find(s => s.timeframe === tf && s.status !== 'SL HIT' && s.status !== 'TP3 HIT');
      const sameDirection = previous && previous.direction === (a.bias === 'BULLISH' ? 'BUY' : 'SELL');
      const recentlyIssued = history.find(s => s.timeframe === tf && s.direction === (a.bias === 'BULLISH' ? 'BUY' : 'SELL') && Date.now() - new Date(s.createdAt).getTime() < 30 * 60_000);
      if (!sameDirection && !recentlyIssued) {
        const signal = makeSignal(tf, a);
        if (signal) {
          activeSignals.set(signal.id, signal); history.unshift(signal); history.splice(100);
          await Promise.all([sendTelegram(signal), sendPush(signal)]);
        }
      }
    }
    latest.signals = [...activeSignals.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    lastFetch = Date.now();
  } catch (e) {
    latest.error = e.message;
    console.error('Market refresh failed:', e.message);
  } finally { refreshing = false; }
}

app.get('/api/health', (_req, res) => res.json({ ok: true, configured: !!API_KEY, provider: latest.source, symbol: SYMBOL, lastUpdate: latest.timestamp, error: latest.error }));
app.get('/api/market', async (_req, res) => {
  await refreshMarket();
  res.json({ ...latest, signals: [...activeSignals.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)), history: history.slice(0, 100), configured: !!API_KEY, pollMs: POLL_MS });
});
app.post('/api/refresh', async (_req, res) => { await refreshMarket(true); res.json({ ...latest, signals: [...activeSignals.values()], history: history.slice(0, 100), configured: !!API_KEY }); });
app.get('/api/push/key', (_req, res) => res.json({ key: process.env.VAPID_PUBLIC_KEY || null }));
app.post('/api/push/subscribe', (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ error: 'Invalid push subscription.' });
  subscriptions.set(sub.endpoint, sub);
  res.json({ ok: true });
});
app.post('/api/push/unsubscribe', (req, res) => { const endpoint = req.body?.endpoint; if (endpoint) subscriptions.delete(endpoint); res.json({ ok: true }); });

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Gold Sniper AI listening on ${PORT}; data provider: Twelve Data; symbol: ${SYMBOL}`);
  if (!API_KEY) console.warn('TWELVE_DATA_API_KEY is not configured. Add it in Render Environment.');
  refreshMarket(true);
  setInterval(() => refreshMarket(), POLL_MS);
});
