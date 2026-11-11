export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Runs tasks sequentially per key (e.g. per chat thread) while different keys run concurrently.
 * A failing task never blocks the queue for later tasks.
 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  public run(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

/** Allows an action at most once per `intervalMs` for each key. */
export class Throttle {
  private readonly lastRun = new Map<string, number>();

  public constructor(private readonly intervalMs: number) {}

  public tryAcquire(key: string, now: number = Date.now()): boolean {
    const last = this.lastRun.get(key);
    if (last !== undefined && now - last < this.intervalMs) return false;
    this.lastRun.set(key, now);
    return true;
  }
}
