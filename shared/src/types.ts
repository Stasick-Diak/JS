import { z } from 'zod';

declare const brandSymbol: unique symbol;
export type Brand<T, TBrand extends string> = T & { readonly [brandSymbol]: TBrand };

export type PlayerId = Brand<number, 'PlayerId'>;
export type AsteroidId = Brand<number, 'AsteroidId'>;
export type Tick = Brand<number, 'Tick'>;
export type InputSeq = Brand<number, 'InputSeq'>;

export const asPlayerId = (n: number): PlayerId => n as PlayerId;
export const asAsteroidId = (n: number): AsteroidId => n as AsteroidId;
export const asTick = (n: number): Tick => n as Tick;
export const asInputSeq = (n: number): InputSeq => n as InputSeq;

export interface Vec2 {
  readonly x: number;
  readonly y: number;
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated union member: ${JSON.stringify(value)}`);
}

export const JoinMessageSchema = z.object({
  type: z.literal('join'),
  roomId: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(20)
});

export const ChatMessageSchema = z.object({
  type: z.literal('chat'),
  text: z.string().trim().min(1).max(500)
});

export const SetProtocolMessageSchema = z.object({
  type: z.literal('set_protocol'),
  binary: z.boolean()
});

export const JsonInputMessageSchema = z.object({
  type: z.literal('input'),
  seq: z.number().int().nonnegative(),
  thrust: z.boolean(),
  fire: z.boolean(),
  dash: z.boolean(),
  angle: z.number().finite(),
  dt: z.number().positive().max(0.5)
});

export const ClientMessageSchema = z.discriminatedUnion('type', [
  JoinMessageSchema,
  ChatMessageSchema,
  SetProtocolMessageSchema,
  JsonInputMessageSchema
]);

export type ValidatedClientMessage = z.infer<typeof ClientMessageSchema>;
export type ClientMessage = ValidatedClientMessage;

export interface PlayerInput {
  readonly seq: InputSeq;
  readonly thrust: boolean;
  readonly fire: boolean;
  readonly dash: boolean;
  readonly angle: number;
  readonly dt: number;
}

export interface ShipSnapshot {
  readonly kind: 'ship';
  readonly id: PlayerId;
  readonly lastAckSeq: InputSeq;
  readonly pos: Vec2;
  readonly vel: Vec2;
  readonly angle: number;
  readonly hp: number;
  readonly score: number;
}

export interface BulletSnapshot {
  readonly kind: 'bullet';
  readonly ownerId: PlayerId;
  readonly pos: Vec2;
}

export interface AsteroidSnapshot {
  readonly kind: 'asteroid';
  readonly id: AsteroidId;
  readonly pos: Vec2;
  readonly radius: number;
}

export type SnapshotEntity = ShipSnapshot | BulletSnapshot | AsteroidSnapshot;

export interface WorldSnapshot {
  readonly type: 'snapshot';
  readonly tick: Tick;
  readonly serverTime: number;
  readonly entities: readonly SnapshotEntity[];
}

export type ServerJsonMessage =
  | { readonly type: 'welcome'; readonly playerId: PlayerId; readonly roomId: string; readonly players: ReadonlyArray<{ id: PlayerId; name: string }> }
  | { readonly type: 'system'; readonly text: string }
  | { readonly type: 'chat'; readonly from: string; readonly text: string; readonly time: number }
  | { readonly type: 'players'; readonly list: readonly string[]; readonly roster: ReadonlyArray<{ id: PlayerId; name: string }> }
  | { readonly type: 'shutdown'; readonly reason: string }
  | WorldSnapshot;