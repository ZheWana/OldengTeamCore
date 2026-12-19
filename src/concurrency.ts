/** Reserve a slot before invoking callbacks. Each owner has its own queue;
 * a rejected job rejects only its caller and never blocks the next job. */
export class SyncQueue {
  private tail: Promise<void> = Promise.resolve();
  private count = 0;

  get busy(): boolean { return this.count !== 0; }
  get idle(): Promise<void> { return this.tail; }

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.count++;
    const result = this.tail.then(operation).finally(() => { this.count--; });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** Stop claiming work on failure, but drain in-flight writers before releasing the caller's lock. */
export async function runWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let index = 0;
  let failure: { error: unknown } | undefined;
  const runners = Array.from({ length: concurrency }, async () => {
    while (!failure && index < items.length) {
      const current = items[index++];
      try { await worker(current); }
      catch (error) { failure ??= { error }; }
    }
  });
  await Promise.all(runners);
  if (failure) throw failure.error;
}
