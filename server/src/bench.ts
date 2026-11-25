import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { GameSimulation, FIXED_DT, asPlayerId, asInputSeq, encodeSnapshot } from 'shared';

const CLIENT_COUNTS = [8, 32, 64, 128];
const TICKS_PER_RUN = 300; // 10 секунд симуляції на 30 TPS

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function runScenario(clientCount: number, useSpatialHash: boolean): {
  clients: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  exceeds33ms: boolean;
} {
  const sim = new GameSimulation(12345);
  sim.useSpatialHash = useSpatialHash;

  for (let i = 1; i <= clientCount; i++) {
    sim.addShip(asPlayerId(i), `Bot_${i}`);
  }

  // Прогрів JIT (50 тіків)
  for (let t = 1; t <= 50; t++) {
    for (let i = 1; i <= clientCount; i++) {
      sim.queueInput(asPlayerId(i), {
        seq: asInputSeq(t),
        thrust: true,
        fire: t % 5 === 0,
        dash: false,
        angle: (t * 0.1 + i) % Math.PI,
        dt: FIXED_DT
      });
    }
    sim.step(FIXED_DT);
  }

  const durations: number[] = [];

  for (let t = 51; t <= 50 + TICKS_PER_RUN; t++) {
    for (let i = 1; i <= clientCount; i++) {
      sim.queueInput(asPlayerId(i), {
        seq: asInputSeq(t),
        thrust: true,
        fire: t % 5 === 0,
        dash: t % 60 === 0,
        angle: (t * 0.1 + i) % Math.PI,
        dt: FIXED_DT
      });
    }

    const t0 = performance.now();
    sim.step(FIXED_DT);
    const snap = sim.getSnapshot(t * 33);
    const bin = encodeSnapshot(snap);
    // Симуляція розсилки буфера кожному клієнту
    let checksum = 0;
    for (let c = 0; c < clientCount; c++) {
      checksum += bin.byteLength;
    }
    if (checksum < 0) console.log(checksum);
    const elapsed = performance.now() - t0;
    durations.push(elapsed);
  }

  durations.sort((a, b) => a - b);
  const p50 = percentile(durations, 50);
  const p95 = percentile(durations, 95);
  const p99 = percentile(durations, 99);
  const max = durations[durations.length - 1] ?? 0;

  return {
    clients: clientCount,
    p50: Number(p50.toFixed(3)),
    p95: Number(p95.toFixed(3)),
    p99: Number(p99.toFixed(3)),
    max: Number(max.toFixed(3)),
    exceeds33ms: p99 > 33.33
  };
}

console.log('=== Server Tick Load Benchmark (30 TPS budget = 33.33 ms) ===');
console.log('\n[1] With SpatialHash + ObjectPool:');
const resultsOpt = CLIENT_COUNTS.map((c) => runScenario(c, true));
console.table(resultsOpt);

console.log('\n[2] Naive O(N^2) collision check (comparison):');
const resultsNaive = CLIENT_COUNTS.map((c) => runScenario(c, false));
console.table(resultsNaive);

const reportPath = path.join(os.tmpdir(), 'bench-result.json');
fs.writeFileSync(reportPath, JSON.stringify({ resultsOpt, resultsNaive }, null, 2));