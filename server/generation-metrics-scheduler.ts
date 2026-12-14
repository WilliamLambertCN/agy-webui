export class GenerationMetricsScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private dirty = false;
  private closed = false;

  constructor(
    private readonly collect: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly delayMs = 50,
  ) {}

  schedule(): void {
    if (this.closed) return;
    this.dirty = true;
    if (!this.timer && !this.running) this.arm();
  }

  async flush(): Promise<void> {
    this.clearTimer();
    while (!this.closed && (this.running || this.dirty)) {
      if (this.running) await this.running;
      else await this.collectPending();
      this.clearTimer();
    }
  }

  dispose(): void {
    this.closed = true;
    this.dirty = false;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.collectPending();
    }, this.delayMs);
    this.timer.unref();
  }

  private collectPending(): Promise<void> {
    this.dirty = false;
    const running = Promise.resolve().then(this.collect).catch(this.onError).finally(() => {
      this.running = undefined;
      if (this.dirty && !this.closed) this.arm();
    });
    this.running = running;
    return running;
  }
}
