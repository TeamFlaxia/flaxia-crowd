import type { FederatedAggregateResult } from '@flaxia/sdk';

const MAX_DIM = 256;
const MAX_EVENTS = 2_000;
const MAX_DELTAS = 1_024;

export interface FederatedDeltaInput {
  nodeId?: string;
  sampleCount: number;
  delta: number[];
}

export interface FederatedAggregateInput {
  round: number;
  modelVersion: string;
  priorFingerprint: string;
  dim: number;
  theta?: number[];
  deltas: FederatedDeltaInput[];
}

function isFiniteVector(value: unknown, dim: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === dim &&
    value.every((item) => typeof item === 'number' && Number.isFinite(item))
  );
}

/**
 * Validate a `federated-update` task before it occupies a volunteer node.
 * Mirrors the node-side validator, but stays here so malformed payloads are
 * rejected with a useful 400 instead of failing on a device.
 */
export function validateFederatedUpdatePayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'payload must be an object';
  const body = payload as Record<string, unknown>;

  if (!Number.isSafeInteger(body.round) || Number(body.round) < 0) return 'payload.round is invalid';
  if (typeof body.modelVersion !== 'string' || !body.modelVersion) return 'payload.modelVersion is required';
  if (typeof body.priorFingerprint !== 'string') return 'payload.priorFingerprint is required';

  const dim = body.dim;
  if (!Number.isSafeInteger(dim) || Number(dim) < 1 || Number(dim) > MAX_DIM) {
    return `payload.dim must be within 1..${MAX_DIM}`;
  }
  const width = Number(dim);
  if (!isFiniteVector(body.theta, width)) return 'payload.theta must match dim';

  if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > MAX_EVENTS) {
    return `payload.events must contain 1..${MAX_EVENTS} entries`;
  }

  for (let index = 0; index < body.events.length; index += 1) {
    const event = body.events[index];
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return `payload.events[${index}] must be an object`;
    }
    const record = event as Record<string, unknown>;
    if (!isFiniteVector(record.features, width)) {
      return `payload.events[${index}].features must match dim`;
    }
    if (typeof record.reward !== 'number' || !Number.isFinite(record.reward)) {
      return `payload.events[${index}].reward must be finite`;
    }
    if (record.weight !== undefined) {
      if (typeof record.weight !== 'number' || !Number.isFinite(record.weight) || record.weight < 0) {
        return `payload.events[${index}].weight is invalid`;
      }
    }
  }

  if (body.learningRate !== undefined) {
    const rate = body.learningRate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 1) {
      return 'payload.learningRate must be within (0, 1]';
    }
  }

  return null;
}

/**
 * Weighted average of local deltas. `sampleCount` is the number of local
 * observations behind each delta, so a quiet phone cannot outvote a device
 * that actually spent time reading.
 */
export function aggregateFederatedDeltas(
  input: FederatedAggregateInput,
): { ok: true; result: FederatedAggregateResult } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'body must be an object' };
  }
  if (!Number.isSafeInteger(input.round) || input.round < 0) return { ok: false, error: 'round is invalid' };
  if (typeof input.modelVersion !== 'string' || !input.modelVersion) {
    return { ok: false, error: 'modelVersion is required' };
  }
  if (typeof input.priorFingerprint !== 'string') return { ok: false, error: 'priorFingerprint is required' };
  if (!Number.isSafeInteger(input.dim) || input.dim < 1 || input.dim > MAX_DIM) {
    return { ok: false, error: `dim must be within 1..${MAX_DIM}` };
  }
  if (!Array.isArray(input.deltas) || input.deltas.length === 0 || input.deltas.length > MAX_DELTAS) {
    return { ok: false, error: `deltas must contain 1..${MAX_DELTAS} entries` };
  }

  const dim = input.dim;
  const base = input.theta ?? new Array<number>(dim).fill(0);
  if (!isFiniteVector(base, dim)) return { ok: false, error: 'theta must match dim' };

  const sum = new Array<number>(dim).fill(0);
  let totalSamples = 0;

  for (let index = 0; index < input.deltas.length; index += 1) {
    const entry = input.deltas[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `deltas[${index}] must be an object` };
    }
    if (!Number.isSafeInteger(entry.sampleCount) || entry.sampleCount <= 0) {
      return { ok: false, error: `deltas[${index}].sampleCount is invalid` };
    }
    if (!isFiniteVector(entry.delta, dim)) {
      return { ok: false, error: `deltas[${index}].delta must match dim` };
    }
    totalSamples += entry.sampleCount;
    for (let i = 0; i < dim; i += 1) sum[i] += entry.delta[i] * entry.sampleCount;
  }

  if (totalSamples <= 0) return { ok: false, error: 'sampleCount total must be positive' };

  const theta = base.map((value, index) => value + sum[index] / totalSamples);
  return {
    ok: true,
    result: {
      kind: 'federated-aggregate',
      round: input.round,
      modelVersion: input.modelVersion,
      priorFingerprint: input.priorFingerprint,
      sampleCount: totalSamples,
      theta,
      durationMs: 0,
    },
  };
}
