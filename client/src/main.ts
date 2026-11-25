import {
  WORLD_WIDTH,
  WORLD_HEIGHT,
  FIXED_DT,
  ObjectPool,
  type PlayerId,
  type PlayerInput,
  type WorldSnapshot,
  type ShipSnapshot,
  type ServerJsonMessage,
  type MutableShipState,
  asPlayerId,
  asInputSeq,
  integrateShip,
  encodeInput,
  assertNever
} from 'shared';
import { Lobby, type RoomInfo, type JoinRoomDetail } from './lobby.js';
import { GameSocket } from './net/socket.js';
import { reconcileWithServer } from './prediction.js';
import type { InterpolatedFrame, TimedSnapshot, WorkerInMessage } from './workers/interp.worker.js';

function getRequiredEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

const loaderScreen = getRequiredEl<HTMLElement>('loader-screen');
const loaderStatus = getRequiredEl<HTMLElement>('loader-status');

interface SpriteMap {
  ship?: HTMLImageElement;
  asteroid?: HTMLImageElement;
}

async function loadAssets(): Promise<SpriteMap> {
  const assets: ReadonlyArray<{ key: keyof SpriteMap; url: string }> = [
    { key: 'ship', url: '/assets/ship.png' },
    { key: 'asteroid', url: '/assets/asteroid.png' }
  ];
  const loaded: SpriteMap = {};
  const results = await Promise.allSettled(
    assets.map(
      (item) =>
        new Promise<{ key: keyof SpriteMap; img: HTMLImageElement }>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve({ key: item.key, img });
          img.onerror = () => reject(new Error(`Missing ${item.url}`));
          img.src = item.url;
        })
    )
  );
  for (const res of results) {
    if (res.status === 'fulfilled') {
      loaded[res.value.key] = res.value.img;
    }
  }
  return loaded;
}

const chatPanel = getRequiredEl<HTMLElement>('chat-panel');
const netControls = getRequiredEl<HTMLElement>('net-controls');
const roomTitle = getRequiredEl<HTMLElement>('current-room-title');
const wsStatus = getRequiredEl<HTMLElement>('ws-status');
const playersBar = getRequiredEl<HTMLElement>('players-bar');
const chatMessages = getRequiredEl<HTMLElement>('chat-messages');
const chatForm = getRequiredEl<HTMLFormElement>('chat-form');
const chatInput = getRequiredEl<HTMLInputElement>('chat-input');
const btnLeave = getRequiredEl<HTMLButtonElement>('btn-leave');

const chkBinary = getRequiredEl<HTMLInputElement>('chk-binary');
const chkPrediction = getRequiredEl<HTMLInputElement>('chk-prediction');
const chkWorker = getRequiredEl<HTMLInputElement>('chk-worker');
const inpLag = getRequiredEl<HTMLInputElement>('inp-lag');
const inpLoss = getRequiredEl<HTMLInputElement>('inp-loss');
const btnSpawnBots = getRequiredEl<HTMLButtonElement>('btn-spawn-bots');

let activeSocket: GameSocket | null = null;
let currentRoomId: string | null = null;
let myPlayerId: PlayerId | null = null;
const rosterMap = new Map<PlayerId, string>();

interface BotHandle {
  socket: GameSocket;
  timer: number;
}
const activeBots: BotHandle[] = [];

function stopAllBots(): void {
  while (activeBots.length > 0) {
    const bot = activeBots.pop();
    if (bot) {
      clearInterval(bot.timer);
      bot.socket.close();
    }
  }
  btnSpawnBots.disabled = false;
  btnSpawnBots.textContent = 'Запустити 8 ботів (30с тест)';
}

function spawnEightBots(roomId: string): void {
  stopAllBots();
  btnSpawnBots.disabled = true;
  btnSpawnBots.textContent = '8 ботів активні...';

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws`;

  for (let i = 1; i <= 8; i++) {
    const botName = `Bot_${i}`;
    const sock = new GameSocket(wsUrl);
    let seq = 0;
    let angle = (i * Math.PI) / 4;

    sock.addEventListener('open', () => {
      sock.send({ type: 'join', roomId, name: botName });
      sock.send({ type: 'set_protocol', binary: true });
    });

    const timer = window.setInterval(() => {
      seq++;
      angle += 0.08 * (i % 2 === 0 ? 1 : -1);
      const buf = encodeInput({
        seq: asInputSeq(seq),
        thrust: true,
        fire: seq % 8 === 0,
        dash: seq % 90 === 0,
        angle,
        dt: FIXED_DT
      });
      sock.sendBinary(buf);
    }, 1000 / 30);

    activeBots.push({ socket: sock, timer });
  }
}

btnSpawnBots.addEventListener('click', () => {
  if (currentRoomId) {
    spawnEightBots(currentRoomId);
  }
});

const interpWorker = new Worker(new URL('./workers/interp.worker.ts', import.meta.url), { type: 'module' });
let workerFrame: InterpolatedFrame | null = null;
interpWorker.onmessage = (e: MessageEvent<InterpolatedFrame>) => {
  workerFrame = e.data;
};

const INTERP_DELAY_MS = 100;
const snapshotBuffer: TimedSnapshot[] = [];

const localShip: MutableShipState = {
  id: asPlayerId(0),
  name: 'Local',
  x: WORLD_WIDTH / 2,
  y: WORLD_HEIGHT / 2,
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

let smoothErrX = 0;
let smoothErrY = 0;
let lastCorrectionMag = 0;
let inputSeqCounter = 0;
const unackedInputs: PlayerInput[] = [];

interface LocalBullet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  ttl: number;
}
const bulletPool = new ObjectPool<LocalBullet>(
  () => ({ x: 0, y: 0, vx: 0, vy: 0, ttl: 0 }),
  (b) => {
    b.x = 0;
    b.y = 0;
    b.vx = 0;
    b.vy = 0;
    b.ttl = 0;
  },
  64
);
const localBullets: LocalBullet[] = [];

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
}
const particlePool = new ObjectPool<Particle>(
  () => ({ x: 0, y: 0, vx: 0, vy: 0, life: 0 }),
  (p) => {
    p.x = 0;
    p.y = 0;
    p.vx = 0;
    p.vy = 0;
    p.life = 0;
  },
  128
);
const particles: Particle[] = [];

function spawnExhaustParticle(x: number, y: number, angle: number): void {
  const p = particlePool.acquire();
  p.x = x - Math.cos(angle) * 14;
  p.y = y - Math.sin(angle) * 14;
  p.vx = -Math.cos(angle) * 120 + (Math.random() - 0.5) * 40;
  p.vy = -Math.sin(angle) * 120 + (Math.random() - 0.5) * 40;
  p.life = 0.25;
  particles.push(p);
}

const netStats = {
  rtt: 0,
  snapAgeMs: 0,
  bytesInPerSec: 0,
  bytesOutPerSec: 0,
  lastIn: 0,
  lastOut: 0,
  lastTickTime: performance.now(),
  historyRtt: [] as number[],
  historyCorr: [] as number[]
};

function appendChatMessage(html: string, className = 'msg-chat'): void {
  const div = document.createElement('div');
  div.className = className;
  div.innerHTML = html;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function escapeHtml(str: string): string {
  const map: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  };
  return str.replace(/[&<>"']/g, (m) => map[m] ?? m);
}

function onSnapshotReceived(snap: WorldSnapshot): void {
  const timed: TimedSnapshot = { ...snap, receivedAt: performance.now() };
  snapshotBuffer.push(timed);
  if (snapshotBuffer.length > 30) snapshotBuffer.shift();

  const workerMsg: WorkerInMessage = { type: 'snapshot', snap: timed };
  interpWorker.postMessage(workerMsg);

  if (myPlayerId === null) return;
  const serverMe = snap.entities.find(
    (e): e is ShipSnapshot => e.kind === 'ship' && e.id === myPlayerId
  );
  if (!serverMe) return;

  const rec = reconcileWithServer(
    localShip,
    serverMe,
    unackedInputs,
    chkPrediction.checked,
    smoothErrX,
    smoothErrY
  );
  lastCorrectionMag = rec.correctionMag;
  smoothErrX = rec.smoothErrX;
  smoothErrY = rec.smoothErrY;
}

function connectToRoom(playerName: string, room: RoomInfo, lobby: Lobby): void {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws`;

  if (activeSocket) activeSocket.close();
  stopAllBots();
  chatMessages.innerHTML = '';
  snapshotBuffer.length = 0;
  unackedInputs.length = 0;
  workerFrame = null;
  interpWorker.postMessage({ type: 'reset' } satisfies WorkerInMessage);
  myPlayerId = null;
  currentRoomId = room.id;

  roomTitle.textContent = room.name;
  chatPanel.classList.remove('hidden');
  netControls.classList.remove('hidden');

  const sock = new GameSocket(wsUrl);
  activeSocket = sock;

  sock.addEventListener('open', () => {
    wsStatus.textContent = '● Online';
    wsStatus.style.color = '#10b981';
    sock.send({ type: 'join', roomId: room.id, name: playerName });
    sock.send({ type: 'set_protocol', binary: chkBinary.checked });
  });

  sock.addEventListener('close', (e: Event) => {
    if (e instanceof CloseEvent && (e.code === 1001 || e.code === 4004)) {
      btnLeave.click();
      return;
    }
    wsStatus.textContent = '● Reconnecting...';
    wsStatus.style.color = '#f59e0b';
  });

  sock.addEventListener('snapshot', (e: Event) => {
    if (!(e instanceof CustomEvent)) return;
    const snap = e.detail as WorldSnapshot;
    const lag = Number(inpLag.value) || 0;
    if (lag > 0) {
      window.setTimeout(() => onSnapshotReceived(snap), lag / 2);
    } else {
      onSnapshotReceived(snap);
    }
  });

  sock.addEventListener('message', (e: Event) => {
    if (!(e instanceof CustomEvent)) return;
    const msg = e.detail as ServerJsonMessage;

    switch (msg.type) {
      case 'welcome':
        myPlayerId = msg.playerId;
        localShip.id = msg.playerId;
        rosterMap.clear();
        for (const p of msg.players) rosterMap.set(p.id, p.name);
        break;
      case 'system':
        appendChatMessage(escapeHtml(msg.text), 'msg-system');
        break;
      case 'chat':
        appendChatMessage(`<strong>${escapeHtml(msg.from)}:</strong> ${escapeHtml(msg.text)}`);
        break;
      case 'players':
        playersBar.textContent = `Гравці (${msg.list.length}): ${msg.list.join(', ')}`;
        rosterMap.clear();
        for (const p of msg.roster) rosterMap.set(p.id, p.name);
        break;
      case 'shutdown':
        appendChatMessage(`Сервер зупиняється: ${escapeHtml(msg.reason)}`, 'msg-system');
        btnLeave.click();
        break;
      case 'snapshot':
        onSnapshotReceived(msg);
        break;
      default:
        assertNever(msg);
    }
  });

  btnLeave.onclick = () => {
    stopAllBots();
    if (activeSocket) {
      activeSocket.close();
      activeSocket = null;
    }
    myPlayerId = null;
    currentRoomId = null;
    chatPanel.classList.add('hidden');
    netControls.classList.add('hidden');
    lobby.show();
  };
}

chkBinary.addEventListener('change', () => {
  if (activeSocket) {
    activeSocket.send({ type: 'set_protocol', binary: chkBinary.checked });
  }
});

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text || !activeSocket) return;
  activeSocket.send({ type: 'chat', text });
  chatInput.value = '';
});

function startGameLoop(sprites: SpriteMap): void {
  const canvas = getRequiredEl<HTMLCanvasElement>('gameCanvas');
  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) throw new Error('2D context unavailable');
  const ctx: CanvasRenderingContext2D = rawCtx;

  const viewTransform = { scale: 1, offsetX: 0, offsetY: 0 };

  function updateTransform(): void {
    viewTransform.scale = Math.min(window.innerWidth / WORLD_WIDTH, window.innerHeight / WORLD_HEIGHT);
    viewTransform.offsetX = (window.innerWidth - WORLD_WIDTH * viewTransform.scale) / 2;
    viewTransform.offsetY = (window.innerHeight - WORLD_HEIGHT * viewTransform.scale) / 2;
  }

  function resize(): void {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    updateTransform();
  }
  resize();
  window.addEventListener('resize', resize);

  let mouseWorldX = WORLD_WIDTH / 2;
  let mouseWorldY = WORLD_HEIGHT / 2;
  let isMouseDown = false;
  let isThrustKey = false;
  let dashQueued = false;

  window.addEventListener('mousemove', (e) => {
    mouseWorldX = (e.clientX - viewTransform.offsetX) / viewTransform.scale;
    mouseWorldY = (e.clientY - viewTransform.offsetY) / viewTransform.scale;
  });

  window.addEventListener('mousedown', (e) => {
    if (e.button === 0 && e.target === canvas) isMouseDown = true;
  });
  window.addEventListener('mouseup', (e) => {
    if (e.button === 0) isMouseDown = false;
  });

  window.addEventListener('keydown', (e) => {
    if (document.activeElement === chatInput) return;
    if (e.code === 'KeyW' || e.code === 'ArrowUp') isThrustKey = true;
    if (e.code === 'Space') dashQueued = true;
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyW' || e.code === 'ArrowUp') isThrustKey = false;
  });

  function computeMainThreadInterp(now: number): InterpolatedFrame | null {
    const first = snapshotBuffer[0];
    const last = snapshotBuffer[snapshotBuffer.length - 1];
    if (!first || !last) return null;

    const renderTime = now - INTERP_DELAY_MS;
    let s0 = first;
    let s1 = last;

    for (let i = 0; i < snapshotBuffer.length - 1; i++) {
      const curr = snapshotBuffer[i];
      const next = snapshotBuffer[i + 1];
      if (curr && next && curr.receivedAt <= renderTime && next.receivedAt >= renderTime) {
        s0 = curr;
        s1 = next;
        break;
      }
    }

    const span = s1.receivedAt - s0.receivedAt;
    const alpha = span > 0 ? Math.max(0, Math.min(1, (renderTime - s0.receivedAt) / span)) : 1;

    const lerpWrap = (a: number, b: number, max: number): number => {
      let diff = b - a;
      if (diff > max / 2) diff -= max;
      if (diff < -max / 2) diff += max;
      return (((a + diff * alpha) % max) + max) % max;
    };

    const otherShips: Array<{ id: PlayerId; x: number; y: number; angle: number; hp: number }> = [];
    const asteroids: Array<{ x: number; y: number; radius: number }> = [];
    const remoteBullets: Array<{ x: number; y: number }> = [];

    for (const ent of s1.entities) {
      if (ent.kind === 'ship' && ent.id !== myPlayerId) {
        const st = s0.entities.find((e): e is ShipSnapshot => e.kind === 'ship' && e.id === ent.id) ?? ent;
        otherShips.push({
          id: ent.id,
          x: lerpWrap(st.pos.x, ent.pos.x, WORLD_WIDTH),
          y: lerpWrap(st.pos.y, ent.pos.y, WORLD_HEIGHT),
          angle: ent.angle,
          hp: ent.hp
        });
      } else if (ent.kind === 'asteroid') {
        const st = s0.entities.find((e) => e.kind === 'asteroid' && e.id === ent.id) ?? ent;
        asteroids.push({
          x: lerpWrap(st.pos.x, ent.pos.x, WORLD_WIDTH),
          y: lerpWrap(st.pos.y, ent.pos.y, WORLD_HEIGHT),
          radius: ent.radius
        });
      } else if (ent.kind === 'bullet' && ent.ownerId !== myPlayerId) {
        remoteBullets.push({ x: ent.pos.x, y: ent.pos.y });
      }
    }

    return { otherShips, asteroids, remoteBullets, latestReceivedAt: s1.receivedAt };
  }

  let accumulator = 0;
  let lastTime = performance.now();

  function loop(now: number): void {
    requestAnimationFrame(loop);
    const frameDt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;
    accumulator += frameDt;

    if (chkWorker.checked && myPlayerId !== null) {
      interpWorker.postMessage({
        type: 'compute',
        now,
        myPlayerId,
        delayMs: INTERP_DELAY_MS
      } satisfies WorkerInMessage);
    }

    while (accumulator >= FIXED_DT) {
      accumulator -= FIXED_DT;

      if (myPlayerId !== null && activeSocket) {
        const dist = Math.hypot(mouseWorldY - localShip.y, mouseWorldX - localShip.x);
        const angle = Math.atan2(mouseWorldY - localShip.y, mouseWorldX - localShip.x);
        const thrust = isThrustKey || dist > 35;
        const fire = isMouseDown;
        const dash = dashQueued;
        dashQueued = false;

        inputSeqCounter++;
        const input: PlayerInput = {
          seq: asInputSeq(inputSeqCounter),
          thrust,
          fire,
          dash,
          angle,
          dt: FIXED_DT
        };

        unackedInputs.push(input);
        if (unackedInputs.length > 60) unackedInputs.shift();

        if (chkPrediction.checked) {
          if (thrust && localShip.hp > 0) {
            spawnExhaustParticle(localShip.x, localShip.y, angle);
          }
          if (fire && localShip.hp > 0 && localShip.fireCooldown <= 0) {
            const b = bulletPool.acquire();
            b.x = localShip.x + Math.cos(angle) * 20;
            b.y = localShip.y + Math.sin(angle) * 20;
            b.vx = Math.cos(angle) * 850 + localShip.vx * 0.2;
            b.vy = Math.sin(angle) * 850 + localShip.vy * 0.2;
            b.ttl = 1.1;
            localBullets.push(b);
          }
          integrateShip(localShip, input, FIXED_DT);
        }

        const lossChance = (Number(inpLoss.value) || 0) / 100;
        const lagMs = Number(inpLag.value) || 0;

        if (Math.random() >= lossChance) {
          const sendFn = (): void => {
            if (!activeSocket) return;
            if (chkBinary.checked) {
              activeSocket.sendBinary(encodeInput(input));
            } else {
              activeSocket.send({
                type: 'input',
                seq: input.seq,
                thrust: input.thrust,
                fire: input.fire,
                dash: input.dash,
                angle: input.angle,
                dt: input.dt
              });
            }
          };
          if (lagMs > 0) window.setTimeout(sendFn, lagMs / 2);
          else sendFn();
        }
      }

      for (let i = localBullets.length - 1; i >= 0; i--) {
        const b = localBullets[i];
        if (!b) continue;
        b.ttl -= FIXED_DT;
        if (b.ttl <= 0) {
          bulletPool.release(b);
          localBullets.splice(i, 1);
          continue;
        }
        b.x = (((b.x + b.vx * FIXED_DT) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
        b.y = (((b.y + b.vy * FIXED_DT) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
      }

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        if (!p) continue;
        p.life -= FIXED_DT;
        if (p.life <= 0) {
          particlePool.release(p);
          particles.splice(i, 1);
          continue;
        }
        p.x += p.vx * FIXED_DT;
        p.y += p.vy * FIXED_DT;
      }
    }

    const smoothFactor = Math.min(1, frameDt / 0.1);
    smoothErrX *= 1 - smoothFactor;
    smoothErrY *= 1 - smoothFactor;

    if (activeSocket && now - netStats.lastTickTime >= 250) {
      const elapsedSec = (now - netStats.lastTickTime) / 1000;
      netStats.bytesInPerSec = Math.round((activeSocket.bytesIn - netStats.lastIn) / elapsedSec);
      netStats.bytesOutPerSec = Math.round((activeSocket.bytesOut - netStats.lastOut) / elapsedSec);
      netStats.lastIn = activeSocket.bytesIn;
      netStats.lastOut = activeSocket.bytesOut;
      netStats.lastTickTime = now;
      netStats.rtt = activeSocket.rtt + (Number(inpLag.value) || 0);

      netStats.historyRtt.push(netStats.rtt);
      if (netStats.historyRtt.length > 60) netStats.historyRtt.shift();

      netStats.historyCorr.push(lastCorrectionMag);
      if (netStats.historyCorr.length > 60) netStats.historyCorr.shift();
    }

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);

    ctx.save();
    ctx.translate(viewTransform.offsetX, viewTransform.offsetY);
    ctx.scale(viewTransform.scale, viewTransform.scale);

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 3;
    ctx.strokeRect(0, 0, WORLD_WIDTH, WORLD_HEIGHT);

    const frame = chkWorker.checked ? workerFrame : computeMainThreadInterp(now);
    if (frame) {
      netStats.snapAgeMs = Math.round(now - frame.latestReceivedAt);

      for (const a of frame.asteroids) {
        ctx.beginPath();
        ctx.arc(a.x, a.y, a.radius, 0, Math.PI * 2);
        ctx.fillStyle = '#334155';
        ctx.fill();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      for (const b of frame.remoteBullets) {
        ctx.beginPath();
        ctx.arc(b.x, b.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#f43f5e';
        ctx.fill();
      }

      for (const other of frame.otherShips) {
        if (other.hp <= 0) continue;
        drawShip(
          ctx,
          other.x,
          other.y,
          other.angle,
          '#f43f5e',
          sprites.ship,
          rosterMap.get(other.id) ?? `Player #${other.id}`,
          other.hp
        );
      }
    }

    for (const p of particles) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(p.x - 2, p.y - 2, 4, 4);
    }

    for (const b of localBullets) {
      ctx.beginPath();
      ctx.arc(b.x, b.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
    }

    if (myPlayerId !== null && localShip.hp > 0) {
      const renderX = localShip.x + smoothErrX;
      const renderY = localShip.y + smoothErrY;
      drawShip(ctx, renderX, renderY, localShip.angle, '#10b981', sprites.ship, 'ВИ', localShip.hp);
    }

    ctx.restore();

    if (myPlayerId !== null) {
      drawHudAndNetgraph();
    }
  }

  function drawShip(
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    angle: number,
    color: string,
    sprite: HTMLImageElement | undefined,
    label: string,
    hp: number
  ): void {
    c.save();
    c.translate(x, y);

    c.fillStyle = '#e2e8f0';
    c.font = '12px monospace';
    c.textAlign = 'center';
    c.fillText(`${label} (${hp} HP)`, 0, -24);

    c.rotate(angle);
    if (sprite) {
      c.drawImage(sprite, -16, -16, 32, 32);
    } else {
      c.beginPath();
      c.moveTo(16, 0);
      c.lineTo(-10, -10);
      c.lineTo(-10, 10);
      c.closePath();
      c.fillStyle = color;
      c.fill();
    }
    c.restore();
  }

  function drawHudAndNetgraph(): void {
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 18px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`HP: ${localShip.hp} | Рахунок: ${localShip.score}`, 16, 30);

    const x = 16;
    const y = window.innerHeight - 135;
    const w = 285;
    const h = 120;

    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, w, h);

    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 12px monospace';
    ctx.fillText(`NETGRAPH (${chkBinary.checked ? 'BINARY' : 'JSON'} | ${chkWorker.checked ? 'Worker' : 'Main'})`, x + 10, y + 18);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '11px monospace';
    ctx.fillText(`RTT: ${netStats.rtt} мс | Вік знімка: ${netStats.snapAgeMs} мс`, x + 10, y + 36);
    ctx.fillText(`Трафік: ↓ ${netStats.bytesInPerSec} Б/с | ↑ ${netStats.bytesOutPerSec} Б/с`, x + 10, y + 52);
    ctx.fillText(`Pool bullets: ${bulletPool.available} | particles: ${particlePool.available}`, x + 10, y + 68);
  }

  requestAnimationFrame(loop);
}

void (async function init(): Promise<void> {
  loaderStatus.textContent = 'Завантаження спрайтів...';
  const sprites = await loadAssets();
  loaderScreen.classList.add('hidden');

  const lobby = new Lobby();
  lobby.show();
  startGameLoop(sprites);

  lobby.addEventListener('join', (e: Event) => {
    if (!(e instanceof CustomEvent)) return;
    const detail = e.detail as JoinRoomDetail;
    connectToRoom(detail.name, detail.room, lobby);
  });

  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js');
  }
})();