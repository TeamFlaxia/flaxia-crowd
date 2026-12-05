import { describe, expect, it } from 'vitest';
import { handleFederatedUpdate } from '../federated-update';

const base = {
  round: 1,
  modelVersion: 'dwell-v1',
  priorFingerprint: 'fingerprint',
  dim: 2,
  theta: [0, 0],
  learningRate: 0.1,
};

describe('handleFederatedUpdate', () => {
  it('returns one gradient step scaled by the sample count', async () => {
    const result = await handleFederatedUpdate({
      ...base,
      events: [{ features: [1, 2], reward: 1 }],
    });

    expect(result.kind).toBe('federated-update');
    expect(result.sampleCount).toBe(1);
    expect(result.loss).toBe(1);
    expect(result.delta.map((value: number) => Number(value.toFixed(6)))).toEqual([0.1, 0.2]);
  });

  it('weights events by their sample weight', async () => {
    const result = await handleFederatedUpdate({
      ...base,
      events: [
        { features: [1, 0], reward: 1, weight: 3 },
        { features: [0, 1], reward: -1, weight: 1 },
      ],
    });

    expect(result.sampleCount).toBe(4);
    expect(result.delta.map((value: number) => Number(value.toFixed(6)))).toEqual([0.075, -0.025]);
  });

  it('rejects a feature vector that does not match dim', async () => {
    await expect(
      handleFederatedUpdate({
        ...base,
        events: [{ features: [1], reward: 1 }],
      }),
    ).rejects.toThrow(/features must match dim/);
  });

  it('rejects an empty event list', async () => {
    await expect(handleFederatedUpdate({ ...base, events: [] })).rejects.toThrow(/events must contain/);
  });
});
