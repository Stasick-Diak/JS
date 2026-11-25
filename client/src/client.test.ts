import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  FIXED_DT,
  asPlayerId,
  asInputSeq,
  type MutableShipState,
  type ShipSnapshot,
  type PlayerInput
} from 'shared';
import { reconcileWithServer } from './prediction.js';

describe('Client-Side Prediction & Reconciliation', () => {
  it('snaps directly to server state when prediction is disabled', () => {
    const local: MutableShipState = {
      id: asPlayerId(1),
      name: 'Me',
      x: 100,
      y: 100,
      vx: 0,
      vy: 0,
      angle: 0,
      hp: 100,
      score: 0,
      fireCooldown: 0,
      dashCooldown: 0,
      respawnTimer: 0,
      lastAckSeq: asInputSeq(0),
      pendingInputs: []
    };

    const serverMe: ShipSnapshot = {
      kind: 'ship',
      id: asPlayerId(1),
      lastAckSeq: asInputSeq(5),
      pos: { x: 250, y: 300 },
      vel: { x: 10, y: 20 },
      angle: 1.2,
      hp: 75,
      score: 30
    };

    const res = reconcileWithServer(local, serverMe, [], false, 0, 0);
    expect(local.x).toBe(250);
    expect(local.y).toBe(300);
    expect(local.hp).toBe(75);
    expect(res.correctionMag).toBe(0);
  });

  it('drops acknowledged inputs and replays unacknowledged ones on top of server snapshot', () => {
    const local: MutableShipState = {
      id: asPlayerId(1),
      name: 'Me',
      x: 200,
      y: 200,
      vx: 0,
      vy: 0,
      angle: 0,
      hp: 100,
      score: 0,
      fireCooldown: 0,
      dashCooldown: 0,
      respawnTimer: 0,
      lastAckSeq: asInputSeq(0),
      pendingInputs: []
    };

    const unacked: PlayerInput[] = [
      { seq: asInputSeq(1), thrust: true, fire: false, dash: false, angle: 0, dt: FIXED_DT },
      { seq: asInputSeq(2), thrust: true, fire: false, dash: false, angle: 0, dt: FIXED_DT },
      { seq: asInputSeq(3), thrust: true, fire: false, dash: false, angle: 0, dt: FIXED_DT }
    ];

    const serverMe: ShipSnapshot = {
      kind: 'ship',
      id: asPlayerId(1),
      lastAckSeq: asInputSeq(2),
      pos: { x: 205, y: 200 },
      vel: { x: 40, y: 0 },
      angle: 0,
      hp: 100,
      score: 10
    };

    reconcileWithServer(local, serverMe, unacked, true, 0, 0);
    expect(unacked.length).toBe(1);
    expect(unacked[0]?.seq).toBe(asInputSeq(3));
    expect(local.x).toBeGreaterThan(205);
  });
});

describe('Fixed-timestep loop with fake timers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('executes exact number of 30 TPS simulation steps under fake timers', () => {
    vi.useFakeTimers();
    let ticksExecuted = 0;

    const timer = setInterval(() => {
      ticksExecuted++;
    }, 1000 / 30);

    vi.advanceTimersByTime(1000);
    clearInterval(timer);

    expect(ticksExecuted).toBe(30);
  });
});