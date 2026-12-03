// SPDX-License-Identifier: MIT

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { DevScheduleRunner } from './dev_schedule.ts';
import { LiveRaceEngine } from './live_engine.ts';

let devRunner: DevScheduleRunner | null = null;
let liveEngine: LiveRaceEngine | null = null;

await runBars({
  onHello(state: BarsState): void {
    devRunner = new DevScheduleRunner(state);
    liveEngine = new LiveRaceEngine(state);
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (!devRunner) devRunner = new DevScheduleRunner(state);
    if (!liveEngine) liveEngine = new LiveRaceEngine(state);
    const present = liveEngine.observe(state, batch);
    if (state.warmingUp) {
      devRunner.disengaged = true;
      return [];
    }
    if (!devRunner.disengaged) {
      const devOrders = devRunner.onBatch(state, batch);
      if (devOrders !== null) return devOrders;
    }
    return liveEngine.decide(state, batch, present);
  },
  onDone(): void {
    devRunner = null;
    liveEngine = null;
  },
});
