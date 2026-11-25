import { performance } from 'node:perf_hooks';

export class ServerMetrics {
  public totalMessagesIn = 0;
  public totalBytesIn = 0;
  public totalBytesOut = 0;
  public lastTickDurationMs = 0;
  public maxTickDurationMs = 0;

  private lastWindowTime = performance.now();
  private windowMessages = 0;
  private windowBytesIn = 0;
  private windowBytesOut = 0;

  public messagesPerSec = 0;
  public bytesInPerSec = 0;
  public bytesOutPerSec = 0;

  private lastElu = performance.eventLoopUtilization();

  recordIncoming(bytes: number): void {
    this.totalMessagesIn++;
    this.totalBytesIn += bytes;
    this.windowMessages++;
    this.windowBytesIn += bytes;
  }

  recordOutgoing(bytes: number): void {
    this.totalBytesOut += bytes;
    this.windowBytesOut += bytes;
  }

  recordTick(durationMs: number): void {
    this.lastTickDurationMs = durationMs;
    if (durationMs > this.maxTickDurationMs) {
      this.maxTickDurationMs = durationMs;
    }

    const now = performance.now();
    const elapsedSec = (now - this.lastWindowTime) / 1000;
    if (elapsedSec >= 1.0) {
      this.messagesPerSec = Number((this.windowMessages / elapsedSec).toFixed(1));
      this.bytesInPerSec = Math.round(this.windowBytesIn / elapsedSec);
      this.bytesOutPerSec = Math.round(this.windowBytesOut / elapsedSec);
      this.windowMessages = 0;
      this.windowBytesIn = 0;
      this.windowBytesOut = 0;
      this.lastWindowTime = now;
    }
  }

  snapshot(activeRooms: number, activePlayers: number) {
    const currentElu = performance.eventLoopUtilization(this.lastElu);
    this.lastElu = performance.eventLoopUtilization();
    const mem = process.memoryUsage();

    return {
      uptimeSec: Math.round(process.uptime()),
      rooms: activeRooms,
      players: activePlayers,
      messagesPerSec: this.messagesPerSec,
      bytesInPerSec: this.bytesInPerSec,
      bytesOutPerSec: this.bytesOutPerSec,
      tickMs: {
        last: Number(this.lastTickDurationMs.toFixed(3)),
        max: Number(this.maxTickDurationMs.toFixed(3)),
        budget: 33.33
      },
      eventLoopUtilization: Number(currentElu.utilization.toFixed(4)),
      memoryMb: {
        rss: Number((mem.rss / 1024 / 1024).toFixed(2)),
        heapUsed: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
        heapTotal: Number((mem.heapTotal / 1024 / 1024).toFixed(2))
      }
    };
  }
}