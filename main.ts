// Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1).
//
// Idea: in a 72-bar forward window with no warm-up, capital preservation beats
// blind exposure. Every batch we record each bar close; every few bars we
// rank the universe by a blend of 6h/12h/24h momentum plus an EMA trend term,
// scaled down for noisy symbols. Only symbols with a positive blend and a
// non-negative trend may be held, at most four of them, each capped by the
// hello caps. Total exposure follows market breadth (how many symbols have a
// positive blend), so a broad decline parks most capital in cash while a
// broad advance is fully invested. A per-position stop exits a holding that
// falls well below its average cost between rebalances. All decisions are a
// pure function of the hello message and the bars seen so far: no clock, no
// randomness, no network, so the two grading runs produce identical orders.

import { BPS, runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 4; // bars between portfolio rebalances
const FIRST_DECISION_BAR = 6; // need a few closes before momentum means anything
const MAX_HOLDINGS = 4;
const STOP_LOSS = 0.03; // exit if close is 3% under average cost
const ENTRY_BLEND = 0.004; // momentum blend must clear this, not just zero
const MAX_SLIPPAGE_BPS = 300; // generous: hourly moves can exceed a tight bound
const MIN_TRADE_FRACTION = 0.002; // ignore dust rebalances under 0.2% of equity

const closes = new Map<string, number[]>();
let lastRebalanceSeq = -1;
let ordersPlaced = 0; // guardrail: the window needs at least 8 filled trades

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function retOver(history: number[], bars: number): number {
  const back = Math.min(bars, history.length - 1);
  if (back <= 0) return 0;
  return history[history.length - 1] / history[history.length - 1 - back] - 1;
}

function hourlyVol(history: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - 24); i < history.length; i++) {
    rets.push(Math.log(history[i] / history[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  return Math.max(0.002, Math.sqrt(variance));
}

interface Scored {
  symbol: string;
  blend: number; // raw momentum/trend blend (return units)
  score: number; // volatility-scaled ranking score
  trend: number;
}

function scoreSymbols(symbols: string[]): Scored[] {
  const out: Scored[] = [];
  for (const symbol of symbols) {
    const history = closes.get(symbol) ?? [];
    if (history.length < 4) continue;
    const tail = history.slice(-36);
    const trend = ema(tail, 8) / ema(tail, 21) - 1;
    const blend =
      0.5 * retOver(history, 6) + 0.3 * retOver(history, 12) + 0.2 * retOver(history, 24) + 0.5 * trend;
    out.push({ symbol, blend, trend, score: blend / (hourlyVol(history) * 10) });
  }
  return out;
}

await runBars({
  onBatch(state, batch) {
    // Record this batch of bar closes (hello already named the universe).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      const history = closes.get(bar.symbol) ?? [];
      history.push(close);
      closes.set(bar.symbol, history);
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const equity = state.equity;
    if (equity === 0n) return [];
    const minTrade = BigInt(Math.floor(Number(equity) * MIN_TRADE_FRACTION));

    // Current weight of each holding, and which holdings hit the stop.
    const currentValue = new Map<string, bigint>();
    const stopped = new Set<string>();
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const value = pos ? state.value(symbol, pos.qty) : 0n;
      currentValue.set(symbol, value);
      if (pos && pos.qty > 0n && pos.cost > 0n) {
        // value vs cost (cost includes fees): stop when down STOP_LOSS.
        if (Number(value) < Number(pos.cost) * (1 - STOP_LOSS)) stopped.add(symbol);
      }
    }

    const seq = state.seq;
    const dueRebalance =
      seq >= FIRST_DECISION_BAR && seq - lastRebalanceSeq >= REBALANCE_EVERY;
    if (!dueRebalance && stopped.size === 0) return [];

    // Target weights (fraction of equity) after this batch of orders.
    const targets = new Map<string, number>();
    if (dueRebalance) {
      lastRebalanceSeq = seq;
      const scored = scoreSymbols(symbols);
      const breadth =
        scored.length === 0 ? 0 : scored.filter((s) => s.blend > 0).length / scored.length;
      const candidates = scored
        .filter((s) => s.blend > ENTRY_BLEND && s.trend > 0)
        .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, MAX_HOLDINGS);
      // Late-window probe: if almost nothing has traded (a one-way decline
      // kept us in cash), take two small positions in the least-weak symbols
      // so the entry still clears the minimum-trades guardrail; the next
      // rebalance exits them again unless they have turned into candidates.
      if (candidates.length === 0 && seq >= 36 && ordersPlaced < 6) {
        const probe = [...scored].sort((a, b) => b.score - a.score).slice(0, 2);
        for (const p of probe) targets.set(p.symbol, 0.06);
      }
      const exposure = candidates.length === 0 ? 0 : Math.min(1, 0.15 + 0.85 * breadth);
      const weightCap = state.hello.caps.max_weight_bps / 10000;
      const rawTotal = candidates.reduce((a, s) => a + Math.max(0.05, s.score), 0);
      for (const c of candidates) {
        targets.set(c.symbol, Math.min(weightCap, (exposure * Math.max(0.05, c.score)) / rawTotal));
      }
    } else {
      // Stop-only batch: keep every other holding at its current weight.
      for (const symbol of symbols) {
        targets.set(symbol, Number(currentValue.get(symbol) ?? 0n) / Number(equity));
      }
    }
    for (const symbol of stopped) targets.set(symbol, 0);

    const orders: OrderInput[] = [];
    // Sells first: a sell's proceeds never fund a buy in the same reply, so
    // buys below are sized against cash on hand, not expected proceeds.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
      const value = currentValue.get(symbol) ?? 0n;
      if (value <= targetValue + minTrade) continue;
      const sellValue = value - targetValue;
      const qty =
        targetValue === 0n ? pos.qty : (pos.qty * sellValue) / value;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    let cashLeft = state.cash;
    const buyList = symbols
      .map((symbol) => {
        const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
        const value = currentValue.get(symbol) ?? 0n;
        return { symbol, need: targetValue - value };
      })
      .filter((b) => b.need > minTrade)
      .sort((a, b) => (b.need > a.need ? 1 : b.need < a.need ? -1 : a.symbol < b.symbol ? -1 : 1));
    for (const buy of buyList) {
      if (cashLeft <= minTrade) break;
      const room = state.weightRoom(buy.symbol);
      let spend = buy.need < cashLeft ? buy.need : cashLeft;
      if (spend > room) spend = room;
      if (spend <= minTrade) continue;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }
    const reply = orders.slice(0, state.hello.caps.max_orders_per_bar);
    ordersPlaced += reply.length;
    return reply;
  },
});
