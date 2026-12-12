// Sharpest-sprint paper bot: selective early momentum on pump.fun bonding curves.
//
// Idea: most new curves die; a minority attract a broad, buy-heavy crowd in their
// first minutes and keep climbing for a while. This bot only joins a coin when
// several independent signs line up at once -- price rising over the last minute
// or two, buys dominating recent volume, many distinct buyers (not one wallet
// painting the tape), enough real SOL in the curve that the 1%-of-reserve order
// cap still allows a meaningful ticket -- and it leaves quickly when the crowd
// flips, the move stalls, or a trailing stop under the peak is hit. Position
// size is capped well under the cash pile, at most five coins are held, and a
// pace guard loosens the entry bar (with smaller tickets) if too few distinct
// coins have been round-tripped for the 20-coin guardrail. Fully deterministic:
// no clock, no randomness, no network; time comes from event timestamps/slots.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MAX_TICKET = 0.32 * SOL;      // largest single buy
const MIN_TICKET = 0.012 * SOL;     // just above the 0.01 SOL round-trip bar
const TAKE_PROFIT = 1.52;           // sell into a +52% mark
const STOP_LOSS = 0.865;            // cut at -13.5%
const TRAIL_ARM = 1.30;             // trailing stop arms at +30%
const TRAIL_GIVEBACK = 0.885;       // ...and exits 11.5% under the peak mark
const STALE_SEC = 780;              // 13 min without progress -> leave
const HARD_HOLD_SEC = 2400;         // never hold longer than 40 min
const COOLDOWN_SEC = 420;           // per-coin pause after an exit
const MAX_ENTRIES_PER_COIN = 2;

interface TradeTick { t: number; buy: boolean; sol: number; user: string }
interface PriceTick { t: number; p: number }
interface Coin {
  born: number;            // first event time (sec)
  firstPrice: number;
  peakPrice: number;
  ticks: TradeTick[];      // last ~3 minutes of trades
  prices: PriceTick[];     // sampled price history
  entries: number;
  lastExit: number;
  creator: string;
}
interface Held { since: number; peakRatio: number; sold: boolean }

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();  // distinct mints bought >= 0.01 SOL and sold
const boughtBig = new Set<string>();     // distinct mints bought >= 0.01 SOL
let startT = 0;
let nowT = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function coinFor(mint: string, t: number, p: number, creator: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { born: t, firstPrice: p, peakPrice: p, ticks: [], prices: [], entries: 0, lastExit: -1e9, creator };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats { buySol: number; sellSol: number; buyers: number; sellers: number; n: number; biggestBuyShare: number }
function windowStats(c: Coin, secs: number): WindowStats {
  const from = nowT - secs;
  let buySol = 0, sellSol = 0, n = 0, biggest = 0;
  const buyers = new Set<string>(); const sellers = new Set<string>();
  for (const tk of c.ticks) {
    if (tk.t < from) continue;
    n++;
    if (tk.buy) { buySol += tk.sol; buyers.add(tk.user); if (tk.sol > biggest) biggest = tk.sol; }
    else { sellSol += tk.sol; sellers.add(tk.user); }
  }
  return { buySol, sellSol, buyers: buyers.size, sellers: sellers.size, n,
           biggestBuyShare: buySol > 0 ? biggest / buySol : 1 };
}

// Exit rule, second pass: keep the decision in one named predicate so the
// batch loop only gathers inputs (mark ratio, peak, age, crowd flip) and the
// thresholds above stay the single place to tune. Order matters for reading,
// not for the result: profit first, then the hard cut, the trailing stop,
// a flipped crowd, staleness, and finally the absolute hold cap.
function shouldExit(ratio: number, peakRatio: number, ageSec: number, crowdFlipped: boolean): boolean {
  return (
    ratio >= TAKE_PROFIT ||
    ratio <= STOP_LOSS ||
    (peakRatio >= TRAIL_ARM && ratio <= peakRatio * TRAIL_GIVEBACK) ||
    crowdFlipped ||
    (ageSec >= STALE_SEC && ratio < 1.05) ||
    ageSec >= HARD_HOLD_SEC
  );
}

function priceAgo(c: Coin, secs: number): number {
  const target = nowT - secs;
  let best = 0;
  for (const pt of c.prices) { if (pt.t <= target) best = pt.p; else break; }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // ---- ingest events: build per-coin tape ----
    for (const e of batch.events) {
      const t = e.block_time ?? (e.event === 'TradeEvent' || e.event === 'CreateEvent' ? Number(e.timestamp) : nowT);
      if (t > nowT) nowT = t;
      if (startT === 0 && nowT > 0) startT = nowT;
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coinFor(e.mint, t, p, e.creator);
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const c = coinFor(e.mint, t, p, e.creator);
        if (c.firstPrice === 0) c.firstPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        c.ticks.push({ t, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        const last = c.prices[c.prices.length - 1];
        if (!last || t - last.t >= 5 || p > last.p * 1.05 || p < last.p * 0.95) c.prices.push({ t, p });
        touched.add(e.mint);
      }
    }
    if (nowT === 0) return orders;
    if (startT === 0) startT = nowT;

    // prune stale tape occasionally (bounded memory over a long window)
    if (batch.seq % 200 === 0) {
      for (const [mint, c] of coins) {
        c.ticks = c.ticks.filter((tk) => tk.t >= nowT - 240);
        c.prices = c.prices.filter((pt) => pt.t >= nowT - 900);
        if (!held.has(mint) && nowT - c.born > 5400 && c.ticks.length === 0) coins.delete(mint);
      }
    }

    // ---- fills: track held positions and round trips ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (!held.has(f.mint)) held.set(f.mint, { since: nowT, peakRatio: 1, sold: false });
        if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtBig.add(f.mint);
      } else {
        const h = held.get(f.mint);
        if (h) h.sold = true;
        if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
        const c = coins.get(f.mint);
        if (c) c.lastExit = nowT;
      }
    }
    for (const mint of [...held.keys()]) if (!state.positions.has(mint)) held.delete(mint);

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let orderRoom = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // ---- exits first: they free slots and cash for entries ----
    for (const [mint, pos] of state.positions) {
      if (orderRoom <= 0) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pos.token_amount === 0n) continue;
      const h = held.get(mint) ?? { since: nowT, peakRatio: 1, sold: false };
      held.set(mint, h);
      // estimated sell proceeds through the curve, before fees
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const gross = (vq * tokens) / (vt + tokens);
      const ratio = gross / Number(pos.cost_lamports); // ~0.9875 at entry after fees
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = nowT - h.since;
      const c = coins.get(mint);
      const w60 = c ? windowStats(c, 60) : null;
      const crowdFlipped = !!w60 && w60.sellSol > 0.25 && w60.sellSol > w60.buySol * 1.6 && ratio < h.peakRatio * 0.94;
      const exit = shouldExit(ratio, h.peakRatio, age, crowdFlipped);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        orderRoom--; free -= tx; pendingMints.add(mint);
      }
    }

    // ---- entries: score touched coins, take the best that fit ----
    const elapsedH = Math.max(0, (nowT - startT) / 3600);
    // pace guard: need 20 distinct round trips; final window is 6h, dev is longer.
    // If behind a ~4.5-per-hour pace (the final window is 6h), relax the bar
    // and shrink tickets; if the projection still misses 20 distinct coins,
    // drop to a desperation bar so the guardrail is met with small tickets.
    const paceNeed = Math.min(20, elapsedH * 4.5);
    const done = roundTripped.size + held.size;
    const behind = done < paceNeed - 2;
    const desperate = elapsedH > 1.5 && done < 20 && (done / elapsedH) * 6 < 19;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

    interface Cand { mint: string; score: number; ticket: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      const c = coins.get(mint); const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      if (c.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (nowT - c.lastExit < COOLDOWN_SEC) continue;
      const age = nowT - c.born;
      if (age < 25 || age > (desperate ? 3600 : 1200)) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol < 1.3 || reserveSol > (desperate ? 45 : 18)) continue;
      const cap = Number(state.maxBuyLamports(mint));
      if (cap < MIN_TICKET) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || c.firstPrice <= 0) continue;
      if (p / c.firstPrice > 4) continue;              // already ran too far
      if (p < c.peakPrice * 0.9) continue;             // rolling over from the top
      const p90 = priceAgo(c, 90);
      const p240 = priceAgo(c, 240);
      const mom90 = p90 > 0 ? p / p90 - 1 : 0;
      const mom240 = p240 > 0 ? p / p240 - 1 : mom90;
      const w = windowStats(c, 120);
      const buyShare = w.buySol + w.sellSol > 0 ? w.buySol / (w.buySol + w.sellSol) : 0;
      const minMom = desperate ? 0.0 : behind ? 0.05 : 0.13;
      const minShare = desperate ? 0.5 : behind ? 0.60 : 0.70;
      const minBuyers = desperate ? 3 : behind ? 5 : 9;
      if (mom90 < minMom || mom90 > 1.6) continue;
      if (mom240 < -0.05) continue;
      if (buyShare < minShare) continue;
      if (w.buyers < minBuyers || w.n < 9) continue;
      if (w.buySol < (desperate ? 0.3 : behind ? 0.7 : 1.4)) continue;
      if (w.biggestBuyShare > 0.55) continue;          // one wallet painting it
      const score =
        Math.min(mom90, 0.8) * 2.2 + buyShare * 1.1 + Math.min(w.buyers, 25) * 0.045 +
        Math.min(w.buySol, 6) * 0.09 + Math.min(Math.max(mom240, 0), 1) * 0.5 -
        Math.max(0, reserveSol - 40) * 0.004;
      const ticket = Math.min(cap * 0.96, desperate ? 0.05 * SOL : behind ? 0.14 * SOL : MAX_TICKET,
                              (0.1 + Math.min(score, 3) * 0.07) * SOL);
      if (ticket < MIN_TICKET) continue;
      cands.push({ mint, score, ticket });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (slots <= 0 || orderRoom <= 0) break;
      const amount = BigInt(Math.floor(cand.ticket));
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 1100 });
      const c = coins.get(cand.mint); if (c) c.entries++;
      free -= amount + tx; slots--; orderRoom--;
    }
    return orders;
  },
});
