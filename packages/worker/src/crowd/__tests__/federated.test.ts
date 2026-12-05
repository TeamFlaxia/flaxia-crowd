import { describe, expect, it } from 'vitest';
import { aggregateFederatedDeltas, validateFederatedUpdatePayload } from '../federated';

const payload = {
  round: 3,
  modelVersion: 'dwell-v1',
  priorFingerprint: 'abc',
  dim: 2,
  theta: [1, 1],
  events: [{ features: [0.5, 0.5], reward: 0.7 }],
};

describe('validateFederatedUpdatePayload', () => {
  it('accepts a well-formed payload', () => {
    expect(validateFederatedUpdatePayload(payload)).toBeNull();
  });

  it('rejects a mismatched theta length', () => {
    expect(validateFederatedUpdatePayload({ ...payload, theta: [1] })).toMatch(/theta/);
  });

  it('rejects an empty event list', () => {
    expect(validateFederatedUpdatePayload({ ...payload, events: [] })).toMatch(/events/);
  });
});

describe('aggregateFederatedDeltas', () => {
  it('averages deltas weighted by sample count', () => {
    const aggregate = aggregateFederatedDeltas({
      round: 3,
      modelVersion: 'dwell-v1',
      priorFingerprint: 'abc',
      dim: 2,
      theta: [1, 1],
      deltas: [
        { sampleCount: 1, delta: [1, 0] },
        { sampleCount: 3, delta: [0, 2] },
      ],
    });

    expect(aggregate.ok).toBe(true);
    if (!aggregate.ok) return;
    expect(aggregate.result.sampleCount).toBe(4);
    expect(aggregate.result.theta).toEqual([1.25, 2.5]);
  });

  it('rejects an empty delta list', () => {
    const aggregate = aggregateFederatedDeltas({
      round: 3,
      modelVersion: 'dwell-v1',
      priorFingerprint: 'abc',
      dim: 2,
      deltas: [],
    });
    expect(aggregate.ok).toBe(false);
  });

  it('rejects a delta with the wrong dimension', () => {
    const aggregate = aggregateFederatedDeltas({
      round: 3,
      modelVersion: 'dwell-v1',
      priorFingerprint: 'abc',
      dim: 2,
      deltas: [{ sampleCount: 1, delta: [1] }],
    });
    expect(aggregate.ok).toBe(false);
  });
});
