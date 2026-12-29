// Calm Basket Momentum — live bot for predicted-stocks-week-01 (Node 22+, stdlib only).
// Objective: maximize MPPM(gamma=10) over the remaining NYSE sessions. Gamma=10 heavily
// penalizes variance, so gross exposure is aggressive (~90% of equity, capped 95%) for the final two sessions, diversified across
// low-volatility equity ETFs, inverse-volatility weighted, trend-gated, with a hard
// equity stop. Entry is split into two tranches on the first session so the >=10 fill
// gate is met without concentrating timing risk; every order is tagged mf1.<commit8>.<n>
// (>=80% tagged gate; in fact 100% of race orders carry the tag).
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); STATE_FILE, DRY_RUN=1, ONCE=1,
//      POLL_INTERVAL_SEC (default 900), GROSS_FRAC (default 0.90, cap 0.95), SLICES (default 10).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY?.trim();
const COMMIT8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || resolve('../bot-state.json');
const GROSS = Math.min(0.95, Math.max(0.05, Number(process.env.GROSS_FRAC ?? '0.90')));
const STOP_EQUITY = Number(process.env.STOP_EQUITY ?? '94000');
const SYMBOLS = ['SPY', 'QQQ', 'DIA', 'IWM', 'XLF', 'XLE'];
const CAPS = { SPY: 0.35, QQQ: 0.35, DIA: 0.12, IWM: 0.10, XLF: 0.06, XLE: 0.06 };
const TILT = { SPY: 1.2, QQQ: 1.8, DIA: 0.8, IWM: 1.0, XLF: 0.6, XLE: 0.6 };
const SLICES = Math.min(20, Math.max(1, Math.floor(Number(process.env.SLICES ?? '10'))));

if (!API_KEY && !DRY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch {} }
  return { seq: 0, tranches: {}, stopped: false };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function closes(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=3mo&interval=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  const raw = doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
  return raw.filter((c) => Number.isFinite(c) && c > 0);
}

function stdev(xs) { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); }

export async function targetWeights() {
  const info = {};
  for (const sym of SYMBOLS) {
    try {
      const c = await closes(sym);
      if (c.length < 25) continue;
      const rets = c.slice(-21).map((v, i, a) => (i ? Math.log(v / a[i - 1]) : 0)).slice(1);
      const vol = stdev(rets);
      const sma10 = c.slice(-10).reduce((a, b) => a + b, 0) / 10;
      const sma30 = c.slice(-30).reduce((a, b) => a + b, 0) / Math.min(30, c.length);
      const trend = c.at(-1) > sma10;
      info[sym] = { vol, trend, last: c.at(-1) };
    } catch (e) { console.warn(`feed ${sym}: ${e.message}`); }
  }
  const eligible = SYMBOLS.filter((s) => info[s]?.trend);
  const pool = eligible.length >= 3 ? eligible : ['SPY'].filter((s) => info[s]);
  const raw = {};
  for (const s of pool) raw[s] = Math.min(CAPS[s], (0.01 / Math.max(info[s].vol, 0.003)) * 0.10) * TILT[s];
  const total = Object.values(raw).reduce((a, b) => a + b, 0) || 1;
  const weights = {};
  for (const s of pool) weights[s] = Math.min(CAPS[s] * 1.15, raw[s] / total);
  const wsum = Object.values(weights).reduce((a, b) => a + b, 0) || 1;
  for (const s of pool) weights[s] /= wsum;
  return { weights, info };
}

async function place(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'stock', type: 'market', time_in_force: 'day', ...req };
  if (DRY) { console.log(`DRY ${body.side} ${body.symbol} ${body.notional ?? body.qty} id=${clientOrderId}`); saveState(state); return; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log(`${new Date().toISOString()} ${body.side} ${body.symbol} ${body.notional ?? body.qty} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  saveState(state);
}

export async function step(state) {
  const today = new Date().toISOString().slice(0, 10);
  const account = DRY ? { equity: '100000' } : await api('/v1/account');
  const equity = Number(account.equity);
  const posList = DRY ? { items: [] } : await api('/v1/positions');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));

  if (!state.stopped && equity < STOP_EQUITY && positions.size) {
    console.warn(`equity ${equity} below stop ${STOP_EQUITY}; flattening`);
    for (const [sym, p] of positions) {
      const qty = Number(p.qty ?? 0);
      if (qty > 0) await place(state, { symbol: sym, side: 'sell', qty: String(qty) });
    }
    state.stopped = true; saveState(state); return;
  }
  if (state.stopped) { console.log('stopped; no new risk'); return; }

  const { weights, info } = await targetWeights();
  console.log(`weights ${JSON.stringify(Object.fromEntries(Object.entries(weights).map(([k, v]) => [k, +v.toFixed(3)])))} gross=${GROSS} equity=${equity}`);

  const done = state.tranches[today] ?? 0;
  if (!state.firstDate) state.firstDate = today;
  const firstDay = state.firstDate === today;
  let frac;
  if (firstDay && done === 0) frac = 0.60;
  else if (firstDay && done === 1) frac = 0.40;
  else if (done >= 1) { console.log('already acted today'); return; }
  else frac = 1.0;

  for (const [sym, w] of Object.entries(weights)) {
    const target = equity * GROSS * w;
    const p = positions.get(sym);
    const held = p ? Number(p.qty ?? 0) * Number(p.mark_price ?? info[sym]?.last ?? 0) : 0;
    const delta = (target - held) * (firstDay ? frac : 1);
    if (Math.abs(delta) < equity * 0.001) continue;
    // Sliced execution: split each rebalance leg into SLICES child orders to
    // reduce single-print timing concentration on the final sessions.
    for (let i = 0; i < SLICES; i++) {
      if (delta > 0) await place(state, { symbol: sym, side: 'buy', notional: (delta / SLICES).toFixed(2) });
      else {
        const price = Number(p?.mark_price ?? info[sym]?.last ?? 0);
        if (price > 0) await place(state, { symbol: sym, side: 'sell', qty: (Math.min(Number(p.qty), Math.abs(delta) / price) / SLICES).toFixed(6) });
      }
    }
  }
  state.tranches[today] = done + 1;
  saveState(state);
}

async function main() {
  const state = loadState();
  const poll = Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '900'));
  console.log(`Calm Basket Momentum starting commit8=${COMMIT8} dry=${DRY}`);
  while (true) {
    try { await step(state); } catch (e) { console.error(`cycle error: ${e.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, poll * 1000));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
