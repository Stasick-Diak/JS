import {
  ClientMessageSchema,
  type ValidatedClientMessage,
  type PlayerInput,
  type WorldSnapshot,
  type SnapshotEntity,
  asPlayerId,
  asAsteroidId,
  asTick,
  asInputSeq
} from './types.js';

export const PROTOCOL_VERSION = 1;

export const MSG_TYPE = {
  INPUT: 1,
  SNAPSHOT: 2,
  PING: 3,
  PONG: 4
} as const;

export function parseClientMessage(raw: unknown): ValidatedClientMessage | null {
  const res = ClientMessageSchema.safeParse(raw);
  return res.success ? res.data : null;
}

export function packAngle(rad: number): number {
  const norm = Math.atan2(Math.sin(rad), Math.cos(rad));
  const scaled = Math.round((norm / Math.PI) * 32767);
  return Math.max(-32767, Math.min(32767, scaled));
}

export function unpackAngle(packed: number): number {
  return (packed / 32767) * Math.PI;
}

const INPUT_BYTE_LEN = 12;

export function encodeInput(input: PlayerInput): ArrayBuffer {
  const buf = new ArrayBuffer(INPUT_BYTE_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MSG_TYPE.INPUT);
  let flags = 0;
  if (input.thrust) flags |= 1;
  if (input.fire) flags |= 2;
  if (input.dash) flags |= 4;
  view.setUint8(2, flags);
  view.setUint32(3, input.seq, true);
  view.setInt16(7, packAngle(input.angle), true);
  view.setUint16(9, Math.min(65535, Math.round(input.dt * 1000)), true);
  view.setUint8(11, 0);
  return buf;
}

export function decodeInput(buf: ArrayBuffer): PlayerInput | null {
  if (buf.byteLength !== INPUT_BYTE_LEN) return null;
  const view = new DataView(buf);
  if (view.getUint8(0) !== PROTOCOL_VERSION) return null;
  if (view.getUint8(1) !== MSG_TYPE.INPUT) return null;

  const flags = view.getUint8(2);
  const seq = view.getUint32(3, true);
  const packedAngle = view.getInt16(7, true);
  const dtMs = view.getUint16(9, true);
  const dt = dtMs / 1000;
  if (dt <= 0 || dt > 0.5) return null;

  return {
    seq: asInputSeq(seq),
    thrust: (flags & 1) !== 0,
    fire: (flags & 2) !== 0,
    dash: (flags & 4) !== 0,
    angle: unpackAngle(packedAngle),
    dt
  };
}

export function encodeSnapshot(snap: WorldSnapshot): ArrayBuffer {
  let shipsCount = 0;
  let bulletsCount = 0;
  let asteroidsCount = 0;

  for (const ent of snap.entities) {
    if (ent.kind === 'ship') shipsCount++;
    else if (ent.kind === 'bullet') bulletsCount++;
    else if (ent.kind === 'asteroid') asteroidsCount++;
  }

  const totalBytes = 13 + shipsCount * 27 + bulletsCount * 10 + asteroidsCount * 11;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);

  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MSG_TYPE.SNAPSHOT);
  view.setUint32(2, snap.tick, true);
  view.setUint32(6, snap.serverTime >>> 0, true);
  view.setUint8(10, shipsCount);
  view.setUint8(11, bulletsCount);
  view.setUint8(12, asteroidsCount);

  let offset = 13;

  for (const ent of snap.entities) {
    if (ent.kind === 'ship') {
      view.setUint16(offset, ent.id, true);
      view.setUint32(offset + 2, ent.lastAckSeq, true);
      view.setFloat32(offset + 6, ent.pos.x, true);
      view.setFloat32(offset + 10, ent.pos.y, true);
      view.setFloat32(offset + 14, ent.vel.x, true);
      view.setFloat32(offset + 18, ent.vel.y, true);
      view.setInt16(offset + 22, packAngle(ent.angle), true);
      view.setUint8(offset + 24, Math.max(0, Math.min(255, Math.round(ent.hp))));
      view.setUint16(offset + 25, Math.max(0, Math.min(65535, Math.round(ent.score))), true);
      offset += 27;
    }
  }

  for (const ent of snap.entities) {
    if (ent.kind === 'bullet') {
      view.setUint16(offset, ent.ownerId, true);
      view.setFloat32(offset + 2, ent.pos.x, true);
      view.setFloat32(offset + 6, ent.pos.y, true);
      offset += 10;
    }
  }

  for (const ent of snap.entities) {
    if (ent.kind === 'asteroid') {
      view.setUint16(offset, ent.id, true);
      view.setFloat32(offset + 2, ent.pos.x, true);
      view.setFloat32(offset + 6, ent.pos.y, true);
      view.setUint8(offset + 10, Math.max(1, Math.min(255, Math.round(ent.radius))));
      offset += 11;
    }
  }

  return buf;
}

export function decodeSnapshot(buf: ArrayBuffer): WorldSnapshot | null {
  if (buf.byteLength < 13) return null;
  const view = new DataView(buf);
  if (view.getUint8(0) !== PROTOCOL_VERSION) return null;
  if (view.getUint8(1) !== MSG_TYPE.SNAPSHOT) return null;

  const tick = view.getUint32(2, true);
  const serverTime = view.getUint32(6, true);
  const shipsCount = view.getUint8(10);
  const bulletsCount = view.getUint8(11);
  const asteroidsCount = view.getUint8(12);

  const expectedLen = 13 + shipsCount * 27 + bulletsCount * 10 + asteroidsCount * 11;
  if (buf.byteLength !== expectedLen) return null;

  const entities: SnapshotEntity[] = [];
  let offset = 13;

  for (let i = 0; i < shipsCount; i++) {
    const id = asPlayerId(view.getUint16(offset, true));
    const lastAckSeq = asInputSeq(view.getUint32(offset + 2, true));
    const x = view.getFloat32(offset + 6, true);
    const y = view.getFloat32(offset + 10, true);
    const vx = view.getFloat32(offset + 14, true);
    const vy = view.getFloat32(offset + 18, true);
    const packedAngle = view.getInt16(offset + 22, true);
    const hp = view.getUint8(offset + 24);
    const score = view.getUint16(offset + 25, true);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(vx) || !Number.isFinite(vy)) {
      return null;
    }

    entities.push({
      kind: 'ship',
      id,
      lastAckSeq,
      pos: { x, y },
      vel: { x: vx, y: vy },
      angle: unpackAngle(packedAngle),
      hp,
      score
    });
    offset += 27;
  }

  for (let i = 0; i < bulletsCount; i++) {
    const ownerId = asPlayerId(view.getUint16(offset, true));
    const x = view.getFloat32(offset + 2, true);
    const y = view.getFloat32(offset + 6, true);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    entities.push({
      kind: 'bullet',
      ownerId,
      pos: { x, y }
    });
    offset += 10;
  }

  for (let i = 0; i < asteroidsCount; i++) {
    const id = asAsteroidId(view.getUint16(offset, true));
    const x = view.getFloat32(offset + 2, true);
    const y = view.getFloat32(offset + 6, true);
    const radius = view.getUint8(offset + 10);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    entities.push({
      kind: 'asteroid',
      id,
      pos: { x, y },
      radius
    });
    offset += 11;
  }

  return {
    type: 'snapshot',
    tick: asTick(tick),
    serverTime,
    entities
  };
}