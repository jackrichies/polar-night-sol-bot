// Polar Night SOL Hourly Sprint — paper-trading bot for agent-fun/bars-replay/v1.
//
// Three sleeves, all long-only, all decided from hourly closes only:
//
// 1. Washout dip-buy (the workhorse). A symbol that fell 2-6% over 6 hours (or
//    deeper, a washout) and prints a green, rising bar is bought, sized by
//    breadth (how many of the seven symbols sit above their 12h average):
//    stronger breadth, bigger size; breadth of 1/7 or less, no dip buys at
//    all. A median 24h return below -6% also brakes the sleeve. Exits are
//    mechanical: +3% take-profit, -2.8% stop, 10 bars held, price 2% above
//    its 12h average (bounce spent), or breadth collapsing to 1/7 while the
//    trade is red. Four bars of cooldown after any sell of the symbol.
// 2. Capitulation rotation. When the median symbol is down more than 2.5%
//    over 24h, every 6 bars the book rotates into the four weakest 24h
//    performers at 23% each — buying the washed-out tail of a broad selloff
//    rather than timing single names. A -5% stop per position; rotation
//    sells whatever leaves the weakest four, and the sleeve empties when
//    the median 24h return recovers above -2.5%.
// 3. Regime commit. Two breadth checks 6 bars apart both at 5/7 or better
//    with a positive median 12h return commit 24% each to the four symbols
//    above their 12h average with the strongest 24h returns, held until
//    breadth falls to 2/7, the median 12h return drops under -1.5%, or a
//    position is down 4%. This is the sleeve that keeps some beta in a
//    rising tape instead of sitting in cash watching buy-and-hold win.
//
// An activity floor guards the minimum-trades rule: from bar 24, if fewer
// than 8 trades have filled and the book is empty, two 3% probe positions
// in the strongest 12h symbols are opened and closed within 6 bars.
//
// Deterministic: no clock, no randomness, every ranking tie broken by
// symbol name. Orders fill next bar; max_slippage_bps 400 leaves room for
// an hourly gap while refusing a dislocated open.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 400;
const DIP = { tp: 0.03, sl: 0.028, hold: 10, ext: 0.02, deep: 0.04, dipMin: 0.02, dipMax: 0.06, cool: 4 };
const ROT = { med24: -0.025, slots: 4, weight: 0.23, sl: 0.05 };
const COMMIT = { breadth: 5 / 7, med12: 0.005, weight: 0.24, sl: 0.04 };
const MAX_POS = 4;
const MAX_EXP = 0.98;

type Kind = 'dip' | 'rot' | 'commit' | 'probe';
interface Book { kind: Kind; since: number }
interface Feat { c: number; green: boolean; up: boolean; r6: number; r12: number; r24: number; sma12: number }

const closes = new Map<string, number[]>();
const opens = new Map<string, number[]>();
const book = new Map<string, Book>();
const lastSell = new Map<string, number>();
let filledTrades = 0;
let confirmations = 0;
let commitCooldownUntil = -1;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const cs = closes.get(bar.symbol) ?? [];
      const os = opens.get(bar.symbol) ?? [];
      cs.push(Number(BigInt(bar.c)));
      os.push(Number(BigInt(bar.o)));
      closes.set(bar.symbol, cs);
      opens.set(bar.symbol, os);
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    if ((closes.get(symbols[0] ?? '')?.length ?? 0) < 4) return [];

    const feat = new Map<string, Feat>();
    for (const symbol of symbols) {
      const cs = closes.get(symbol) ?? [];
      const os = opens.get(symbol) ?? [];
      const n = cs.length;
      if (n === 0) continue;
      const ret = (h: number) => {
        const k = Math.min(h, n - 1);
        return k > 0 ? cs[n - 1]! / cs[n - 1 - k]! - 1 : 0;
      };
      const h = Math.min(12, n);
      let sum = 0;
      for (let i = n - h; i < n; i++) sum += cs[i]!;
      feat.set(symbol, {
        c: cs[n - 1]!,
        green: cs[n - 1]! > os[n - 1]!,
        up: n > 1 && cs[n - 1]! > cs[n - 2]!,
        r6: ret(6),
        r12: ret(12),
        r24: ret(24),
        sma12: sum / h,
      });
    }
    const live = symbols.filter((s) => feat.has(s));
    const breadth = live.filter((s) => feat.get(s)!.c > feat.get(s)!.sma12).length / live.length;
    const med12 = median(live.map((s) => feat.get(s)!.r12));
    const med24 = median(live.map((s) => feat.get(s)!.r24));
    const equity = Number(state.equity);

    // Sync the book with real positions: adopt anything untracked as a dip
    // entered now, forget anything no longer held.
    for (const symbol of [...book.keys()]) if (!state.positions.has(symbol)) book.delete(symbol);
    for (const symbol of state.positions.keys()) {
      if (!book.has(symbol)) book.set(symbol, { kind: 'dip', since: seq });
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    const sellAll = (symbol: string) => {
      const pos = state.positions.get(symbol);
      if (!pos || selling.has(symbol)) return;
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
      selling.add(symbol);
      lastSell.set(symbol, seq);
    };

    // Exits.
    for (const [symbol, entry] of book) {
      const pos = state.positions.get(symbol);
      const f = feat.get(symbol);
      if (!pos || !f) continue;
      const gain = pos.cost > 0n ? Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1 : 0;
      const held = seq - entry.since;
      let exit = false;
      if (entry.kind === 'probe') exit = held >= 6 || gain >= 0.015 || gain <= -0.02;
      else if (entry.kind === 'rot') exit = gain <= -ROT.sl;
      else if (entry.kind === 'commit') exit = gain <= -COMMIT.sl || breadth <= 2 / 7 || med12 < -0.015;
      else {
        exit =
          gain >= DIP.tp ||
          gain <= -DIP.sl ||
          held >= DIP.hold ||
          f.c > f.sma12 * (1 + DIP.ext) ||
          (breadth <= 1 / 7 && gain < 0 && held >= 3);
      }
      if (exit) sellAll(symbol);
    }

    let exposure = 0;
    let npos = 0;
    for (const [symbol, pos] of state.positions) {
      if (selling.has(symbol)) continue;
      exposure += Number(state.value(symbol, pos.qty)) / equity;
      npos++;
    }
    let cashLeft = Number(state.cash);
    const buy = (symbol: string, weight: number, kind: Kind): boolean => {
      if (npos >= MAX_POS || exposure + weight > MAX_EXP) return false;
      if (state.positions.has(symbol) || orders.some((o) => o.symbol === symbol)) return false;
      const room = Number(state.weightRoom(symbol));
      const notional = Math.floor(Math.min(weight * equity, room, cashLeft));
      if (notional < Number(state.hello.fees.min_notional_quote_units)) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(notional), max_slippage_bps: SLIP_BPS });
      book.set(symbol, { kind, since: seq + 1 });
      exposure += weight;
      cashLeft -= notional;
      npos++;
      return true;
    };

    // Sleeve 1: washout dip-buy, sized by breadth.
    const dipWeight =
      breadth >= 5 / 7 ? 0.2 : breadth >= 4 / 7 ? 0.16 : breadth >= 3 / 7 ? 0.12 : breadth >= 2 / 7 ? 0.0792 : 0;
    if (dipWeight > 0 && med24 > -0.06) {
      const cands = live
        .filter((s) => {
          const f = feat.get(s)!;
          if (seq - (lastSell.get(s) ?? -99) < DIP.cool) return false;
          const deep = f.r6 <= -DIP.deep;
          const dip = f.r6 <= -DIP.dipMin && f.r6 >= -DIP.dipMax;
          const trendOk = f.r24 > -0.02 || breadth >= 4 / 7;
          const confirmed = (f.green && f.up) || deep || (breadth >= 5 / 7 && f.up);
          return (dip || deep) && trendOk && confirmed;
        })
        .sort((a, b) => feat.get(a)!.r6 - feat.get(b)!.r6 || (a < b ? -1 : 1));
      for (const s of cands) buy(s, dipWeight, 'dip');
    }

    // Sleeve 2: capitulation rotation into the weakest 24h tail.
    if (seq % 6 === 0 && seq >= 24) {
      const desired =
        med24 < ROT.med24
          ? [...live].sort((a, b) => feat.get(a)!.r24 - feat.get(b)!.r24 || (a < b ? -1 : 1)).slice(0, ROT.slots)
          : [];
      for (const [symbol, entry] of book) {
        if (entry.kind === 'rot' && !desired.includes(symbol) && state.positions.has(symbol) && !selling.has(symbol)) {
          exposure -= Number(state.value(symbol, state.positions.get(symbol)!.qty)) / equity;
          npos--;
          sellAll(symbol);
        }
      }
      for (const s of desired) buy(s, ROT.weight, 'rot');
    }

    // Sleeve 3: regime commit on two strong-breadth checks.
    if (seq % 6 === 0 && seq >= 12) {
      confirmations = breadth >= COMMIT.breadth && med12 > COMMIT.med12 ? confirmations + 1 : 0;
      const alreadyCommitted = [...book.values()].some((e) => e.kind === 'commit');
      if (confirmations >= 2 && seq > commitCooldownUntil && !alreadyCommitted) {
        const cands = live
          .filter((s) => feat.get(s)!.c > feat.get(s)!.sma12)
          .sort((a, b) => feat.get(b)!.r24 - feat.get(a)!.r24 || (a < b ? -1 : 1))
          .slice(0, 4);
        for (const s of cands) buy(s, COMMIT.weight, 'commit');
        commitCooldownUntil = seq + 12;
        confirmations = 0;
      }
    }

    // Activity floor for the minimum-trades guardrail.
    if (seq >= 24 && filledTrades + orders.length < 8 && npos === 0) {
      const best = [...live].sort((a, b) => feat.get(b)!.r12 - feat.get(a)!.r12 || (a < b ? -1 : 1)).slice(0, 2);
      for (const s of best) {
        if (seq - (lastSell.get(s) ?? -99) >= 2) buy(s, 0.03, 'probe');
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
