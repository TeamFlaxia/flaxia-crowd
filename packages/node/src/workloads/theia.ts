import type { TheiaInferencePayload, TheiaInferenceResult } from '@flaxia/sdk';
import { isTheiaInferencePayload } from '@flaxia/sdk';
import { PermanentTaskError } from '../executor/errors';
import { THEIA_MAX_CANVAS_CHARS } from './friedflaxia/theia';
import type { DllmModel } from '../vendor/friedflaxia/types';
import { runTheiaInference } from './friedflaxia/theia';
import {
  DLLM_MODEL_ID,
  acquireDllmSession,
  loadFriedFlaxiaDllm,
} from './friedflaxia/dllm';

/**
 * `theia-inference` node entry point.
 *
 * The payload arrives from the worker, so it is validated with the same SDK
 * guard the host/worker uses. The executor is pure over an injected model, so
 * tests do not need the wasm build.
 */
export async function handleTheiaInference(
  payload: unknown,
  onStep?: () => void | Promise<void>,
  model?: DllmModel,
  isCancelled?: () => boolean,
): Promise<TheiaInferenceResult> {
  if (!isTheiaInferencePayload(payload)) {
    throw new PermanentTaskError('theia-inference: invalid payload', 'INVALID_PAYLOAD');
  }
  // Reject an oversized canvas before downloading the 342 MB model.
  const candidate = payload as { canvas?: { text?: unknown } };
  if (typeof candidate.canvas?.text === 'string' && candidate.canvas.text.length > THEIA_MAX_CANVAS_CHARS) {
    throw new PermanentTaskError(
      `theia-inference: canvas text exceeds ${THEIA_MAX_CANVAS_CHARS} characters`,
      'INVALID_PAYLOAD',
    );
  }
  const expert = (payload as { expert?: unknown }).expert;
  const injected = model !== undefined;
  const loaded =
    model ??
    (await loadFriedFlaxiaDllm(typeof expert === 'string' ? expert : undefined));
  // An injected model is a test seam (no real wasm session); the worker path
  // keeps one session per model + expert + phase + canvas/baseVersion + prompt
  // content and reuses its committed prefix across rounds.
  const request = payload as TheiaInferencePayload;
  const canvasVersion = request.canvas?.version;
  const phase = request.phase === 'denoise' ? 'denoise' : 'generate';
  let session: Awaited<ReturnType<typeof acquireDllmSession>> | undefined;
  if (!injected) {
    try {
      session = await acquireDllmSession(
        loaded,
        typeof canvasVersion === 'string' || typeof canvasVersion === 'number'
          ? canvasVersion
          : undefined,
        {
          expert: typeof expert === 'string' ? expert : undefined,
          phase,
          messages: request.messages,
          canvasText: request.canvas?.text,
        },
      );
    } catch {
      // A non-wasm test model (or an uninitialised runtime) keeps the original
      // uncached denoise path; correctness never depends on the cache.
      session = undefined;
    }
  }
  return runTheiaInference(loaded, payload as TheiaInferencePayload, {
    onStep,
    isCancelled,
    modelId: DLLM_MODEL_ID,
    session,
  });
}

export {
  releaseCache,
  getDllmCacheSnapshot as getModelCacheSnapshot,
  supportedTheiaExperts,
  isDllmExpertLoaded,
} from './friedflaxia/dllm';
