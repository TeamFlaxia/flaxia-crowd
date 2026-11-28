import { describe, it, expect, vi, afterEach } from 'vitest';
import { CpuThrottle, THROTTLE_WINDOW_MS } from '../throttle';

/** Tests drive the rolling estimate with a controllable `performance.now` mock. */
function mockPerformanceNow(ref: { now: number }) {
  vi.spyOn(performance, 'now').mockImplementation(() => ref.now);
}

describe('CpuThrottle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should clamp maxLoad between 0.05 and 0.30', () => {
    const t1 = new CpuThrottle(0.01);
    expect(t1.maxLoadValue).toBe(0.05);

    const t2 = new CpuThrottle(0.5);
    expect(t2.maxLoadValue).toBe(0.30);

    const t3 = new CpuThrottle(0.15);
    expect(t3.maxLoadValue).toBe(0.15);
  });

  it('should return 0 as initial lastMeasuredLoad', () => {
    const t = new CpuThrottle();
    expect(t.lastMeasuredLoad).toBe(0);
  });

  it('should report idle load (0) before any task completes', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    expect(await t.shouldPause()).toBe(false);
    expect(t.lastMeasuredLoad).toBe(0);
  });

  it('should report high load right after a long task', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(9000); // 9s busy
    ref.now = 10000; // 9s elapsed → 100% busy
    expect(await t.shouldPause()).toBe(true);
  });

  it('should not pause when busy time stays within the budget', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(1000); // 1s busy
    ref.now = 20000; // 19s elapsed → ~5% busy
    expect(await t.shouldPause()).toBe(false);
  });

  it('should decay load as wall time passes without new work', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(9000);
    ref.now = 10000;
    expect(await t.shouldPause()).toBe(true);

    ref.now = 70000; // busy ratio now 9000/69000 ≈ 0.13 < 0.15
    expect(await t.shouldPause()).toBe(false);
  });

  it('should reset the window after WINDOW_MS passes', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(9000);
    ref.now = 2000;
    expect(await t.shouldPause()).toBe(true);

    // A long idle stretch rolls the window over; the old 9s of busy time is
    // forgotten and the load estimate reflects only newly charged work.
    ref.now = 40000;
    t.markTaskComplete(0);
    expect(await t.shouldPause()).toBe(false);
  });

  it('should roll the window over after THROTTLE_WINDOW_MS of idle time', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(20_000);
    ref.now = 2000;
    expect(await t.shouldPause()).toBe(true);

    ref.now = 1000 + THROTTLE_WINDOW_MS + 1;
    expect(await t.shouldPause()).toBe(false);
  });
});

describe('CpuThrottle slot and step hooks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('yieldIfOverloaded() returns 0 immediately', async () => {
    vi.useFakeTimers();
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.beginWork();
    ref.now += 60_000;

    await expect(t.yieldIfOverloaded()).resolves.toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waitForSlot() resolves with a valid budget while the load estimate is high', async () => {
    vi.useFakeTimers();
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(9000);
    ref.now = 1100;
    expect(await t.shouldPause()).toBe(true);

    await expect(t.waitForSlot(1200)).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('charges completed work to telemetry without pause accounting', async () => {
    const ref = { now: 1000 };
    mockPerformanceNow(ref);

    const t = new CpuThrottle(0.15);
    t.markTaskComplete(3000);
    ref.now = 11000; // 3s work / 10s wall = 30%

    await t.shouldPause();
    expect(t.lastMeasuredLoad).toBeCloseTo(0.3);
  });

  it('should reject a negative wait budget instead of ignoring it', async () => {
    const t = new CpuThrottle(0.15);
    await expect(t.waitForSlot(-1)).rejects.toThrow(/maxWaitMs must be a non-negative number/);
  });
});
