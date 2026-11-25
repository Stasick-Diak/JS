import {
  PROTOCOL_VERSION,
  MSG_TYPE,
  type WorldSnapshot,
  type ServerJsonMessage,
  type ClientMessage,
  decodeSnapshot
} from 'shared';

export class GameSocket extends EventTarget {
  private readonly url: string;
  private ws: WebSocket | null = null;
  private readonly queue: string[] = [];
  private reconnectDelay = 500;
  private readonly maxDelay = 10000;
  private shouldReconnect = true;

  public rtt = 0;
  public bytesIn = 0;
  public bytesOut = 0;
  private pingTimer: number | null = null;

  constructor(url: string) {
    super();
    this.url = url;
    this.connect();
  }

  connect(): void {
    this.ws = new WebSocket(this.url);
    this.ws.binaryType = 'arraybuffer';

    this.ws.addEventListener('open', () => {
      this.reconnectDelay = 500;
      this.dispatchEvent(new Event('open'));

      while (this.queue.length > 0 && this.ws && this.ws.readyState === WebSocket.OPEN) {
        const item = this.queue.shift();
        if (item !== undefined) {
          this.bytesOut += item.length;
          this.ws.send(item);
        }
      }

      this.pingTimer = window.setInterval(() => this.sendPing(), 1000);
    });

    this.ws.addEventListener('message', (e: MessageEvent<unknown>) => {
      if (e.data instanceof ArrayBuffer) {
        this.bytesIn += e.data.byteLength;
        if (e.data.byteLength < 2) return;
        const view = new DataView(e.data);
        const type = view.getUint8(1);

        if (type === MSG_TYPE.PONG && e.data.byteLength >= 10) {
          const sentAt = view.getFloat64(2, true);
          this.rtt = Math.max(0, Math.round(performance.now() - sentAt));
          return;
        }

        if (type === MSG_TYPE.SNAPSHOT) {
          const snap = decodeSnapshot(e.data);
          if (snap) {
            this.dispatchEvent(new CustomEvent<WorldSnapshot>('snapshot', { detail: snap }));
          }
        }
        return;
      }

      if (typeof e.data === 'string') {
        this.bytesIn += e.data.length;
        try {
          const parsed = JSON.parse(e.data) as ServerJsonMessage; // повідомлення від нашого довіреного сервера
          if (parsed.type === 'snapshot') {
            this.dispatchEvent(new CustomEvent<WorldSnapshot>('snapshot', { detail: parsed }));
          } else {
            this.dispatchEvent(new CustomEvent<ServerJsonMessage>('message', { detail: parsed }));
          }
        } catch (err: unknown) {
          console.warn('Bad WS JSON:', err);
        }
      }
    });

    this.ws.addEventListener('close', () => {
      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      this.dispatchEvent(new Event('close'));
      if (this.shouldReconnect) {
        window.setTimeout(() => this.connect(), this.reconnectDelay);
        this.reconnectDelay = Math.min(this.maxDelay, this.reconnectDelay * 2);
      }
    });
  }

  sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const buf = new ArrayBuffer(10);
    const view = new DataView(buf);
    view.setUint8(0, PROTOCOL_VERSION);
    view.setUint8(1, MSG_TYPE.PING);
    view.setFloat64(2, performance.now(), true);
    this.sendBinary(buf);
  }

  sendBinary(arrayBuffer: ArrayBuffer): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.bytesOut += arrayBuffer.byteLength;
      this.ws.send(arrayBuffer);
    }
  }

  send(payload: ClientMessage): void {
    const raw = JSON.stringify(payload);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.bytesOut += raw.length;
      this.ws.send(raw);
    } else {
      this.queue.push(raw);
    }
  }

  close(): void {
    this.shouldReconnect = false;
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    if (this.ws) this.ws.close();
  }
}