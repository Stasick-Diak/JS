import { createRng } from './rng.js';
import { ObjectPool } from './pool.js';
import { SpatialHash } from './spatialHash.js';
import {
  type PlayerId,
  type AsteroidId,
  type Tick,
  type InputSeq,
  type PlayerInput,
  type WorldSnapshot,
  type SnapshotEntity,
  asPlayerId,
  asAsteroidId,
  asTick,
  asInputSeq
} from './types.js';

export const WORLD_WIDTH = 1200;
export const WORLD_HEIGHT = 800;
export const TICK_RATE = 30;
export const FIXED_DT = 1 / TICK_RATE;

export interface MutableShipState {
  id: PlayerId;
  name: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  hp: number;
  score: number;
  fireCooldown: number;
  dashCooldown: number;
  respawnTimer: number;
  lastAckSeq: InputSeq;
  pendingInputs: PlayerInput[];
}

export interface BulletState {
  ownerId: PlayerId;
  x: number;
  y: number;
  vx: number;
  vy: number;
  ttl: number;
}

export interface AsteroidState {
  id: AsteroidId;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
}

export function integrateShip(ship: MutableShipState, input: PlayerInput | null, dt: number = FIXED_DT): void {
  if (ship.hp <= 0) {
    ship.respawnTimer = Math.max(0, ship.respawnTimer - dt);
    if (ship.respawnTimer === 0) {
      ship.hp = 100;
      ship.x = WORLD_WIDTH / 2;
      ship.y = WORLD_HEIGHT / 2;
      ship.vx = 0;
      ship.vy = 0;
    }
    return;
  }

  if (ship.fireCooldown > 0) ship.fireCooldown = Math.max(0, ship.fireCooldown - dt);
  if (ship.dashCooldown > 0) ship.dashCooldown = Math.max(0, ship.dashCooldown - dt);

  if (input) {
    ship.angle = input.angle;

    if (input.thrust) {
      ship.vx += Math.cos(ship.angle) * 650 * dt;
      ship.vy += Math.sin(ship.angle) * 650 * dt;
    }

    if (input.dash && ship.dashCooldown <= 0) {
      ship.dashCooldown = 2.0;
      ship.vx += Math.cos(ship.angle) * 900;
      ship.vy += Math.sin(ship.angle) * 900;
    }
  }

  const damping = Math.pow(0.15, dt);
  ship.vx *= damping;
  ship.vy *= damping;

  ship.x = (((ship.x + ship.vx * dt) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
  ship.y = (((ship.y + ship.vy * dt) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
}

export class GameSimulation {
  private readonly rng: () => number;
  public tick: Tick = asTick(0);
  public readonly ships = new Map<PlayerId, MutableShipState>();
  public readonly bullets: BulletState[] = [];
  public readonly asteroids: AsteroidState[] = [];
  public readonly bulletPool: ObjectPool<BulletState>;
  private readonly spatialHash = new SpatialHash<AsteroidState>(100);
  private nextAsteroidSeq = 1;
  private spawnTimer = 0;
  public useSpatialHash = true;

  constructor(seed: number = 12345) {
    this.rng = createRng(seed);
    this.bulletPool = new ObjectPool<BulletState>(
      () => ({ ownerId: asPlayerId(0), x: 0, y: 0, vx: 0, vy: 0, ttl: 0 }),
      (b) => {
        b.ownerId = asPlayerId(0);
        b.x = 0;
        b.y = 0;
        b.vx = 0;
        b.vy = 0;
        b.ttl = 0;
      },
      128
    );
  }

  addShip(id: PlayerId, name: string): MutableShipState {
    const startX = 200 + this.rng() * (WORLD_WIDTH - 400);
    const startY = 200 + this.rng() * (WORLD_HEIGHT - 400);
    const ship: MutableShipState = {
      id,
      name,
      x: startX,
      y: startY,
      vx: 0,
      vy: 0,
      angle: -Math.PI / 2,
      hp: 100,
      score: 0,
      fireCooldown: 0,
      dashCooldown: 0,
      respawnTimer: 0,
      lastAckSeq: asInputSeq(0),
      pendingInputs: []
    };
    this.ships.set(id, ship);
    return ship;
  }

  removeShip(id: PlayerId): void {
    this.ships.delete(id);
  }

  queueInput(shipId: PlayerId, input: PlayerInput): void {
    const ship = this.ships.get(shipId);
    if (!ship) return;
    if (input.seq <= ship.lastAckSeq) return;
    ship.pendingInputs.push(input);
    if (ship.pendingInputs.length > 30) {
      ship.pendingInputs.shift();
    }
  }

  step(dt: number = FIXED_DT): void {
    this.tick = asTick((this.tick as number) + 1);

    for (const ship of this.ships.values()) {
      const input = ship.pendingInputs.shift() ?? null;
      if (input) {
        ship.lastAckSeq = input.seq;
        if (input.fire && ship.hp > 0 && ship.fireCooldown <= 0) {
          ship.fireCooldown = 0.22;
          const b = this.bulletPool.acquire();
          b.ownerId = ship.id;
          b.x = ship.x + Math.cos(ship.angle) * 20;
          b.y = ship.y + Math.sin(ship.angle) * 20;
          b.vx = Math.cos(ship.angle) * 850 + ship.vx * 0.2;
          b.vy = Math.sin(ship.angle) * 850 + ship.vy * 0.2;
          b.ttl = 1.1;
          this.bullets.push(b);
        }
      }
      integrateShip(ship, input, dt);
    }

    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      if (!b) continue;
      b.ttl -= dt;
      if (b.ttl <= 0) {
        this.bulletPool.release(b);
        this.bullets.splice(i, 1);
        continue;
      }
      b.x = (((b.x + b.vx * dt) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
      b.y = (((b.y + b.vy * dt) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
    }

    this.spawnTimer += dt;
    if (this.spawnTimer >= 1.4 && this.asteroids.length < 18) {
      this.spawnTimer = 0;
      const side = Math.floor(this.rng() * 4);
      let x = 0;
      let y = 0;
      if (side === 0) {
        x = this.rng() * WORLD_WIDTH;
        y = 10;
      } else if (side === 1) {
        x = WORLD_WIDTH - 10;
        y = this.rng() * WORLD_HEIGHT;
      } else if (side === 2) {
        x = this.rng() * WORLD_WIDTH;
        y = WORLD_HEIGHT - 10;
      } else {
        x = 10;
        y = this.rng() * WORLD_HEIGHT;
      }

      const angle = this.rng() * Math.PI * 2;
      const speed = 70 + this.rng() * 110;
      this.asteroids.push({
        id: asAsteroidId(this.nextAsteroidSeq++),
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        radius: Math.round(18 + this.rng() * 16)
      });
    }

    if (this.useSpatialHash) {
      this.spatialHash.clear();
    }

    for (const a of this.asteroids) {
      a.x = (((a.x + a.vx * dt) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
      a.y = (((a.y + a.vy * dt) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
      if (this.useSpatialHash) {
        this.spatialHash.insert(a);
      }
    }

    // Перевірка влучання куль у астероїди та ворожі кораблі
    for (let bi = this.bullets.length - 1; bi >= 0; bi--) {
      const b = this.bullets[bi];
      if (!b) continue;
      let hit = false;

      const candidateAsteroids = this.useSpatialHash
        ? this.spatialHash.query(b.x, b.y, 40)
        : this.asteroids;

      for (let ci = 0; ci < candidateAsteroids.length; ci++) {
        const a = candidateAsteroids[ci];
        if (!a) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const r = a.radius + 4;
        if (dx * dx + dy * dy < r * r) {
          const realIdx = this.asteroids.indexOf(a);
          if (realIdx !== -1) {
            this.asteroids.splice(realIdx, 1);
          }
          const owner = this.ships.get(b.ownerId);
          if (owner) owner.score += 10;
          hit = true;
          break;
        }
      }

      if (hit) {
        this.bulletPool.release(b);
        this.bullets.splice(bi, 1);
        continue;
      }

      for (const target of this.ships.values()) {
        if (target.id === b.ownerId || target.hp <= 0) continue;
        const dx = b.x - target.x;
        const dy = b.y - target.y;
        if (dx * dx + dy * dy < 18 * 18) {
          target.hp = Math.max(0, target.hp - 25);
          if (target.hp === 0) {
            target.respawnTimer = 2.0;
            const attacker = this.ships.get(b.ownerId);
            if (attacker) attacker.score += 50;
          }
          hit = true;
          break;
        }
      }

      if (hit) {
        this.bulletPool.release(b);
        this.bullets.splice(bi, 1);
      }
    }

    // Зіткнення кораблів з астероїдами
    for (let ai = this.asteroids.length - 1; ai >= 0; ai--) {
      const a = this.asteroids[ai];
      if (!a) continue;
      for (const ship of this.ships.values()) {
        if (ship.hp <= 0) continue;
        const dx = ship.x - a.x;
        const dy = ship.y - a.y;
        const r = a.radius + 14;
        if (dx * dx + dy * dy < r * r) {
          this.asteroids.splice(ai, 1);
          ship.hp = Math.max(0, ship.hp - 34);
          if (ship.hp === 0) ship.respawnTimer = 2.0;
          break;
        }
      }
    }
  }

  getSnapshot(serverTimeMs: number): WorldSnapshot {
    const entities: SnapshotEntity[] = [];

    for (const s of this.ships.values()) {
      entities.push({
        kind: 'ship',
        id: s.id,
        lastAckSeq: s.lastAckSeq,
        pos: { x: s.x, y: s.y },
        vel: { x: s.vx, y: s.vy },
        angle: s.angle,
        hp: s.hp,
        score: s.score
      });
    }

    for (const b of this.bullets) {
      entities.push({
        kind: 'bullet',
        ownerId: b.ownerId,
        pos: { x: b.x, y: b.y }
      });
    }

    for (const a of this.asteroids) {
      entities.push({
        kind: 'asteroid',
        id: a.id,
        pos: { x: a.x, y: a.y },
        radius: a.radius
      });
    }

    return {
      type: 'snapshot',
      tick: this.tick,
      serverTime: serverTimeMs,
      entities
    };
  }
}