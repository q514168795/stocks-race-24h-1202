// SPDX-License-Identifier: MIT

import { type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import {
  EXPECTED_TOTAL_BARS,
  SYMBOLS,
  SymbolTracker,
  bpsOf,
  clampMaxImpactAmount,
  minBig,
} from './math_utils.ts';

interface SymScore {
  sym: string;
  price: number;
  erMix: number;
  ret30: number;
  ret60: number;
  t60: number;
  emaSlope: number;
  entryOk: boolean;
  score: number;
}

export class LiveRaceEngine {
  readonly #trackers = new Map<string, SymbolTracker>();
  readonly #entrySeq = new Map<string, number>();
  readonly #hwmPrice = new Map<string, number>();
  readonly #isScout = new Map<string, boolean>();
  readonly #scoutSeq = new Map<string, number>();
  readonly #pendingTag = new Map<string, 'probe' | 'pyramid' | 'scout'>();
  readonly #scales = new Map<string, number>();

  #peakEq = 1_000_000_000;
  #cooldownUntil = -1;
  #filledTrades = 0;

  constructor(state: BarsState) {
    this.#peakEq = Number(state.equity);
    for (const s of SYMBOLS) {
      this.#trackers.set(s, new SymbolTracker(s));
      this.#entrySeq.set(s, -1);
      this.#hwmPrice.set(s, 0);
      this.#isScout.set(s, false);
      this.#scoutSeq.set(s, -1);
      const spec = state.symbols.get(s);
      this.#scales.set(s, spec ? 10 ** spec.price_scale : 10_000_000);
    }
  }

  observe(state: BarsState, batch: Batch): Set<string> {
    const present = new Set<string>();
    const barBySym = new Map(batch.bars.map((b) => [b.symbol, b]));

    for (const f of batch.fills) {
      const tag = this.#pendingTag.get(f.client_id);
      if (tag) this.#pendingTag.delete(f.client_id);
      if (f.status !== 'filled') continue;
      this.#filledTrades++;
      const sym = f.symbol;
      const scale = this.#scales.get(sym) ?? 10_000_000;
      const posQty = state.positions.get(sym)?.qty ?? 0n;
      if (f.side === 'buy') {
        if ((this.#entrySeq.get(sym) ?? -1) === -1) {
          this.#entrySeq.set(sym, batch.seq);
          this.#hwmPrice.set(sym, Number(f.price) / scale);
          if (tag === 'scout') {
            this.#isScout.set(sym, true);
            this.#scoutSeq.set(sym, batch.seq);
          } else {
            this.#isScout.set(sym, false);
            this.#scoutSeq.set(sym, -1);
          }
        }
      } else if (posQty === 0n) {
        this.#entrySeq.set(sym, -1);
        this.#hwmPrice.set(sym, 0);
        this.#isScout.set(sym, false);
        this.#scoutSeq.set(sym, -1);
      }
    }

    for (const sym of SYMBOLS) {
      const b = barBySym.get(sym);
      const tr = this.#trackers.get(sym)!;
      if (b) {
        present.add(sym);
        const scale = this.#scales.get(sym) ?? 10_000_000;
        const oF = Number(b.o) / scale;
        const cF = Number(b.c) / scale;
        tr.pushBar(batch.seq, oF, cF);
        const posQty = state.positions.get(sym)?.qty ?? 0n;
        if (posQty > 0n && cF > (this.#hwmPrice.get(sym) ?? 0)) {
          this.#hwmPrice.set(sym, cF);
        }
      }
    }

    const eqNum = Number(state.equity);
    if (eqNum > this.#peakEq) this.#peakEq = eqNum;
    return present;
  }

  decide(state: BarsState, batch: Batch, present: Set<string>): OrderInput[] {
    if (state.warmingUp) return [];
    const relSeq = batch.seq - state.warmupBars;
    if (relSeq >= EXPECTED_TOTAL_BARS - 1) return [];

    if (relSeq >= EXPECTED_TOTAL_BARS - 7) {
      const unwind: OrderInput[] = [];
      for (const sym of SYMBOLS) {
        const pos = state.positions.get(sym);
        if (pos && pos.qty > 0n) {
          unwind.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 250 });
        }
      }
      return unwind;
    }

    const eqNum = Number(state.equity);
    const botDd = this.#peakEq > 0 ? (this.#peakEq - eqNum) / this.#peakEq : 0;
    const scores = new Map<string, SymScore>();
    let bearCnt = 0;
    let broadBear = 0;

    for (const sym of SYMBOLS) {
      const tr = this.#trackers.get(sym)!;
      const closeVal = state.close(sym);
      if (closeVal === null || tr.closes.length < 65 || tr.ema60 === null || tr.ema240 === null) continue;
      const p = tr.closes[tr.closes.length - 1]!;
      const er60 = tr.er(60);
      const er120 = tr.closes.length >= 121 ? tr.er(120) : er60;
      const er180 = tr.closes.length >= 181 ? tr.er(180) : er120;
      const nz60 = tr.nonFlatCount(60);
      const rng60 = tr.rangeBps(60);
      const ret15 = tr.retBps(15);
      const ret30 = tr.retBps(30);
      const ret60 = tr.retBps(60);
      const ret180 = tr.retBps(180);
      const t60 = ((p / tr.ema60) - 1) * 10_000;
      const t240 = ((p / tr.ema240) - 1) * 10_000;
      const emaSlope = ((tr.ema60 / tr.ema240) - 1) * 10_000;

      if (ret60 < -30 && t60 < -15) {
        bearCnt++;
        if (sym === 'QQQX' || sym === 'SPYX') broadBear++;
      }

      const active = nz60 >= 14 && rng60 >= 38;
      const erMix = 0.4 * er60 + 0.35 * er120 + 0.25 * er180;
      const fastOk = er60 >= 0.35 && er120 >= 0.26 && ret60 >= 48 && t60 > 0 && ret15 < Math.max(45, 0.72 * ret60);
      const steadyOk = tr.closes.length >= 181 && er180 >= 0.26 && ret180 >= 55 && emaSlope >= 12 && ret30 > -10 && t60 > -5;
      const score = (0.35 * ret60 + 0.45 * ret180 + 0.20 * t240) * (0.4 + 0.8 * erMix);

      scores.set(sym, { sym, price: p, erMix, ret30, ret60, t60, emaSlope, entryOk: active && (fastOk || steadyOk), score });
    }

    const utcHour = Math.floor(batch.t / 3_600_000) % 24;
    const overnight = utcHour >= 1 && utcHour < 9;
    const ddTripped = botDd >= 0.055;
    if (ddTripped) {
      this.#cooldownUntil = batch.seq + 60;
      this.#peakEq = eqNum;
    }
    const crashBrake = bearCnt >= 3 || broadBear >= 2 || ddTripped;
    const maxWeightBps = botDd >= 0.025 ? 2400 : 4850;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    for (const sym of SYMBOLS) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) continue;
      if (this.#isScout.get(sym)) {
        if (batch.seq - (this.#scoutSeq.get(sym) ?? batch.seq) >= 4) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 150 });
          selling.add(sym);
        }
        continue;
      }
      const inf = scores.get(sym);
      if (!inf) {
        if (crashBrake && present.has(sym)) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 180 });
          selling.add(sym);
        }
        continue;
      }
      const heldBars = batch.seq - (this.#entrySeq.get(sym) ?? batch.seq);
      const hv = state.value(sym, pos.qty);
      const costNum = Number(pos.cost);
      const unrlBps = costNum > 0 ? ((Number(hv) - costNum) / costNum) * 10_000 : 0;
      const hwm = this.#hwmPrice.get(sym) ?? inf.price;
      const trailDrop = hwm > 0 ? ((inf.price / hwm) - 1) * 10_000 : 0;

      let exitSig = false;
      if (crashBrake && inf.ret60 < 15) exitSig = true;
      else if (unrlBps < -115 && heldBars >= 10) exitSig = true;
      else if (unrlBps >= 130 && trailDrop <= -85) exitSig = true;
      else if (heldBars >= 100 && inf.t60 < -55 && inf.emaSlope < 0 && inf.ret60 < -20) exitSig = true;
      else if (heldBars >= 120) {
        let bestOther = -1e9;
        for (const [oSym, oInf] of scores) {
          if (oSym !== sym && !(state.positions.get(oSym)?.qty ?? 0n) && oInf.entryOk && oInf.score > bestOther) {
            bestOther = oInf.score;
          }
        }
        if (bestOther - inf.score > 90 && inf.ret30 < 0 && inf.score < 5) exitSig = true;
      }
      if (exitSig) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 180 });
        selling.add(sym);
      }
    }

    let availCash = state.cash;
    if (batch.seq >= this.#cooldownUntil && !crashBrake && relSeq < EXPECTED_TOTAL_BARS - 30) {
      const cands: SymScore[] = [];
      const minSc = overnight ? 45 : 28;
      for (const sym of SYMBOLS) {
        if (selling.has(sym) || this.#isScout.get(sym) || !present.has(sym)) continue;
        if ((this.#trackers.get(sym)?.gapFreeStreak ?? 0) < 3) continue;
        const inf = scores.get(sym);
        if (inf && inf.entryOk && inf.score >= minSc) cands.push(inf);
      }
      cands.sort((a, b) => b.score - a.score);

      let activeCore = 0;
      for (const s of SYMBOLS) {
        if ((state.positions.get(s)?.qty ?? 0n) > 0n && !this.#isScout.get(s) && !selling.has(s)) {
          activeCore++;
        }
      }

      for (const inf of cands) {
        const sym = inf.sym;
        const pos = state.positions.get(sym);
        const heldQty = pos?.qty ?? 0n;
        const hv = heldQty > 0n ? state.value(sym, heldQty) : 0n;
        const capTarget = bpsOf(state.equity, maxWeightBps);
        const sysRoom = state.weightRoom(sym);
        const room = minBig(sysRoom, capTarget > hv ? capTarget - hv : 0n);
        if (room < 10_000_000n || availCash < 10_000_000n) continue;

        if (heldQty === 0n) {
          if (activeCore >= 3) continue;
          const spendable = availCash > 5_000_000n ? availCash - 5_000_000n : 0n;
          const rawTarget = minBig(room, minBig(spendable, bpsOf(state.equity, 2400)));
          const safeTarget = clampMaxImpactAmount(state, sym, rawTarget, 10n);
          if (safeTarget >= 15_000_000n && orders.length < maxOrders) {
            const cid = state.clientId();
            this.#pendingTag.set(cid, 'probe');
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: safeTarget, max_slippage_bps: 120, client_id: cid });
            availCash -= safeTarget;
            activeCore++;
          }
        } else {
          const heldBars = batch.seq - (this.#entrySeq.get(sym) ?? batch.seq);
          const costNum = Number(pos?.cost ?? 0n);
          const unrlBps = costNum > 0 ? ((Number(hv) - costNum) / costNum) * 10_000 : 0;
          const ema20 = this.#trackers.get(sym)?.ema20 ?? inf.price;
          if (heldBars >= 15 && unrlBps >= 30 && inf.price > ema20) {
            const spendable = availCash > 5_000_000n ? availCash - 5_000_000n : 0n;
            const rawTarget = minBig(room, spendable);
            const safeTarget = clampMaxImpactAmount(state, sym, rawTarget, 10n);
            if (safeTarget >= 20_000_000n && orders.length < maxOrders) {
              const cid = state.clientId();
              this.#pendingTag.set(cid, 'pyramid');
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: safeTarget, max_slippage_bps: 120, client_id: cid });
              availCash -= safeTarget;
            }
          }
        }
      }
    }

    if (relSeq >= 90 && relSeq <= EXPECTED_TOTAL_BARS - 18 && orders.length < maxOrders) {
      const targetTrades = Math.min(26, 2 + Math.floor((relSeq - 90) / 36));
      let activeScouts = 0;
      for (const sym of SYMBOLS) {
        if (this.#isScout.get(sym)) activeScouts++;
      }
      const pendingBuyScouts = Array.from(this.#pendingTag.values()).filter((t) => t === 'scout').length;
      if (this.#filledTrades + (activeScouts + pendingBuyScouts) * 2 < targetTrades && activeScouts === 0 && pendingBuyScouts === 0) {
        const buying = new Set(orders.filter((o) => o.side === 'buy').map((o) => o.symbol));
        let bestSym: string | null = null;
        let bestDepth = -1n;
        for (const sym of SYMBOLS) {
          const posQty = state.positions.get(sym)?.qty ?? 0n;
          if (posQty > 0n || selling.has(sym) || buying.has(sym) || !present.has(sym)) continue;
          if ((this.#trackers.get(sym)?.gapFreeStreak ?? 0) < 3) continue;
          const d = state.depthAt(sym);
          const room = state.weightRoom(sym);
          if (room >= 3_000_000n) {
            const depthVal = d && d.length > 0 ? d[0]! : 0n;
            if (depthVal > bestDepth) {
              bestDepth = depthVal;
              bestSym = sym;
            }
          }
        }
        if (bestSym && availCash >= 3_000_000n) {
          const cid = state.clientId();
          this.#pendingTag.set(cid, 'scout');
          orders.push({ side: 'buy', symbol: bestSym, notional_quote_units: 2_200_000n, max_slippage_bps: 120, client_id: cid });
          availCash -= 2_200_000n;
        }
      }
    }

    if (orders.length > maxOrders) {
      for (let i = maxOrders; i < orders.length; i++) {
        const cid = orders[i]!.client_id;
        if (cid) this.#pendingTag.delete(cid);
      }
      return orders.slice(0, maxOrders);
    }
    return orders;
  }
}
