// SPDX-License-Identifier: MIT

import { BPS, type BarsState } from './vendor/makefun-bars.ts';

export const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
export const MIN_NOTIONAL = 1_000_000n;
export const EXPECTED_TOTAL_BARS = 1440;

export function bpsOf(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / BPS;
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function clampMaxImpactAmount(state: BarsState, symbol: string, desired: bigint, maxImpactBps: bigint): bigint {
  if (desired <= 0n) return 0n;
  const imp = state.impactBps(symbol, desired);
  if (imp === null) return 0n;
  if (imp <= maxImpactBps) return desired;
  let lo = MIN_NOTIONAL;
  let hi = desired;
  let best = 0n;
  while (lo <= hi) {
    const mid = (lo + hi) / 2n;
    const midImp = state.impactBps(symbol, mid);
    if (midImp !== null && midImp <= maxImpactBps) {
      best = mid;
      lo = mid + 1n;
    } else {
      hi = mid - 1n;
    }
  }
  return best;
}

export class SymbolTracker {
  readonly symbol: string;
  readonly closes: number[] = [];
  readonly nonFlat: number[] = [];
  ema20: number | null = null;
  ema60: number | null = null;
  ema240: number | null = null;
  lastSeenSeq = -1;
  gapFreeStreak = 0;

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  pushBar(seq: number, openFloat: number, closeFloat: number): void {
    const isConsecutive = this.lastSeenSeq === -1 || seq === this.lastSeenSeq + 1;
    this.gapFreeStreak = isConsecutive ? this.gapFreeStreak + 1 : 1;
    this.lastSeenSeq = seq;
    this.closes.push(closeFloat);
    this.nonFlat.push(openFloat !== closeFloat ? 1 : 0);
    if (this.ema20 === null || this.ema60 === null || this.ema240 === null) {
      this.ema20 = closeFloat;
      this.ema60 = closeFloat;
      this.ema240 = closeFloat;
    } else {
      this.ema20 = this.ema20 * (19 / 21) + closeFloat * (2 / 21);
      this.ema60 = this.ema60 * (59 / 61) + closeFloat * (2 / 61);
      this.ema240 = this.ema240 * (239 / 241) + closeFloat * (2 / 241);
    }
  }

  er(win: number): number {
    const n = this.closes.length;
    if (n <= win) return 0;
    const end = this.closes[n - 1]!;
    const start = this.closes[n - 1 - win]!;
    const net = Math.abs(end - start);
    let path = 0;
    for (let i = n - win; i < n; i++) {
      path += Math.abs(this.closes[i]! - this.closes[i - 1]!);
    }
    return path > 0 ? net / path : 0;
  }

  retBps(win: number): number {
    const n = this.closes.length;
    const idx = n > win ? n - 1 - win : 0;
    const base = this.closes[idx]!;
    return base > 0 ? ((this.closes[n - 1]! / base) - 1) * 10_000 : 0;
  }

  nonFlatCount(win: number): number {
    const n = this.nonFlat.length;
    const start = n > win ? n - win : 0;
    let sum = 0;
    for (let i = start; i < n; i++) sum += this.nonFlat[i]!;
    return sum;
  }

  rangeBps(win: number): number {
    const n = this.closes.length;
    if (n === 0) return 0;
    const start = n > win ? n - win : 0;
    let hi = this.closes[start]!;
    let lo = hi;
    for (let i = start + 1; i < n; i++) {
      const v = this.closes[i]!;
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    return lo > 0 ? ((hi / lo) - 1) * 10_000 : 0;
  }
}
