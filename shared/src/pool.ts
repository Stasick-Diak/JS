export class ObjectPool<T> {
  private readonly free: T[] = [];
  private readonly factory: () => T;
  private readonly resetFn: (item: T) => void;
  public totalCreated = 0;

  constructor(factory: () => T, resetFn: (item: T) => void, prewarm = 0) {
    this.factory = factory;
    this.resetFn = resetFn;
    for (let i = 0; i < prewarm; i++) {
      this.free.push(this.createItem());
    }
  }

  private createItem(): T {
    this.totalCreated++;
    return this.factory();
  }

  acquire(): T {
    const item = this.free.pop() ?? this.createItem();
    this.resetFn(item);
    return item;
  }

  release(item: T): void {
    this.free.push(item);
  }

  get available(): number {
    return this.free.length;
  }
}