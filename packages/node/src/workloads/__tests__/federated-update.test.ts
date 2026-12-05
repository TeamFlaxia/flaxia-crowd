import { describe, expect, it } from 'vitest';
import { handleFederatedUpdate } from '../federated-update';

const base = {
  round: 1,
  modelVersion: 'dwell-v1',
  priorFingerprint: 'fingerprint',
  dim: 2,
  sampleCount: 4,
  clipNorm: 1,
};

describe('handleFederatedUpdate', () => {
  it('clips an oversized local delta to the node-side norm', async () => {
    const result = await handleFederatedUpdate({
      ...base,
      delta: [2, 0],
      noiseSigma: 0,
    });

    expect(result.kind).toBe('federated-update');
    expect(result.sampleCount).toBe(4);
    expect(result.delta.map((value: number) => Number(value.toFixed(6)))).toEqual([1, 0]);
  });

  it('preserves a delta that is already inside the clip norm', async () => {
    const result = await handleFederatedUpdate({
      ...base,
      delta: [0.1, -0.2],
      noiseSigma: 0,
    });

    expect(result.delta.map((value: number) => Number(value.toFixed(6)))).toEqual([0.1, -0.2]);
  });

  it('adds finite local DP noise when requested', async () => {
    const result = await handleFederatedUpdate({
      ...base,
      delta: [0.1, 0],
      noiseSigma: 0.01,
    });

    expect(result.delta).toHaveLength(2);
    expect(result.delta.every((value: number) => Number.isFinite(value))).toBe(true);
  });

  it('rejects a delta that does not match dim', async () => {
    await expect(
      handleFederatedUpdate({
        ...base,
        delta: [1],
      }),
    ).rejects.toThrow(/delta must match dim/);
  });

  it('rejects a non-positive sample count', async () => {
    await expect(
      handleFederatedUpdate({
        ...base,
        delta: [1, 0],
        sampleCount: 0,
      }),
    ).rejects.toThrow(/sampleCount/);
  });
});
