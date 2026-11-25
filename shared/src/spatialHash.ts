export interface SpatialItem {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

export class SpatialHash<T extends SpatialItem> {
  private readonly cellSize: number;
  private readonly buckets = new Map<number, T[]>();
  private readonly bucketPool: T[][] = [];
  private readonly queryResult: T[] = [];

  constructor(cellSize = 100) {
    this.cellSize = cellSize;
  }

  private hashCoords(cx: number, cy: number): number {
    return ((cx & 0xffff) << 16) | (cy & 0xffff);
  }

  clear(): void {
    for (const bucket of this.buckets.values()) {
      bucket.length = 0;
      this.bucketPool.push(bucket);
    }
    this.buckets.clear();
  }

  insert(item: T): void {
    const minCx = Math.floor((item.x - item.radius) / this.cellSize);
    const maxCx = Math.floor((item.x + item.radius) / this.cellSize);
    const minCy = Math.floor((item.y - item.radius) / this.cellSize);
    const maxCy = Math.floor((item.y + item.radius) / this.cellSize);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = this.hashCoords(cx, cy);
        let bucket = this.buckets.get(key);
        if (!bucket) {
          bucket = this.bucketPool.pop() ?? [];
          this.buckets.set(key, bucket);
        }
        bucket.push(item);
      }
    }
  }

  query(x: number, y: number, radius: number): readonly T[] {
    this.queryResult.length = 0;
    const minCx = Math.floor((x - radius) / this.cellSize);
    const maxCx = Math.floor((x + radius) / this.cellSize);
    const minCy = Math.floor((y - radius) / this.cellSize);
    const maxCy = Math.floor((y + radius) / this.cellSize);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.buckets.get(this.hashCoords(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const candidate = bucket[i];
          if (candidate && !this.queryResult.includes(candidate)) {
            this.queryResult.push(candidate);
          }
        }
      }
    }
    return this.queryResult;
  }
}