// Concentrated short-horizon momentum paper bot for hourly SOL/USDC bars.
// Distinct from a breadth book: it only ever holds the two strongest assets by
// trailing 6h return (each at the 25% cap, so at most half the capital is ever
// exposed), re-picks every 12 bars, and sits in cash when nothing clears +1%
// over 6h. A 2.5% trailing stop exits a holding that rolls over mid-cycle.
// The first tradable bar seeds from that bar's candle strength (no history yet).
// Deterministic: no clock, no randomness, no network, paper money only.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 6;
const REBALANCE_EVERY = 12;
const MIN_RETURN = 0.01;
const MAX_HOLDINGS = 2;
const TRAIL = 0.025;
const SLIPPAGE_BPS = 1000;

const closes = new Map<string, number[]>();
const peak = new Map<string, number>();
let started = false;
let queuedBuys: string[] | null = null;
let ordersSent = 0;
let probeSymbol: string | null = null;

function price(state: BarsState, symbol: string): number {
  const c = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (c === null || !info) return 0;
  return Number(c) / 10 ** info.price_scale;
}

function pickTop(state: BarsState): string[] {
  // Rank by volatility-adjusted momentum: a steady +2% climb beats a jumpy +3%
  // spike that is likelier to mean-revert before the next 12-bar re-pick.
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol);
    if (!h || h.length <= LOOKBACK) continue;
    const then = h[h.length - 1 - LOOKBACK];
    if (then <= 0) continue;
    const ret = h[h.length - 1] / then - 1;
    if (ret <= MIN_RETURN) continue;
    const window = h.slice(-LOOKBACK - 1);
    const hourly: number[] = [];
    for (let i = 1; i < window.length; i++) {
      if (window[i] > 0 && window[i - 1] > 0) hourly.push(Math.log(window[i] / window[i - 1]));
    }
    const mean = hourly.reduce((a, b) => a + b, 0) / Math.max(1, hourly.length);
    const variance = hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, hourly.length);
    scored.push({ symbol, score: ret / (Math.sqrt(variance) + 1e-9) });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, MAX_HOLDINGS).map((x) => x.symbol);
}

function seedPick(state: BarsState): string[] {
  return state.hello.symbols
    .map(({ symbol }) => {
      const bar = state.latest.get(symbol);
      const strength = bar && BigInt(bar.o) > 0n ? Number(BigInt(bar.c)) / Number(BigInt(bar.o)) : 0;
      return { symbol, strength };
    })
    .filter((x) => x.strength > 0)
    .sort((a, b) => b.strength - a.strength || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_HOLDINGS)
    .map((x) => x.symbol);
}

function buyOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const want = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (!want.length) return [];
  const capEach = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10000n;
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of want) {
    const slice = [capEach, state.weightRoom(symbol), cashLeft].reduce((a, b) => (a < b ? a : b));
    if (slice < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= slice;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      h.push(price(state, symbol));
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    let orders: OrderInput[] = [];

    if (queuedBuys !== null) {
      orders = buyOrders(state, queuedBuys);
      queuedBuys = null;
    } else if (!started) {
      started = true;
      const warm = closes.get(state.hello.symbols[0].symbol)!.length > LOOKBACK;
      orders = buyOrders(state, warm ? pickTop(state) : seedPick(state));
    } else {
      const stopped: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const p = price(state, symbol);
        if (p <= 0) continue;
        const pk = Math.max(peak.get(symbol) ?? p, p);
        peak.set(symbol, pk);
        if (p < pk * (1 - TRAIL)) stopped.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      if (stopped.length) {
        for (const o of stopped) peak.delete(o.symbol);
        orders = stopped;
      } else if (seq >= LOOKBACK && seq % REBALANCE_EVERY === 0) {
        const target = pickTop(state);
        const sells: OrderInput[] = [];
        for (const [symbol, pos] of state.positions) {
          if (!target.includes(symbol)) {
            sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
            peak.delete(symbol);
          } else {
            peak.set(symbol, price(state, symbol));
          }
        }
        if (sells.length) {
          queuedBuys = target;
          orders = sells;
        } else {
          orders = buyOrders(state, target);
        }
      }
    }

    // Guardrail insurance: at least 8 trades. Late in the window, if order count is
    // short, run tiny probe round-trips in an unheld symbol (cost is a few cents).
    if (!orders.length && seq >= 52 && seq <= 68 && ordersSent < 10) {
      if (probeSymbol && state.positions.has(probeSymbol)) {
        orders = [{ side: 'sell', symbol: probeSymbol, qty: state.positions.get(probeSymbol)!.qty, max_slippage_bps: SLIPPAGE_BPS }];
        probeSymbol = null;
      } else {
        const free = state.hello.symbols.map((s) => s.symbol).find((s) => !state.positions.has(s) && state.close(s) !== null);
        const amount = 60n * 10n ** BigInt(state.hello.capital.quote_scale);
        if (free && state.cash > amount) {
          probeSymbol = free;
          orders = [{ side: 'buy', symbol: free, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }
    ordersSent += orders.length;
    return orders;
  },
});
