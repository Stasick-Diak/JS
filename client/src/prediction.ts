import {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  FIXED_DT,
  integrateShip,
  type MutableShipState,
  type PlayerInput,
  type ShipSnapshot
} from 'shared';

export interface ReconciliationResult {
  readonly correctionMag: number;
  readonly smoothErrX: number;
  readonly smoothErrY: number;
}

export function reconcileWithServer(
  localShip: MutableShipState,
  serverMe: ShipSnapshot,
  unackedInputs: PlayerInput[],
  predictionEnabled: boolean,
  prevSmoothX: number,
  prevSmoothY: number
): ReconciliationResult {
  while (unackedInputs.length > 0) {
    const first = unackedInputs[0];
    if (first && first.seq <= serverMe.lastAckSeq) {
      unackedInputs.shift();
    } else {
      break;
    }
  }

  if (!predictionEnabled) {
    localShip.x = serverMe.pos.x;
    localShip.y = serverMe.pos.y;
    localShip.vx = serverMe.vel.x;
    localShip.vy = serverMe.vel.y;
    localShip.angle = serverMe.angle;
    localShip.hp = serverMe.hp;
    localShip.score = serverMe.score;
    return { correctionMag: 0, smoothErrX: 0, smoothErrY: 0 };
  }

  const prevVisX = localShip.x + prevSmoothX;
  const prevVisY = localShip.y + prevSmoothY;

  localShip.x = serverMe.pos.x;
  localShip.y = serverMe.pos.y;
  localShip.vx = serverMe.vel.x;
  localShip.vy = serverMe.vel.y;
  localShip.hp = serverMe.hp;
  localShip.score = serverMe.score;

  for (const inp of unackedInputs) {
    integrateShip(localShip, inp, FIXED_DT);
  }

  let dx = prevVisX - localShip.x;
  let dy = prevVisY - localShip.y;
  if (dx > WORLD_WIDTH / 2) dx -= WORLD_WIDTH;
  if (dx < -WORLD_WIDTH / 2) dx += WORLD_WIDTH;
  if (dy > WORLD_HEIGHT / 2) dy -= WORLD_HEIGHT;
  if (dy < -WORLD_HEIGHT / 2) dy += WORLD_HEIGHT;

  const correctionMag = Math.hypot(dx, dy);
  if (correctionMag > 200) {
    return { correctionMag, smoothErrX: 0, smoothErrY: 0 };
  }
  return { correctionMag, smoothErrX: dx, smoothErrY: dy };
}