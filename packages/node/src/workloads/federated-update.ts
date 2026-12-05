import type { FederatedUpdatePayload, FederatedUpdateResult } from '@flaxia/sdk';

/**
 * Upper bounds are deliberately small: a host sends one round's worth of
 * projected features, not raw events. The node never sees post text or media.
 */
const MAX_EVENTS = 2_000;
const MAX_DIM = 256;
const DEFAULT_LEARNING_RATE = 0.05;

interface ValidatedEvent {
  features: number[];
  reward: number;
  weight: number;
}

function fail(message: string): never {
  throw new Error(message);
}

function validatePayload(payload: FederatedUpdatePayload): {
  dim: number;
  theta: number[];
  events: ValidatedEvent[];
  learningRate: number;
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('payload must be an object');
  if (!Number.isSafeInteger(payload.round) || payload.round < 0) fail('payload.round is invalid');
  if (typeof payload.modelVersion !== 'string' || !payload.modelVersion) fail('payload.modelVersion is required');
  if (typeof payload.priorFingerprint !== 'string') fail('payload.priorFingerprint is required');

  const dim = payload.dim;
  if (!Number.isSafeInteger(dim) || dim < 1 || dim > MAX_DIM) fail(`payload.dim must be within 1..${MAX_DIM}`);

  if (!Array.isArray(payload.theta) || payload.theta.length !== dim) fail('payload.theta must match dim');
  const theta = payload.theta.map(Number);
  if (!theta.every(Number.isFinite)) fail('payload.theta must be finite');

  if (!Array.isArray(payload.events) || payload.events.length === 0 || payload.events.length > MAX_EVENTS) {
    fail(`payload.events must contain 1..${MAX_EVENTS} entries`);
  }

  const events = payload.events.map((event, index) => {
    if (!event || typeof event !== 'object') fail(`payload.events[${index}] must be an object`);
    if (!Array.isArray(event.features) || event.features.length !== dim) {
      fail(`payload.events[${index}].features must match dim`);
    }
    const features = event.features.map(Number);
    if (!features.every(Number.isFinite)) fail(`payload.events[${index}].features must be finite`);

    const reward = Number(event.reward);
    if (!Number.isFinite(reward)) fail(`payload.events[${index}].reward must be finite`);

    const weight = event.weight === undefined ? 1 : Number(event.weight);
    if (!Number.isFinite(weight) || weight < 0) fail(`payload.events[${index}].weight is invalid`);

    return { features, reward, weight };
  });

  const learningRate = payload.learningRate === undefined ? DEFAULT_LEARNING_RATE : Number(payload.learningRate);
  if (!Number.isFinite(learningRate) || learningRate <= 0 || learningRate > 1) {
    fail('payload.learningRate must be within (0, 1]');
  }

  return { dim, theta, events, learningRate };
}

/**
 * One local gradient step over the host-supplied features. The result is a
 * delta, not a full model: the orchestrator owns the weighted average so a
 * single device can never replace the shared theta by itself.
 */
export async function handleFederatedUpdate(payload: FederatedUpdatePayload): Promise<FederatedUpdateResult> {
  const startedAt = performance.now();
  const { dim, theta, events, learningRate } = validatePayload(payload);

  const gradient = new Array<number>(dim).fill(0);
  let weightedSamples = 0;
  let weightedLoss = 0;

  for (const event of events) {
    let prediction = 0;
    for (let i = 0; i < dim; i += 1) prediction += theta[i] * event.features[i];

    const error = prediction - event.reward;
    weightedLoss += event.weight * error * error;
    weightedSamples += event.weight;

    for (let i = 0; i < dim; i += 1) {
      gradient[i] += event.weight * error * event.features[i];
    }
  }

  const sampleCount = Math.max(1, Math.round(weightedSamples));
  const delta = gradient.map((value) => -learningRate * (value / sampleCount));

  return {
    kind: 'federated-update',
    round: payload.round,
    modelVersion: payload.modelVersion,
    priorFingerprint: payload.priorFingerprint,
    sampleCount,
    delta,
    loss: weightedLoss / sampleCount,
    durationMs: Math.round(performance.now() - startedAt),
  };
}
