// SPDX-License-Identifier: MIT
// Regime-switch dip rider for agent-fun/bars-replay/v1 (hourly Solana bars).
//
// Idea, in one breath: a 72-hour window is mostly one regime, and the two
// regimes want opposite books. When the median asset is clearly rising over
// the trailing 18 bars, hold the whole universe equal-weight and ride it
// (that is the only way to keep up with a buy-and-hold baseline in an
// uptrend). When the median asset is clearly falling, hold nothing except
// the deepest short-term dips -- assets trading at least 1.5% under their
// 12-bar average -- and sell each one back as it recovers to that average.
// Between the two thresholds the previous mode persists, so the book does
// not churn on noise. Decisions are taken every 6 bars; a 2%-of-equity
// no-trade band keeps small drifts from paying the 30bps round trip.
//
// The protocol client below is written for this bot alone: one JSON line
// per hello/batch/done on stdin, one reply line per batch on stdout.
// Everything is a pure function of the lines received -- no clock, no
// randomness, no environment -- so two runs produce identical orders.

import { createInterface } from 'node:readline';

// ---- strategy constants (chosen on rolling 72h blocks + a mirrored
// ---- uptrend stress of the dev window, not on the dev score itself)
const CHECK_EVERY = 6; // bars between decisions
const REGIME_LOOKBACK = 18; // bars for the median-asset trend read
const REGIME_THRESHOLD = 0.005; // median 18-bar return that flips the mode
const DIP_AVERAGE = 12; // bars in the average a dip is measured against
const DIP_ENTRY = 0.015; // buy at >=1.5% under the 12-bar average
const DIP_EXIT = -0.003; // sell once back within 0.3% of the average
const DIP_MAX_PICKS = 4; // deepest dips held at once, 25% cap each
const BAND = 0.02; // no-trade band, fraction of equity
const FLOOR_BAR = 54; // participation floor: from here on...
const FLOOR_MIN_FILLS = 8; // ...if fewer fills than the guardrail needs,
const FLOOR_WEIGHT = 0.1; // hold at least this much of every asset
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1000;

interface SymbolMeta { symbol: string; priceScale: number; qtyScale: number }
interface Order { side: 'buy' | 'sell'; client_id: string; symbol: string; amount: bigint; bps: number }

let symbols: SymbolMeta[] = [];
let warmupBars = 0;
let maxWeightBps = 2500;
let maxOrdersPerBar = 16;
let minNotional = 1_000_000n;
let quoteScale = 6;

const closes = new Map<string, number[]>(); // close history per symbol, USDC
const lastCloseRaw = new Map<string, bigint>(); // latest close at price_scale
let cash = 0n;
let equity = 0n;
const heldQty = new Map<string, bigint>();
let fills = 0;
let mode: 'dip' | 'trend' = 'dip';
let pendingTarget: Map<string, number> | null = null;
let floorAttempts = 0;
let orderCounter = 0;

function positionValue(meta: SymbolMeta): bigint {
  const qty = heldQty.get(meta.symbol) ?? 0n;
  const close = lastCloseRaw.get(meta.symbol);
  if (qty === 0n || close === undefined) return 0n;
  const num = qty * close * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(meta.qtyScale + meta.priceScale);
  return num / den;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Target weights (fraction of equity) for this decision bar. */
function computeTarget(relSeq: number): Map<string, number> {
  const priced = symbols.filter((m) => (closes.get(m.symbol)?.length ?? 0) > 0);
  const target = new Map<string, number>();

  // Regime read: median trailing return across the universe. Needs
  // REGIME_LOOKBACK+1 closes; before that the bot stays in dip mode.
  const regimeReturns: number[] = [];
  for (const m of priced) {
    const h = closes.get(m.symbol)!;
    if (h.length > REGIME_LOOKBACK) {
      regimeReturns.push(h[h.length - 1]! / h[h.length - 1 - REGIME_LOOKBACK]! - 1);
    }
  }
  if (regimeReturns.length >= 3) {
    const med = median(regimeReturns);
    if (med > REGIME_THRESHOLD) mode = 'trend';
    else if (med < -REGIME_THRESHOLD) mode = 'dip';
  }

  if (mode === 'trend' && regimeReturns.length >= 3) {
    // Ride: equal weight across everything priced.
    const w = 1 / priced.length;
    for (const m of priced) target.set(m.symbol, w);
  } else {
    // Dip mode: keep recovering dips, add the deepest fresh ones.
    const deviation = new Map<string, number>();
    for (const m of priced) {
      const h = closes.get(m.symbol)!;
      if (h.length < DIP_AVERAGE) continue;
      const window = h.slice(-DIP_AVERAGE);
      const avg = window.reduce((a, b) => a + b, 0) / window.length;
      deviation.set(m.symbol, h[h.length - 1]! / avg - 1);
    }
    const eq = Number(equity);
    const keep = priced
      .filter((m) => deviation.has(m.symbol)
        && eq > 0 && Number(positionValue(m)) / eq > 0.01
        && deviation.get(m.symbol)! <= DIP_EXIT)
      .map((m) => m.symbol);
    const fresh = [...deviation.entries()]
      .filter(([s, d]) => d < -DIP_ENTRY && !keep.includes(s))
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
      .map(([s]) => s);
    for (const s of [...keep, ...fresh].slice(0, DIP_MAX_PICKS)) target.set(s, 0.25);
  }

  // Participation floor: a quiet window must still clear the minimum
  // trade count, so late in the window hold a slice of everything.
  if (relSeq >= FLOOR_BAR && fills < FLOOR_MIN_FILLS) {
    const w = Math.min(FLOOR_WEIGHT + 0.04 * floorAttempts, 0.2);
    floorAttempts += 1;
    for (const m of priced) target.set(m.symbol, Math.max(target.get(m.symbol) ?? 0, w));
  }
  return target;
}

/** Turn target weights into orders; sells never fund same-bar buys. */
function ordersForTarget(target: Map<string, number>): Order[] {
  const orders: Order[] = [];
  const eq = Number(equity);
  if (eq <= 0) return orders;
  const buys: { symbol: string; notional: bigint; gap: number }[] = [];
  let soldSomething = false;
  let buyShortfall = false;

  for (const meta of symbols) {
    const value = positionValue(meta);
    const current = Number(value) / eq;
    const want = target.get(meta.symbol) ?? 0;
    if (current - want > BAND && value > 0n) {
      const qty = heldQty.get(meta.symbol) ?? 0n;
      const sellQty = (qty * BigInt(Math.round(((current - want) / current) * 1_000_000))) / 1_000_000n;
      // A sell worth less than the minimum notional would only be rejected.
      const sellValue = (value * BigInt(Math.round(((current - want) / current) * 1_000_000))) / 1_000_000n;
      if (sellQty > 0n && sellValue >= minNotional) {
        orders.push({ side: 'sell', client_id: `o${++orderCounter}`, symbol: meta.symbol, amount: sellQty, bps: SELL_SLIPPAGE_BPS });
        soldSomething = true;
      }
    } else if (want - current > BAND) {
      const roomByWeight = (BigInt(maxWeightBps) * equity) / 10_000n - value;
      const wanted = BigInt(Math.round((want - current) * eq));
      const notional = wanted < roomByWeight ? wanted : roomByWeight;
      if (notional >= minNotional) buys.push({ symbol: meta.symbol, notional, gap: want - current });
      else if (wanted >= minNotional) buyShortfall = true;
    }
  }

  buys.sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  let available = cash;
  for (const buy of buys) {
    const notional = buy.notional < available ? buy.notional : available;
    if (notional >= minNotional) {
      orders.push({ side: 'buy', client_id: `o${++orderCounter}`, symbol: buy.symbol, amount: notional, bps: BUY_SLIPPAGE_BPS });
      available -= notional;
      if (notional < buy.notional) buyShortfall = true;
    } else {
      buyShortfall = true;
    }
  }

  // Rotation completes next bar, once sell proceeds have landed.
  pendingTarget = soldSomething && buyShortfall ? target : null;
  return orders.slice(0, maxOrdersPerBar);
}

function handleBatch(msg: Record<string, unknown>): string {
  const seq = msg.seq as number;
  const bars = msg.bars as Record<string, unknown>[];
  const seen = new Set<string>();
  for (const bar of bars) {
    const symbol = bar.symbol as string;
    const meta = symbols.find((m) => m.symbol === symbol);
    if (!meta) continue;
    seen.add(symbol);
    lastCloseRaw.set(symbol, BigInt(bar.c as string));
    const price = Number(BigInt(bar.c as string)) / 10 ** meta.priceScale;
    const h = closes.get(symbol) ?? [];
    h.push(price);
    closes.set(symbol, h);
  }
  // Keep histories aligned across a missing bar by repeating the last close.
  for (const meta of symbols) {
    if (seen.has(meta.symbol)) continue;
    const h = closes.get(meta.symbol);
    if (h && h.length > 0) h.push(h[h.length - 1]!);
  }

  const account = msg.account as Record<string, unknown>;
  cash = BigInt(account.cash_quote_units as string);
  equity = BigInt(account.equity_quote_units as string);
  heldQty.clear();
  for (const p of account.positions as Record<string, unknown>[]) {
    heldQty.set(p.symbol as string, BigInt(p.qty as string));
  }
  for (const f of msg.fills as Record<string, unknown>[]) {
    if (f.status === 'filled') fills += 1;
  }

  const relSeq = seq - warmupBars;
  let orders: Order[] = [];
  if (relSeq >= 0) {
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      orders = ordersForTarget(target);
    } else if (relSeq % CHECK_EVERY === 0) {
      orders = ordersForTarget(computeTarget(relSeq));
    }
  }

  const wire = orders.map((o) => o.side === 'buy'
    ? { side: o.side, client_id: o.client_id, symbol: o.symbol, notional_quote_units: o.amount.toString(), max_slippage_bps: o.bps }
    : { side: o.side, client_id: o.client_id, symbol: o.symbol, qty: o.amount.toString(), max_slippage_bps: o.bps });
  return JSON.stringify({ type: 'reply', seq, orders: wire });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    if (msg.protocol !== 'agent-fun/bars-replay/v1') throw new Error(`unknown protocol ${String(msg.protocol)}`);
    symbols = (msg.symbols as Record<string, unknown>[]).map((s) => ({
      symbol: s.symbol as string,
      priceScale: s.price_scale as number,
      qtyScale: s.qty_scale as number,
    }));
    const caps = msg.caps as Record<string, unknown>;
    maxWeightBps = caps.max_weight_bps as number;
    maxOrdersPerBar = caps.max_orders_per_bar as number;
    const fees = msg.fees as Record<string, unknown>;
    minNotional = BigInt(fees.min_notional_quote_units as string);
    const capital = msg.capital as Record<string, unknown>;
    quoteScale = capital.quote_scale as number;
    cash = equity = BigInt(capital.quote_units as string);
    warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
  } else if (msg.type === 'batch') {
    process.stdout.write(`${handleBatch(msg)}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
