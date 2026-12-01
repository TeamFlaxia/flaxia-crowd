/* tslint:disable */
/* eslint-disable */

/**
 * d1-omni text model plus the SigLIP2/FastConformer mmproj.
 */
export class D1MultimodalModel {
    free(): void;
    [Symbol.dispose](): void;
    bos_token_id(): number | undefined;
    decision(token_ids: Uint32Array | number[], marker_positions: Uint32Array | number[], qtype: number, prefix: Float32Array | number[], prefix_rows: number): Float32Array;
    encode(text: string, add_special_tokens: boolean): Uint32Array;
    encode_audio(samples: Float32Array | number[]): Float32Array;
    encode_image(patches: Float32Array | number[], grid_h: number, grid_w: number): Float32Array;
    metadata_f32(key: string): number | undefined;
    constructor(text_bytes: Uint8Array | number[], mmproj_bytes: Uint8Array | number[]);
    token_id(token: string): number | undefined;
}

/**
 * Reusable dLLM denoise session.
 *
 * The committed causal prefix/KV cache lives in this handle rather than in
 * the model, so a host can keep one session per canvas/baseVersion and reuse
 * it across denoise rounds instead of forwarding the whole 512-token context
 * on every step. Pass the same `Model` on every call; switching the model or
 * canvas version requires a fresh session (or `clear()`).
 */
export class DllmSession {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Drop every committed prefix row. Call this when the canvas version or
     * base model changes.
     */
    clear(): void;
    /**
     * Top-k candidates for one denoise step, reusing the committed prefix.
     *
     * Returns the same object shape as `Model.denoise_topk`, including the
     * `timing` diagnostics used by the host latency log.
     */
    denoiseTopK(model: Model, tokens: Uint32Array | number[], positions: Uint32Array | number[], block_start: number, block_end: number, top_k: number): Promise<any>;
    constructor();
    /**
     * Number of committed causal prefix positions (0 before the first step).
     */
    prefixLen(): number;
}

export class Model {
    free(): void;
    [Symbol.dispose](): void;
    architecture(): string;
    bos_token_id(): number | undefined;
    decision(token_ids: Uint32Array | number[], marker_positions: Uint32Array | number[], qtype: number): Float32Array;
    decode(ids: Uint32Array | number[]): string;
    /**
     * Full-vocabulary logits for the requested positions of one denoise step.
     *
     * Returns `{ logits: Float32Array, positions: Uint32Array, confidence:
     * Float32Array, vocabSize: number }`. `logits` is row-major
     * `[positions.len()][vocabSize]`.
     */
    denoise_step(tokens: Uint32Array | number[], positions: Uint32Array | number[], block_start: number, block_end: number): Promise<any>;
    /**
     * Top-k candidates for the requested positions of one denoise step.
     *
     * Returns `{ positions, tokenIds, probabilities, confidence, vocabSize,
     * topK }`. `tokenIds`/`probabilities` are row-major
     * `[positions.len()][topK]`.
     */
    denoise_topk(tokens: Uint32Array | number[], positions: Uint32Array | number[], block_start: number, block_end: number, top_k: number): Promise<any>;
    detect(input: Float32Array | number[], top_k: number, iou_threshold: number, score_threshold: number): Float32Array;
    embed(token_ids: Uint32Array | number[]): Float32Array;
    embed_text(text: string): Float32Array;
    encode(text: string, add_special_tokens: boolean): Uint32Array;
    eos_token_id(): number | undefined;
    generate(prompt_ids: Uint32Array | number[], max_tokens: number): Uint32Array;
    /**
     * Stream greedy tokens to `on_token(token_id)`. The callback may return a
     * Promise; generation waits for it before decoding the next token, so the
     * host can pause, cancel or throttle the stream.
     */
    generate_stream(prompt_ids: Uint32Array | number[], max_tokens: number, on_token: Function): Promise<Uint32Array>;
    loraExpert(): string | undefined;
    loraRank(): number | undefined;
    metadata_f32(key: string): number | undefined;
    metadata_u32(key: string): number | undefined;
    constructor(bytes: Uint8Array | number[]);
    next_token(token_ids: Uint32Array | number[]): number;
    tensor_count(): number;
    token_id(token: string): number | undefined;
    /**
     * Load a base dLLM and a LoRA adapter in one step.
     */
    static withLora(baseBytes: Uint8Array | number[], loraBytes: Uint8Array | number[]): Model;
}

/**
 * Multimodal EmbeddingGemma 2 model: text GGUF plus the vision/audio mmproj.
 */
export class MultimodalModel {
    free(): void;
    [Symbol.dispose](): void;
    bos_token_id(): number | undefined;
    embed(token_ids: Uint32Array | number[], image_features: Float32Array | number[], video_features: Float32Array | number[], audio_features: Float32Array | number[]): Float32Array;
    encode(text: string, add_special_tokens: boolean): Uint32Array;
    encode_audio(mel: Float32Array | number[], frames: number): Float32Array;
    encode_image(patches: Float32Array | number[], grid_h: number, grid_w: number): Float32Array;
    eos_token_id(): number | undefined;
    constructor(text_bytes: Uint8Array | number[], mmproj_bytes: Uint8Array | number[]);
}

/**
 * Install or clear the WebGPU matmul backend (see `core::gpu`).
 *
 * The object must expose `matmul(key, wPtr, wBytes, rows, cols, actPtr,
 * tokens, outPtr) -> Promise<boolean>`. Passing `undefined` returns the
 * engine to the wasm SIMD kernels.
 */
export function setGpuBackend(backend?: object | null): void;

/**
 * Fall back to the scalar kernels when a device shows a parity regression.
 * The vendored wasm is built with SIMD enabled by default.
 */
export function set_simd_enabled(enabled: boolean): void;

/**
 * The module's `WebAssembly.Memory`, so the host can build zero-copy views.
 */
export function wasmMemory(): object;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_d1multimodalmodel_free: (a: number, b: number) => void;
    readonly __wbg_dllmsession_free: (a: number, b: number) => void;
    readonly __wbg_model_free: (a: number, b: number) => void;
    readonly __wbg_multimodalmodel_free: (a: number, b: number) => void;
    readonly d1multimodalmodel_bos_token_id: (a: number) => number;
    readonly d1multimodalmodel_decision: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly d1multimodalmodel_encode: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly d1multimodalmodel_encode_audio: (a: number, b: number, c: number) => [number, number, number, number];
    readonly d1multimodalmodel_encode_image: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly d1multimodalmodel_metadata_f32: (a: number, b: number, c: number) => number;
    readonly d1multimodalmodel_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly d1multimodalmodel_token_id: (a: number, b: number, c: number) => number;
    readonly dllmsession_clear: (a: number) => void;
    readonly dllmsession_denoiseTopK: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
    readonly dllmsession_new: () => number;
    readonly dllmsession_prefixLen: (a: number) => number;
    readonly model_architecture: (a: number) => [number, number];
    readonly model_bos_token_id: (a: number) => number;
    readonly model_decision: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly model_decode: (a: number, b: number, c: number) => [number, number, number, number];
    readonly model_denoise_step: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly model_denoise_topk: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => any;
    readonly model_detect: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly model_embed: (a: number, b: number, c: number) => [number, number, number, number];
    readonly model_embed_text: (a: number, b: number, c: number) => [number, number, number, number];
    readonly model_encode: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly model_eos_token_id: (a: number) => number;
    readonly model_generate: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly model_generate_stream: (a: number, b: number, c: number, d: number, e: any) => any;
    readonly model_loraExpert: (a: number) => [number, number];
    readonly model_loraRank: (a: number) => number;
    readonly model_metadata_f32: (a: number, b: number, c: number) => number;
    readonly model_metadata_u32: (a: number, b: number, c: number) => number;
    readonly model_new: (a: number, b: number) => [number, number, number];
    readonly model_next_token: (a: number, b: number, c: number) => [number, number, number];
    readonly model_tensor_count: (a: number) => number;
    readonly model_token_id: (a: number, b: number, c: number) => number;
    readonly model_withLora: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly multimodalmodel_bos_token_id: (a: number) => number;
    readonly multimodalmodel_embed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly multimodalmodel_encode: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly multimodalmodel_encode_audio: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly multimodalmodel_encode_image: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly multimodalmodel_eos_token_id: (a: number) => number;
    readonly multimodalmodel_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly setGpuBackend: (a: number) => void;
    readonly set_simd_enabled: (a: number) => void;
    readonly wasmMemory: () => any;
    readonly wasm_bindgen_fa09911287fee351___convert__closures_____invoke___js_sys_43b9a29608c8255b___Function_fn_wasm_bindgen_fa09911287fee351___JsValue_____wasm_bindgen_fa09911287fee351___sys__Undefined___js_sys_43b9a29608c8255b___Function_fn_wasm_bindgen_fa09911287fee351___JsValue_____wasm_bindgen_fa09911287fee351___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_fa09911287fee351___convert__closures_____invoke___wasm_bindgen_fa09911287fee351___JsValue__core_608f92abc48d28da___result__Result_____wasm_bindgen_fa09911287fee351___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
