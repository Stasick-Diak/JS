import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createLogger } from './logger.js';
import { ServerMetrics } from './metrics.js';
import { Room } from './room.js';

class MockWebSocket extends EventEmitter {
  public readyState = 1;
  public bufferedAmount = 0;
  public sent: Array<string | ArrayBuffer> = [];
  public closedCode: number | null = null;
  public closedReason = '';

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedCode = code ?? 1000;
    this.closedReason = reason ?? '';
    this.readyState = 3;
  }
}

describe('Server Room, Rate Limit & Protocol Enforcement', () => {
  const roomsToCleanup: Room[] = [];
  const silentLogger = createLogger('silent');

  afterEach(() => {
    while (roomsToCleanup.length > 0) {
      const r = roomsToCleanup.pop();
      r?.shutdown('test cleanup');
    }
  });

  it('enforces maxPlayers limit and closes excess connections with 4003', () => {
    const room = new Room('r-max', 'Test', 2, silentLogger, new ServerMetrics());
    roomsToCleanup.push(room);

    const ws1 = new MockWebSocket();
    const ws2 = new MockWebSocket();
    const ws3 = new MockWebSocket();

    expect(room.addClient(ws1 as never, 'P1')).toBe(true);
    expect(room.addClient(ws2 as never, 'P2')).toBe(true);
    expect(room.addClient(ws3 as never, 'P3')).toBe(false);
    expect(ws3.closedCode).toBe(4003);
  });

  it('closes connection with 1007 on malformed JSON without throwing', () => {
    const room = new Room('r-json', 'Test', 4, silentLogger, new ServerMetrics());
    roomsToCleanup.push(room);

    const ws = new MockWebSocket();
    room.addClient(ws as never, 'P1');
    room.handleMessage(ws as never, Buffer.from('{broken_json'), false);

    expect(ws.closedCode).toBe(1007);
  });

  it('closes connection with 1007 on Zod schema violation', () => {
    const room = new Room('r-zod', 'Test', 4, silentLogger, new ServerMetrics());
    roomsToCleanup.push(room);

    const ws = new MockWebSocket();
    room.addClient(ws as never, 'P1');
    room.handleMessage(ws as never, Buffer.from(JSON.stringify({ type: 'chat', text: '' })), false);

    expect(ws.closedCode).toBe(1007);
  });

  it('enforces rate limit (>65 msg/s) and closes connection with 4008', () => {
    const room = new Room('r-rate', 'Test', 4, silentLogger, new ServerMetrics());
    roomsToCleanup.push(room);

    const ws = new MockWebSocket();
    room.addClient(ws as never, 'Spammer');

    const payload = Buffer.from(JSON.stringify({ type: 'set_protocol', binary: true }));
    for (let i = 0; i < 70; i++) {
      room.handleMessage(ws as never, payload, false);
    }

    expect(ws.closedCode).toBe(4008);
  });

  it('broadcasts chat messages to all clients in room', () => {
    const room = new Room('r-chat', 'Test', 4, silentLogger, new ServerMetrics());
    roomsToCleanup.push(room);

    const ws1 = new MockWebSocket();
    const ws2 = new MockWebSocket();
    room.addClient(ws1 as never, 'Alice');
    room.addClient(ws2 as never, 'Bob');

    room.handleMessage(ws1 as never, Buffer.from(JSON.stringify({ type: 'chat', text: 'GG!' })), false);

    const bobMessages = ws2.sent.filter((m): m is string => typeof m === 'string');
    expect(bobMessages.some((m) => m.includes('"type":"chat"') && m.includes('GG!'))).toBe(true);
  });
});