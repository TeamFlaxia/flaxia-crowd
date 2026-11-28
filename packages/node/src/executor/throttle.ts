/** Rolling window over which the busy ratio is estimated. */
export const THROTTLE_WINDOW_MS = 30_000;
/** Default slot budget. */
export const DEFAULT_WAIT_SLOT_MS = 30_000;

export class ThrottleBusyError extends Error {
  readonly retryable = true;
  constructor(
    readonly load: number,
    readonly maxLoad: number,
    readonly waitedMs: number,
  ) {
    super(
      `device is over its CPU budget (load ${load.toFixed(2)} > max ${maxLoad.toFixed(2)}) after waiting ${Math.round(waitedMs)}ms; task not started`,
    );
    this.name = 'ThrottleBusyError';
  }
}

export class CpuThrottle {
  private readonly maxLoad: number;
  private windowStart = performance.now();
  private windowBusyMs = 0;
  private lastLoad = 0;

  constructor(maxLoad = 0.15) {
    this.maxLoad = Math.max(0.05, Math.min(0.3, maxLoad));
  }

  markTaskComplete(durationMs: number): void {
    const now = performance.now();
    this.rollWindow(now);
    this.windowBusyMs += Math.max(0, durationMs);
    this.estimate(now);
  }

  beginWork(): void {}

  private rollWindow(now: number): void {
    if (now - this.windowStart > THROTTLE_WINDOW_MS) {
      this.windowStart = now;
      this.windowBusyMs = 0;
    }
  }

  private estimate(now = performance.now()): number {
    this.rollWindow(now);
    const elapsed = now - this.windowStart;
    if (elapsed <= 0) return 0;
    this.lastLoad = Math.min(1, Math.max(0, this.windowBusyMs / elapsed));
    return this.lastLoad;
  }

  async shouldPause(): Promise<boolean> {
    return this.estimate() > this.maxLoad;
  }

  async waitForSlot(maxWaitMs = DEFAULT_WAIT_SLOT_MS): Promise<void> {
    if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) {
      throw new Error(`waitForSlot: maxWaitMs must be a non-negative number, got ${String(maxWaitMs)}`);
    }
  }

  async yieldIfOverloaded(): Promise<number> {
    return 0;
  }

  get lastMeasuredLoad(): number {
    return this.lastLoad;
  }

  get maxLoadValue(): number {
    return this.maxLoad;
  }
}
