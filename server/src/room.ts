import type { WebSocket } from 'ws';
import {
  GameSimulation,
  FIXED_DT,
  PROTOCOL_VERSION,
  MSG_TYPE,
  type PlayerId,
  type ServerJsonMessage,
  asPlayerId,
  asInputSeq,
  decodeInput,
  encodeSnapshot,
  parseClientMessage,
  assertNever
} from 'shared';
import type { AppLogger } from './logger.js';
import type { ServerMetrics } from './metrics.js';

interface ClientSession {
  ws: WebSocket;
  id: PlayerId;
  name: string;
  useBinary: boolean;
  msgCount: number;
  windowStart: number;
}

export class Room {
  public readonly id: string;
  public readonly name: string;
  public readonly maxPlayers: number;
  private readonly sim: GameSimulation;
  private readonly clients = new Map<WebSocket, ClientSession>();
  private nextPlayerSeq = 1;
  private readonly logger: AppLogger;
  private readonly metrics: ServerMetrics;
  private readonly tickTimer: NodeJS.Timeout;
  private readonly onEmptyCallback: ((roomId: string) => void) | undefined;

  constructor(
    id: string,
    name: string,
    maxPlayers: number,
    logger: AppLogger,
    metrics: ServerMetrics,
    onEmptyCallback?: (roomId: string) => void
  ) {
    this.id = id;
    this.name = name;
    this.maxPlayers = maxPlayers;
    this.logger = logger.child({ roomId: id });
    this.metrics = metrics;
    this.onEmptyCallback = onEmptyCallback;
    this.sim = new GameSimulation(Date.now() & 0xffff);

    this.tickTimer = setInterval(() => this.tick(), 1000 / 30);
    this.logger.info({ roomName: name, maxPlayers }, 'Room created');
  }

  get playerCount(): number {
    return this.clients.size;
  }

  addClient(ws: WebSocket, rawName: string): boolean {
    if (this.clients.size >= this.maxPlayers) {
      ws.close(4003, 'Room is full');
      return false;
    }

    const playerId = asPlayerId(this.nextPlayerSeq++);
    const cleanName = rawName.trim().slice(0, 20) || `Pilot_${playerId}`;

    const session: ClientSession = {
      ws,
      id: playerId,
      name: cleanName,
      useBinary: true,
      msgCount: 0,
      windowStart: Date.now()
    };

    this.clients.set(ws, session);
    this.sim.addShip(playerId, cleanName);

    const pLog = this.logger.child({ playerId });
    pLog.info({ playerName: cleanName }, 'Player joined room');

    this.sendJson(ws, {
      type: 'welcome',
      playerId,
      roomId: this.id,
      players: this.getRoster()
    });

    this.broadcastJson({ type: 'system', text: `${cleanName} приєднався до бою` });
    this.broadcastPlayers();
    return true;
  }

  removeClient(ws: WebSocket): void {
    const session = this.clients.get(ws);
    if (!session) return;

    this.clients.delete(ws);
    this.sim.removeShip(session.id);

    this.logger.info({ playerId: session.id, playerName: session.name }, 'Player left room');
    this.broadcastJson({ type: 'system', text: `${session.name} залишив бій` });
    this.broadcastPlayers();

    if (this.clients.size === 0 && this.onEmptyCallback) {
      this.onEmptyCallback(this.id);
    }
  }

  handleMessage(ws: WebSocket, rawData: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void {
    const session = this.clients.get(ws);
    if (!session) return;

    const byteLen = Array.isArray(rawData)
      ? rawData.reduce((acc, b) => acc + b.byteLength, 0)
      : rawData.byteLength;
    this.metrics.recordIncoming(byteLen);

    const now = Date.now();
    if (now - session.windowStart >= 1000) {
      session.windowStart = now;
      session.msgCount = 0;
    }
    session.msgCount++;
    if (session.msgCount > 65) {
      this.logger.warn({ playerId: session.id, rate: session.msgCount }, 'Rate limit exceeded, disconnecting client');
      ws.close(4008, 'Rate limit exceeded');
      return;
    }

    if (isBinary) {
      const ab = this.toArrayBuffer(rawData);
      if (ab.byteLength >= 10) {
        const view = new DataView(ab);
        if (view.getUint8(0) === PROTOCOL_VERSION && view.getUint8(1) === MSG_TYPE.PING) {
          const pong = new ArrayBuffer(10);
          const pView = new DataView(pong);
          pView.setUint8(0, PROTOCOL_VERSION);
          pView.setUint8(1, MSG_TYPE.PONG);
          pView.setFloat64(2, view.getFloat64(2, true), true);
          if (ws.readyState === 1) {
            ws.send(pong);
            this.metrics.recordOutgoing(pong.byteLength);
          }
          return;
        }
      }

      const input = decodeInput(ab);
      if (!input) {
        this.logger.warn({ playerId: session.id }, 'Malformed binary frame');
        ws.close(1007, 'Invalid binary frame');
        return;
      }
      this.sim.queueInput(session.id, input);
      return;
    }

    let parsedJson: unknown;
    try {
      const text = Buffer.isBuffer(rawData)
        ? rawData.toString('utf8')
        : Buffer.from(this.toArrayBuffer(rawData)).toString('utf8');
      parsedJson = JSON.parse(text);
    } catch {
      this.logger.warn({ playerId: session.id }, 'Invalid JSON payload');
      ws.close(1007, 'Malformed JSON');
      return;
    }

    const msg = parseClientMessage(parsedJson);
    if (!msg) {
      this.logger.warn({ playerId: session.id }, 'Zod schema validation failed');
      ws.close(1007, 'Invalid message schema');
      return;
    }

    switch (msg.type) {
      case 'join':
        break;
      case 'set_protocol':
        session.useBinary = msg.binary;
        break;
      case 'chat': {
        const cleanText = msg.text.trim().slice(0, 500);
        if (cleanText.length > 0) {
          this.broadcastJson({
            type: 'chat',
            from: session.name,
            text: cleanText,
            time: Date.now()
          });
        }
        break;
      }
      case 'input':
        this.sim.queueInput(session.id, {
          seq: asInputSeq(msg.seq),
          thrust: msg.thrust,
          fire: msg.fire,
          dash: msg.dash,
          angle: msg.angle,
          dt: msg.dt
        });
        break;
      default:
        assertNever(msg);
    }
  }

  private toArrayBuffer(data: Buffer | ArrayBuffer | Buffer[]): ArrayBuffer {
    if (data instanceof ArrayBuffer) return data;
    if (Buffer.isBuffer(data)) {
      const ab = new ArrayBuffer(data.byteLength);
      new Uint8Array(ab).set(data);
      return ab;
    }
    const total = data.reduce((sum, buf) => sum + buf.byteLength, 0);
    const ab = new ArrayBuffer(total);
    const view = new Uint8Array(ab);
    let offset = 0;
    for (const buf of data) {
      view.set(buf, offset);
      offset += buf.byteLength;
    }
    return ab;
  }

  private tick(): void {
    const t0 = performance.now();
    this.sim.step(FIXED_DT);
    const snapshot = this.sim.getSnapshot(Date.now());
    const binPayload = encodeSnapshot(snapshot);
    let jsonPayload: string | null = null;

    for (const [ws, session] of this.clients.entries()) {
      if (ws.readyState !== 1) continue;
      if (ws.bufferedAmount > 65536) continue;

      if (session.useBinary) {
        ws.send(binPayload);
        this.metrics.recordOutgoing(binPayload.byteLength);
      } else {
        if (!jsonPayload) jsonPayload = JSON.stringify(snapshot);
        ws.send(jsonPayload);
        this.metrics.recordOutgoing(Buffer.byteLength(jsonPayload));
      }
    }

    this.metrics.recordTick(performance.now() - t0);
  }

  private getRoster(): Array<{ id: PlayerId; name: string }> {
    const list: Array<{ id: PlayerId; name: string }> = [];
    for (const s of this.clients.values()) {
      list.push({ id: s.id, name: s.name });
    }
    return list;
  }

  private broadcastPlayers(): void {
    const roster = this.getRoster();
    this.broadcastJson({
      type: 'players',
      list: roster.map((r) => r.name),
      roster
    });
  }

  private sendJson(ws: WebSocket, msg: ServerJsonMessage): void {
    if (ws.readyState === 1) {
      const str = JSON.stringify(msg);
      ws.send(str);
      this.metrics.recordOutgoing(Buffer.byteLength(str));
    }
  }

  private broadcastJson(msg: ServerJsonMessage): void {
    const str = JSON.stringify(msg);
    const len = Buffer.byteLength(str);
    for (const ws of this.clients.keys()) {
      if (ws.readyState === 1) {
        ws.send(str);
        this.metrics.recordOutgoing(len);
      }
    }
  }

  shutdown(reason = 'Server shutting down'): void {
    clearInterval(this.tickTimer);
    this.broadcastJson({ type: 'shutdown', reason });
    for (const ws of this.clients.keys()) {
      ws.close(1001, reason);
    }
    this.clients.clear();
    this.logger.info('Room shut down cleanly');
  }
}