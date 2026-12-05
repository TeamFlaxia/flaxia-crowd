import type { FederatedUpdatePayload, FederatedUpdateResult } from '@flaxia/sdk';

/**
 * The browser computes the delta while its vault is unlocked, then sends only
 * the clipped result. This node adds a second clip and local DP noise, so the
 * raw preference vector and per-event features are never part of the task.
 */
const MAX_DIM = 256;
const DEFAULT_CLIP_NORM = 1;
const MAX_CLIP_NORM = 10;
const MAX_NOISE_SIGMA = 1;

function fail(message: string): never {
  throw new Error(message);
}

function validatePayload(payload: FederatedUpdatePayload): {
  dim: number;
  delta: number[];
  sampleCount: number;
  clipNorm: number;
  noiseSigma: number;
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('payload must be an object');
  if (!Number.isSafeInteger(payload.round) || payload.round < 0) fail('payload.round is invalid');
  if (typeof payload.modelVersion !== 'string' || !payload.modelVersion) fail('payload.modelVersion is required');
  if (typeof payload.priorFingerprint !== 'string') fail('payload.priorFingerprint is required');

  const dim = payload.dim;
  if (!Number.isSafeInteger(dim) || dim < 1 || dim > MAX_DIM) fail(`payload.dim must be within 1..${MAX_DIM}`);

  if (!Array.isArray(payload.delta) || payload.delta.length !== dim) fail('payload.delta must match dim');
  const delta = payload.delta.map(Number);
  if (!delta.every(Number.isFinite)) fail('payload.delta must be finite');

  if (!Number.isSafeInteger(payload.sampleCount) || payload.sampleCount < 1) {
    fail('payload.sampleCount must be a positive integer');
  }

  const clipNorm = payload.clipNorm === undefined ? DEFAULT_CLIP_NORM : Number(payload.clipNorm);
  if (!Number.isFinite(clipNorm) || clipNorm <= 0 || clipNorm > MAX_CLIP_NORM) {
    fail(`payload.clipNorm must be within (0, ${MAX_CLIP_NORM}]`);
  }

  const noiseSigma = payload.noiseSigma === undefined ? 0 : Number(payload.noiseSigma);
  if (!Number.isFinite(noiseSigma) || noiseSigma < 0 || noiseSigma > MAX_NOISE_SIGMA) {
    fail(`payload.noiseSigma must be within [0, ${MAX_NOISE_SIGMA}]`);
  }

  return { dim, delta, sampleCount: payload.sampleCount, clipNorm, noiseSigma };
}

function l2Norm(vector: readonly number[]): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

/** Box-Muller over Web Crypto; no Math.random in a privacy boundary. */
function gaussianNoise(): number {
  const buffer = new Uint32Array(2);
  crypto.getRandomValues(buffer);
  const u = (buffer[0] + 1) / (0xffffffff + 2);
  const v = (buffer[1] + 1) / (0xffffffff + 2);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Validate, clip, and noise an already-local delta. The returned vector is the
 * only thing the orchestrator ever sees from this device.
 */
export async function handleFederatedUpdate(payload: FederatedUpdatePayload): Promise<FederatedUpdateResult> {
  const startedAt = performance.now();
  const { delta, sampleCount, clipNorm, noiseSigma } = validatePayload(payload);

  const norm = l2Norm(delta);
  const scale = norm > clipNorm && norm > 0 ? clipNorm / norm : 1;
  const sanitized = delta.map((value) => value * scale + (noiseSigma > 0 ? gaussianNoise() * noiseSigma : 0));

  return {
    kind: 'federated-update',
    round: payload.round,
    modelVersion: payload.modelVersion,
    priorFingerprint: payload.priorFingerprint,
    sampleCount,
    delta: sanitized,
    loss: 0,
    durationMs: Math.round(performance.now() - startedAt),
  };
}
