import {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  type PlayerId,
  type WorldSnapshot,
  type ShipSnapshot,
  type BulletSnapshot,
  type AsteroidSnapshot,
  assertNever
} from 'shared';

export interface TimedSnapshot extends WorldSnapshot {
  receivedAt: number;
}

export type WorkerInMessage =
  | { readonly type: 'snapshot'; readonly snap: TimedSnapshot }
  | { readonly type: 'compute'; readonly now: number; readonly myPlayerId: PlayerId | null; readonly delayMs: number }
  | { readonly type: 'reset' };

export interface InterpolatedFrame {
  readonly otherShips: ReadonlyArray<{ id: PlayerId; x: number; y: number; angle: number; hp: number }>;
  readonly asteroids: ReadonlyArray<{ x: number; y: number; radius: number }>;
  readonly remoteBullets: ReadonlyArray<{ x: number; y: number }>;
  readonly latestReceivedAt: number;
}

const buffer: TimedSnapshot[] = [];

function lerpWrap(a: number, b: number, max: number, alpha: number): number {
  let diff = b - a;
  if (diff > max / 2) diff -= max;
  if (diff < -max / 2) diff += max;
  return (((a + diff * alpha) % max) + max) % max;
}

self.onmessage = (e: MessageEvent<WorkerInMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'reset':
      buffer.length = 0;
      break;
    case 'snapshot':
      buffer.push(msg.snap);
      if (buffer.length > 30) buffer.shift();
      break;
    case 'compute': {
      const first = buffer[0];
      const last = buffer[buffer.length - 1];
      if (!first || !last) return;

      const renderTime = msg.now - msg.delayMs;
      let s0 = first;
      let s1 = last;

      for (let i = 0; i < buffer.length - 1; i++) {
        const curr = buffer[i];
        const next = buffer[i + 1];
        if (curr && next && curr.receivedAt <= renderTime && next.receivedAt >= renderTime) {
          s0 = curr;
          s1 = next;
          break;
        }
      }

      const span = s1.receivedAt - s0.receivedAt;
      const alpha = span > 0 ? Math.max(0, Math.min(1, (renderTime - s0.receivedAt) / span)) : 1;

      const s0Ships = new Map<PlayerId, ShipSnapshot>();
      const s0Asteroids = new Map<number, AsteroidSnapshot>();
      for (const ent of s0.entities) {
        if (ent.kind === 'ship') s0Ships.set(ent.id, ent);
        else if (ent.kind === 'asteroid') s0Asteroids.set(ent.id, ent);
      }

      const otherShips: Array<{ id: PlayerId; x: number; y: number; angle: number; hp: number }> = [];
      const asteroids: Array<{ x: number; y: number; radius: number }> = [];
      const remoteBullets: Array<{ x: number; y: number }> = [];

      for (const ent of s1.entities) {
        switch (ent.kind) {
          case 'ship': {
            if (ent.id === msg.myPlayerId) break;
            const start = s0Ships.get(ent.id) ?? ent;
            otherShips.push({
              id: ent.id,
              x: lerpWrap(start.pos.x, ent.pos.x, WORLD_WIDTH, alpha),
              y: lerpWrap(start.pos.y, ent.pos.y, WORLD_HEIGHT, alpha),
              angle: ent.angle,
              hp: ent.hp
            });
            break;
          }
          case 'asteroid': {
            const start = s0Asteroids.get(ent.id) ?? ent;
            asteroids.push({
              x: lerpWrap(start.pos.x, ent.pos.x, WORLD_WIDTH, alpha),
              y: lerpWrap(start.pos.y, ent.pos.y, WORLD_HEIGHT, alpha),
              radius: ent.radius
            });
            break;
          }
          case 'bullet': {
            const b: BulletSnapshot = ent;
            if (b.ownerId !== msg.myPlayerId) {
              remoteBullets.push({ x: b.pos.x, y: b.pos.y });
            }
            break;
          }
          default:
            assertNever(ent);
        }
      }

      const frame: InterpolatedFrame = {
        otherShips,
        asteroids,
        remoteBullets,
        latestReceivedAt: s1.receivedAt
      };
      self.postMessage(frame);
      break;
    }
    default:
      assertNever(msg);
  }
};