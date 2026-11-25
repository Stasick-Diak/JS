import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  GameSimulation,
  integrateShip,
  WORLD_WIDTH,
  WORLD_HEIGHT,
  FIXED_DT,
  ObjectPool,
  SpatialHash,
  createRng,
  PROTOCOL_VERSION,
  MSG_TYPE,
  packAngle,
  unpackAngle,
  encodeInput,
  decodeInput,
  encodeSnapshot,
  decodeSnapshot,
  parseClientMessage,
  asPlayerId,
  asAsteroidId,
  asTick,
  asInputSeq,
  assertNever,
  type MutableShipState,
  type WorldSnapshot
} from './index.js';

function makeShip(overrides: Partial<MutableShipState> = {}): MutableShipState {
  return {
    id: asPlayerId(1),
    name: 'TestPilot',
    x: 600,
    y: 400,
    vx: 0,
    vy: 0,
    angle: 0,
    hp: 100,
    score: 0,
    fireCooldown: 0,
    dashCooldown: 0,
    respawnTimer: 0,
    lastAckSeq: asInputSeq(0),
    pendingInputs: [],
    ...overrides
  };
}

describe('RNG & Determinism', () => {
  it('produces identical sequence for identical seed', () => {
    const r1 = createRng(777);
    const r2 = createRng(777);
    for (let i = 0; i < 50; i++) {
      expect(r1()).toBe(r2());
    }
  });

  it('produces different sequence for different seeds', () => {
    const r1 = createRng(1);
    const r2 = createRng(2);
    expect(r1()).not.toBe(r2());
  });

  it('simulates identical snapshots for identical seed and inputs', () => {
    const simA = new GameSimulation(424242);
    const simB = new GameSimulation(424242);
    const p1 = asPlayerId(1);
    simA.addShip(p1, 'Alice');
    simB.addShip(p1, 'Alice');

    for (let i = 1; i <= 150; i++) {
      const inp = {
        seq: asInputSeq(i),
        thrust: i % 2 === 0,
        fire: i % 8 === 0,
        dash: i === 60,
        angle: (i * 0.04) % Math.PI,
        dt: FIXED_DT
      };
      simA.queueInput(p1, inp);
      simB.queueInput(p1, inp);
      simA.step(FIXED_DT);
      simB.step(FIXED_DT);
    }
    expect(simA.getSnapshot(5000)).toEqual(simB.getSnapshot(5000));
  });
});

describe('Ship integration & physics', () => {
  it('accelerates ship forward when thrust is active', () => {
    const ship = makeShip({ angle: 0 });
    integrateShip(
      ship,
      { seq: asInputSeq(1), thrust: true, fire: false, dash: false, angle: 0, dt: FIXED_DT },
      FIXED_DT
    );
    expect(ship.vx).toBeGreaterThan(0);
    expect(ship.x).toBeGreaterThan(600);
  });

  it('applies dash impulse and sets cooldown', () => {
    const ship = makeShip({ angle: 0, dashCooldown: 0 });
    integrateShip(
      ship,
      { seq: asInputSeq(1), thrust: false, fire: false, dash: true, angle: 0, dt: FIXED_DT },
      FIXED_DT
    );
    expect(ship.dashCooldown).toBeCloseTo(2.0, 4);
    expect(ship.vx).toBeGreaterThan(800);
  });

  it('ignores dash while on cooldown', () => {
    const ship = makeShip({ angle: 0, dashCooldown: 1.5, vx: 0 });
    integrateShip(
      ship,
      { seq: asInputSeq(1), thrust: false, fire: false, dash: true, angle: 0, dt: FIXED_DT },
      FIXED_DT
    );
    expect(ship.vx).toBe(0);
  });

  it('wraps ship coordinates around arena boundaries', () => {
    const ship = makeShip({ x: WORLD_WIDTH - 1, y: 1, vx: 300, vy: -300 });
    integrateShip(ship, null, FIXED_DT);
    expect(ship.x).toBeGreaterThanOrEqual(0);
    expect(ship.x).toBeLessThan(WORLD_WIDTH);
    expect(ship.y).toBeGreaterThanOrEqual(0);
    expect(ship.y).toBeLessThan(WORLD_HEIGHT);
  });

  it('counts down respawn timer when hp is 0 and respawns at center', () => {
    const ship = makeShip({ hp: 0, respawnTimer: FIXED_DT, x: 100, y: 100 });
    integrateShip(ship, null, FIXED_DT);
    expect(ship.hp).toBe(100);
    expect(ship.x).toBe(WORLD_WIDTH / 2);
    expect(ship.y).toBe(WORLD_HEIGHT / 2);
  });

  it('decrements fireCooldown over time', () => {
    const ship = makeShip({ fireCooldown: 0.5 });
    integrateShip(ship, null, FIXED_DT);
    expect(ship.fireCooldown).toBeLessThan(0.5);
  });
});

describe('Collisions, ObjectPool & SpatialHash', () => {
  it('reuses bullet objects from ObjectPool without allocating new ones', () => {
    const pool = new ObjectPool<{ v: number }>(
      () => ({ v: 0 }),
      (o) => {
        o.v = 0;
      },
      2
    );
    expect(pool.totalCreated).toBe(2);
    const a = pool.acquire();
    a.v = 42;
    pool.release(a);
    const b = pool.acquire();
    expect(b).toBe(a);
    expect(b.v).toBe(0);
    expect(pool.totalCreated).toBe(2);
  });

  it('finds nearby items via SpatialHash and skips distant ones', () => {
    const hash = new SpatialHash<{ x: number; y: number; radius: number; tag: string }>(100);
    const near = { x: 120, y: 120, radius: 15, tag: 'near' };
    const far = { x: 900, y: 700, radius: 15, tag: 'far' };
    hash.insert(near);
    hash.insert(far);

    const found = hash.query(110, 110, 30);
    expect(found).toContain(near);
    expect(found).not.toContain(far);

    hash.clear();
    expect(hash.query(110, 110, 30).length).toBe(0);
  });

  it('awards +10 score when bullet destroys asteroid', () => {
    const sim = new GameSimulation(10);
    const p1 = asPlayerId(1);
    const ship = sim.addShip(p1, 'Hunter');
    ship.x = 300;
    ship.y = 300;
    ship.angle = 0;

    sim.asteroids.push({
      id: asAsteroidId(99),
      x: 335,
      y: 300,
      vx: 0,
      vy: 0,
      radius: 20
    });

    sim.queueInput(p1, {
      seq: asInputSeq(1),
      thrust: false,
      fire: true,
      dash: false,
      angle: 0,
      dt: FIXED_DT
    });
    sim.step(FIXED_DT);

    expect(ship.score).toBe(10);
    expect(sim.asteroids.length).toBe(0);
  });

  it('damages enemy ship by 25 HP and awards +50 score on kill', () => {
    const sim = new GameSimulation(10);
    const p1 = asPlayerId(1);
    const p2 = asPlayerId(2);
    const attacker = sim.addShip(p1, 'Attacker');
    const target = sim.addShip(p2, 'Target');

    attacker.x = 400;
    attacker.y = 400;
    attacker.angle = 0;
    target.x = 435;
    target.y = 400;
    target.hp = 25;

    sim.queueInput(p1, {
      seq: asInputSeq(1),
      thrust: false,
      fire: true,
      dash: false,
      angle: 0,
      dt: FIXED_DT
    });
    sim.step(FIXED_DT);

    expect(target.hp).toBe(0);
    expect(target.respawnTimer).toBe(2.0);
    expect(attacker.score).toBe(50);
  });

  it('damages ship by 34 HP upon colliding with asteroid', () => {
    const sim = new GameSimulation(10);
    const p1 = asPlayerId(1);
    const ship = sim.addShip(p1, 'Pilot');
    ship.x = 500;
    ship.y = 500;
    sim.asteroids.push({
      id: asAsteroidId(1),
      x: 505,
      y: 500,
      vx: 0,
      vy: 0,
      radius: 20
    });

    sim.step(FIXED_DT);
    expect(ship.hp).toBe(66);
  });

  it('ignores duplicate or out-of-order input seq', () => {
    const sim = new GameSimulation(10);
    const p1 = asPlayerId(1);
    const ship = sim.addShip(p1, 'Pilot');
    ship.lastAckSeq = asInputSeq(10);
    sim.queueInput(p1, {
      seq: asInputSeq(9),
      thrust: true,
      fire: false,
      dash: false,
      angle: 0,
      dt: FIXED_DT
    });
    expect(ship.pendingInputs.length).toBe(0);
  });

  it('removes ship cleanly on removeShip', () => {
    const sim = new GameSimulation(10);
    const p1 = asPlayerId(1);
    sim.addShip(p1, 'Pilot');
    expect(sim.ships.size).toBe(1);
    sim.removeShip(p1);
    expect(sim.ships.size).toBe(0);
  });

  it('assertNever throws on unexpected value', () => {
    expect(() => assertNever('unexpected' as never)).toThrow();
  });
});

describe('Binary protocol & Zod validation', () => {
  it('packs and unpacks angles within Int16 precision', () => {
    for (const a of [-Math.PI, -1.23, 0, 1.57, Math.PI]) {
      const unpacked = unpackAngle(packAngle(a));
      expect(Math.abs(unpacked - a)).toBeLessThan(0.001);
    }
  });

  it('rejects malformed binary input buffers safely', () => {
    expect(decodeInput(new ArrayBuffer(5))).toBeNull();
    const badVer = encodeInput({
      seq: asInputSeq(1),
      thrust: true,
      fire: false,
      dash: false,
      angle: 0,
      dt: FIXED_DT
    });
    new DataView(badVer).setUint8(0, 99);
    expect(decodeInput(badVer)).toBeNull();

    const badType = encodeInput({
      seq: asInputSeq(1),
      thrust: true,
      fire: false,
      dash: false,
      angle: 0,
      dt: FIXED_DT
    });
    new DataView(badType).setUint8(1, MSG_TYPE.SNAPSHOT);
    expect(decodeInput(badType)).toBeNull();
  });

  it('rejects malformed binary snapshot buffers safely', () => {
    expect(decodeSnapshot(new ArrayBuffer(4))).toBeNull();
    const snap: WorldSnapshot = {
      type: 'snapshot',
      tick: asTick(10),
      serverTime: 333,
      entities: [
        { kind: 'ship', id: asPlayerId(1), lastAckSeq: asInputSeq(5), pos: { x: 10, y: 20 }, vel: { x: 1, y: 2 }, angle: 0.5, hp: 100, score: 10 },
        { kind: 'bullet', ownerId: asPlayerId(1), pos: { x: 30, y: 40 } },
        { kind: 'asteroid', id: asAsteroidId(2), pos: { x: 50, y: 60 }, radius: 22 }
      ]
    };
    const encoded = encodeSnapshot(snap);
    expect(decodeSnapshot(encoded)).not.toBeNull();

    // Corrupt byte length
    expect(decodeSnapshot(encoded.slice(0, encoded.byteLength - 2))).toBeNull();

    // Corrupt version
    const badVer = encoded.slice(0);
    new DataView(badVer).setUint8(0, PROTOCOL_VERSION + 1);
    expect(decodeSnapshot(badVer)).toBeNull();
  });

  it('validates JSON client messages with Zod', () => {
    expect(parseClientMessage({ type: 'join', roomId: 'r1', name: 'Max' })).not.toBeNull();
    expect(parseClientMessage({ type: 'chat', text: 'Hello' })).not.toBeNull();
    expect(parseClientMessage({ type: 'set_protocol', binary: true })).not.toBeNull();
    expect(
      parseClientMessage({ type: 'input', seq: 1, thrust: true, fire: false, dash: false, angle: 0.2, dt: 0.033 })
    ).not.toBeNull();

    expect(parseClientMessage(null)).toBeNull();
    expect(parseClientMessage({ type: 'unknown' })).toBeNull();
    expect(parseClientMessage({ type: 'chat', text: '' })).toBeNull();
    expect(parseClientMessage({ type: 'input', seq: -5, thrust: true, fire: false, dash: false, angle: 0, dt: 0.033 })).toBeNull();
  });
});

describe('Property-based tests (fast-check)', () => {
  it('1. Input binary roundtrip preserves fields within angle quantization error', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.double({ min: -Math.PI, max: Math.PI, noNaN: true }),
        (seq, thrust, fire, dash, angle) => {
          const input = { seq: asInputSeq(seq), thrust, fire, dash, angle, dt: FIXED_DT };
          const decoded = decodeInput(encodeInput(input));
          expect(decoded).not.toBeNull();
          if (!decoded) return;
          expect(decoded.seq).toBe(input.seq);
          expect(decoded.thrust).toBe(thrust);
          expect(decoded.fire).toBe(fire);
          expect(decoded.dash).toBe(dash);
          expect(Math.abs(decoded.angle - angle)).toBeLessThan(0.0005);
        }
      )
    );
  });

  it('2. Snapshot frame byteLength strictly matches header entity counts', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.array(fc.integer({ min: 1, max: 100 }), { maxLength: 8 }),
        fc.array(fc.integer({ min: 1, max: 100 }), { maxLength: 15 }),
        fc.array(fc.integer({ min: 1, max: 100 }), { maxLength: 15 }),
        (tick, shipIds, bulletOwners, astIds) => {
          const entities = [
            ...shipIds.map((id) => ({
              kind: 'ship' as const,
              id: asPlayerId(id),
              lastAckSeq: asInputSeq(1),
              pos: { x: 100, y: 100 },
              vel: { x: 0, y: 0 },
              angle: 0,
              hp: 100,
              score: 0
            })),
            ...bulletOwners.map((ownerId) => ({
              kind: 'bullet' as const,
              ownerId: asPlayerId(ownerId),
              pos: { x: 50, y: 50 }
            })),
            ...astIds.map((id) => ({
              kind: 'asteroid' as const,
              id: asAsteroidId(id),
              pos: { x: 200, y: 200 },
              radius: 20
            }))
          ];
          const snap: WorldSnapshot = { type: 'snapshot', tick: asTick(tick), serverTime: 1000, entities };
          const buf = encodeSnapshot(snap);
          const expectedSize = 13 + shipIds.length * 27 + bulletOwners.length * 10 + astIds.length * 11;
          expect(buf.byteLength).toBe(expectedSize);
        }
      )
    );
  });

  it('3. Arbitrary corrupted buffers never crash decodeInput or decodeSnapshot', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), (bytes) => {
        const ab = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(ab).set(bytes);
        expect(() => decodeInput(ab)).not.toThrow();
        expect(() => decodeSnapshot(ab)).not.toThrow();
      })
    );
  });

  it('4. Ship always remains inside [0, WORLD_WIDTH) x [0, WORLD_HEIGHT) after arbitrary steps', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: WORLD_WIDTH - 1, noNaN: true }),
        fc.double({ min: 0, max: WORLD_HEIGHT - 1, noNaN: true }),
        fc.double({ min: -2000, max: 2000, noNaN: true }),
        fc.double({ min: -2000, max: 2000, noNaN: true }),
        fc.boolean(),
        fc.boolean(),
        (x, y, vx, vy, thrust, dash) => {
          const ship = makeShip({ x, y, vx, vy });
          integrateShip(
            ship,
            { seq: asInputSeq(1), thrust, fire: false, dash, angle: 1.1, dt: FIXED_DT },
            FIXED_DT
          );
          expect(ship.x).toBeGreaterThanOrEqual(0);
          expect(ship.x).toBeLessThan(WORLD_WIDTH);
          expect(ship.y).toBeGreaterThanOrEqual(0);
          expect(ship.y).toBeLessThan(WORLD_HEIGHT);
        }
      )
    );
  });

  it('5. parseClientMessage accepts valid chat payloads and rejects arbitrary invalid structures', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 200 }).filter((s) => s.trim().length > 0), (text) => {
        const res = parseClientMessage({ type: 'chat', text });
        expect(res).not.toBeNull();
        expect(res?.type).toBe('chat');
      })
    );

    fc.assert(
      fc.property(fc.anything(), (arbitraryPayload) => {
        expect(() => parseClientMessage(arbitraryPayload)).not.toThrow();
      })
    );
  });
});