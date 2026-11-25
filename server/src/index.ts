import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { parseClientMessage } from 'shared';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { ServerMetrics } from './metrics.js';
import { Room } from './room.js';

const config = loadConfig();
const logger = createLogger(config.LOG_LEVEL);
const metrics = new ServerMetrics();

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception, terminating process');
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ reason }, 'Unhandled promise rejection, terminating process');
  process.exit(1);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDistDir = path.resolve(__dirname, '../../client/dist');

const CreateRoomBodySchema = z.object({
  name: z.string().trim().min(1).max(30),
  maxPlayers: z.number().int().min(2).max(64).default(config.MAX_PLAYERS_PER_ROOM)
});

const rooms = new Map<string, Room>();
const ipConnections = new Map<string, number>();
let isShuttingDown = false;

function getClientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0]?.trim() ?? 'unknown';
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function isOriginAllowed(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return true;
  if (config.ALLOWED_ORIGINS.includes('*')) return true;
  if (config.ALLOWED_ORIGINS.includes(originHeader)) return true;
  if (hostHeader && (originHeader === `https://${hostHeader}` || originHeader === `http://${hostHeader}`)) {
    return true;
  }
  return false;
}

function getTotalPlayers(): number {
  let count = 0;
  for (const r of rooms.values()) {
    count += r.playerCount;
  }
  return count;
}

function createRoom(name: string, maxPlayers: number, isDefault = false): Room | null {
  if (rooms.size >= config.MAX_ROOMS) return null;
  const id = `room-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const room = new Room(id, name, maxPlayers, logger, metrics, (emptyId) => {
    if (!isDefault && rooms.has(emptyId)) {
      const target = rooms.get(emptyId);
      target?.shutdown('Room empty');
      rooms.delete(emptyId);
    }
  });
  rooms.set(id, room);
  return room;
}

createRoom('Альфа Сектор', config.MAX_PLAYERS_PER_ROOM, true);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        gitSha: config.GIT_SHA,
        uptimeSec: Math.round(process.uptime())
      })
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/ready') {
    const canAccept = !isShuttingDown && rooms.size < config.MAX_ROOMS;
    res.writeHead(canAccept ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ready: canAccept,
        shuttingDown: isShuttingDown,
        rooms: rooms.size,
        players: getTotalPlayers()
      })
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(metrics.snapshot(rooms.size, getTotalPlayers())));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/rooms') {
    const list = Array.from(rooms.values()).map((r) => ({
      id: r.id,
      name: r.name,
      players: r.playerCount,
      max: r.maxPlayers
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/rooms') {
    if (isShuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Server is shutting down' }));
      return;
    }

    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = CreateRoomBodySchema.safeParse(JSON.parse(body));
        if (!parsed.success) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid room parameters' }));
          return;
        }
        const room = createRoom(parsed.data.name, parsed.data.maxPlayers, false);
        if (!room) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Max rooms limit reached' }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: room.id,
            name: room.name,
            players: room.playerCount,
            max: room.maxPlayers
          })
        );
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Malformed JSON' }));
      }
    });
    return;
  }

  const safePath = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.join(clientDistDir, safePath);
  if (filePath.startsWith(clientDistDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 4096
});

server.on('upgrade', (req, socket, head) => {
  if (isShuttingDown) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    socket.destroy();
    return;
  }

  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!isOriginAllowed(origin, host)) {
    logger.warn({ origin, host }, 'Rejected WebSocket handshake due to disallowed Origin');
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const ip = getClientIp(req);
  const currentConns = ipConnections.get(ip) ?? 0;
  if (currentConns >= config.MAX_CONNS_PER_IP) {
    logger.warn({ ip, currentConns }, 'Rejected WebSocket handshake due to IP connection limit');
    socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    ipConnections.set(ip, currentConns + 1);
    ws.once('close', () => {
      const left = (ipConnections.get(ip) ?? 1) - 1;
      if (left <= 0) ipConnections.delete(ip);
      else ipConnections.set(ip, left);
    });
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws: WebSocket) => {
  let joinedRoom: Room | null = null;

  const joinTimeout = setTimeout(() => {
    if (!joinedRoom && ws.readyState === 1) {
      ws.close(4001, 'Join timeout');
    }
  }, 5000);

  ws.on('message', (rawData: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    if (!joinedRoom) {
      if (isBinary) {
        ws.close(1007, 'Expected JSON join first');
        return;
      }
      try {
        const text = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : rawData.toString();
        const msg = parseClientMessage(JSON.parse(text));
        if (!msg || msg.type !== 'join') {
          ws.close(1007, 'First message must be join');
          return;
        }
        const room = rooms.get(msg.roomId);
        if (!room) {
          ws.close(4004, 'Room not found');
          return;
        }
        clearTimeout(joinTimeout);
        if (room.addClient(ws, msg.name)) {
          joinedRoom = room;
        }
      } catch {
        ws.close(1007, 'Invalid join JSON');
      }
      return;
    }

    joinedRoom.handleMessage(ws, rawData, isBinary);
  });

  ws.on('close', () => {
    clearTimeout(joinTimeout);
    if (joinedRoom) {
      joinedRoom.removeClient(ws);
      joinedRoom = null;
    }
  });
});

function gracefulShutdown(signal: string): void {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal }, 'Received shutdown signal, closing server gracefully');

  const forceTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out (>8s), forcing exit');
    process.exit(1);
  }, 8000);
  forceTimer.unref();

  for (const room of rooms.values()) {
    room.shutdown('Сервер перезавантажується');
  }
  rooms.clear();

  wss.close(() => {
    server.close(() => {
      logger.info('HTTP & WebSocket servers closed cleanly');
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(config.PORT, config.HOST, () => {
  logger.info({ port: config.PORT, host: config.HOST, gitSha: config.GIT_SHA }, 'Space Arcade server listening');
});