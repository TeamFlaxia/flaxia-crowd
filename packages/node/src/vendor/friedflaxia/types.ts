/**
 * Workload-facing types derived from the wasm-bindgen generated declarations.
 *
 * `friedflaxia_wasm.d.ts` is generated from the Rust source and vendored by
 * `scripts/sync-friedflaxia.mjs`. Defining the workload surfaces as `Pick`s
 * of those classes means a renamed or retyped wasm export fails typecheck
 * instead of being hidden behind an `as unknown as` cast.
 */

import type {
  D1MultimodalModel,
  DllmSession,
  Model,
  MultimodalModel,
} from './friedflaxia_wasm';

export type FriedFlaxiaModel = Pick<Model, 'encode' | 'embed' | 'free'> & {
  /** Present on the vendored build; used to restore EOS after truncation. */
  eos_token_id?: () => number | undefined;
};

export type PlamoModel = Pick<Model, 'encode' | 'decode' | 'generate' | 'free'> &
  /**
   * Incremental PlamoSession. The wasm-bindgen export is `generate_stream`;
   * it awaits the callback so hosts can throttle and cancel between tokens.
   * Bind to the generated declaration so a rename fails typecheck; `Partial`
   * keeps the fallback for older vendored builds.
   */
  Partial<Pick<Model, 'generate_stream'>>;

export type D1Model = Pick<
  Model,
  'encode' | 'decision' | 'token_id' | 'bos_token_id' | 'metadata_f32' | 'free'
>;

export type D1MultimodalWasmModel = Pick<
  D1MultimodalModel,
  | 'encode'
  | 'token_id'
  | 'bos_token_id'
  | 'metadata_f32'
  | 'encode_image'
  | 'encode_audio'
  | 'decision'
  | 'free'
>;

export type MultimodalWasmModel = Pick<
  MultimodalModel,
  | 'encode'
  | 'encode_image'
  | 'encode_audio'
  | 'embed'
  | 'bos_token_id'
  | 'eos_token_id'
  | 'free'
>;

export type NudeNetModel = Pick<Model, 'detect' | 'free'>;

/** Per-stage timings returned by the dLLM denoise step (milliseconds). */
export interface DllmTiming {
  forwardMs: number;
  logitsMs: number;
  topkMs: number;
  embeddingMs?: number;
  linearMs?: number;
  fullAttentionMs?: number;
  ffnMs?: number;
  totalMs: number;
}

/** Top-k candidates returned by the dLLM denoise step. */
export interface DllmTopKOutput {
  positions: Uint32Array | number[];
  /** Row-major `[positions.len()][topK]`. */
  tokenIds: Uint32Array | number[];
  /** Softmax probabilities aligned with `tokenIds`. */
  probabilities: Float32Array | number[];
  confidence: Float32Array | number[];
  vocabSize: number;
  topK: number;
  /** Additive timing diagnostics for the host latency gate. */
  timing?: DllmTiming;
}

/**
 * Reusable dLLM session backed by the wasm block/KV prefix cache.
 *
 * The generated binding types `model` as the full wasm `Model`, while the
 * executor only holds the `DllmModel` work surface; the runtime needs just the
 * engine behind it, so the call signature is narrowed here rather than casting
 * at every call site.
 */
export type DllmSessionHandle = Pick<DllmSession, 'prefixLen' | 'clear' | 'free'> & {
  denoiseTopK(
    model: DllmModel,
    tokens: Uint32Array | number[],
    positions: Uint32Array | number[],
    blockStart: number,
    blockEnd: number,
    topK: number,
  ): Promise<DllmTopKOutput>;
};

export type DllmModel = Pick<
  Model,
  | 'architecture'
  | 'encode'
  | 'decode'
  | 'token_id'
  | 'eos_token_id'
  | 'free'
  | 'loraRank'
  | 'loraExpert'
> & {
  /**
   * The forward pass is async so a WebGPU backend can be awaited between
   * layers; the wasm binding returns a promise of a plain object.
   */
  denoise_topk(
    tokens: Uint32Array | number[],
    positions: Uint32Array | number[],
    blockStart: number,
    blockEnd: number,
    topK: number,
  ): Promise<DllmTopKOutput>;
};
