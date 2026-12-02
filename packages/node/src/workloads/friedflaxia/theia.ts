import type {
  TheiaCanvas,
  TheiaCanvasSpan,
  TheiaChatMessage,
  TheiaDelta,
  TheiaInferencePayload,
  TheiaInferenceResult,
} from '@flaxia/sdk';
import {
  MAX_THEIA_DELTA_TEXT_CHARS,
  MAX_THEIA_RESULT_DELTAS,
  THEIA_DLLM_MODEL_ID,
  isTheiaDelta,
} from '@flaxia/sdk';
import type { DllmModel, DllmSessionHandle, DllmTiming } from '../../vendor/friedflaxia/types';
import { PermanentTaskError } from '../../executor/errors';

/**
 * Theia's masked-diffusion executor.
 *
 * One task is one star-topology round: the node receives the host's canvas
 * snapshot, denoises the open spans with one expert, and returns `replace`
 * deltas. There is no peer transport, layer split or session state.
 *
 * v1 is deliberately conservative:
 * - one base dLLM plus (later) one LoRA adapter per task,
 * - replace-only edits,
 * - BD3LM-style 32-token blocks, one chunk at a time,
 * - one token committed per forward, most-confident position first,
 * - a block advances only once it is stable (see `denoiseChunk`),
 * - a bounded canvas because block attention is O(tokens²).
 */

/** BD3LM was trained with 32-token blocks. */
export const THEIA_BLOCK_SIZE = 32;
/**
 * Forward window for `phase: 'generate'`. The 32-token grid is the training
 * block and stays fixed for the validator's probability vectors; a larger
 * *forward* window simply denoises several adjacent blocks in one pass, which
 * amortises weight loads and GPU round trips across more output tokens.
 * Steps are untouched: every window still runs the same commit/stability loop.
 * Configured via FLAXIA_THEIA_FORWARD_BLOCK (32..256, default 256).
 */
export const THEIA_MAX_FORWARD_BLOCK = 256;

export function resolveForwardBlock(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return THEIA_BLOCK_SIZE;
  const rounded = Math.round(parsed / THEIA_BLOCK_SIZE) * THEIA_BLOCK_SIZE;
  return Math.min(
    THEIA_MAX_FORWARD_BLOCK,
    Math.max(THEIA_BLOCK_SIZE, rounded),
  );
}

export const THEIA_FORWARD_BLOCK_TOKENS = resolveForwardBlock(
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.FLAXIA_THEIA_FORWARD_BLOCK ?? THEIA_MAX_FORWARD_BLOCK,
);
/**
 * Consecutive forwards that must predict the same top-1 token for every
 * still-masked position before the rest of a block is committed at once.
 */
const STABILITY_WINDOW = 2;
/**
 * The 0.6B validation model was trained at 512 tokens. The prompt plus the
 * padded block must fit; the host keeps a block round small.
 */
export const THEIA_MAX_CONTEXT_TOKENS = 512;
/**
 * Tokenizing a 64k-character canvas would run hundreds of prefix encodes just
 * to reject it, so the executor refuses long text up front.
 */
export const THEIA_MAX_CANVAS_CHARS = 16_000;
/** Per-block forward cap; never more than one token is committed per forward. */
export const THEIA_DEFAULT_STEPS = 8;
export const THEIA_MAX_STEPS = 128;
/**
 * Global forward budget for one task, across every 32-token block. The SDK
 * documents `maxSteps` with the same default; the upper bound matches the
 * submit validator in `packages/sdk/src/theia.ts`.
 */
export const THEIA_DEFAULT_TOTAL_STEPS = 128;
export const THEIA_MAX_TOTAL_STEPS = 4096;
/** Response budget for `phase: 'generate'`. */
export const THEIA_DEFAULT_NEW_TOKENS = 64;
export const THEIA_MAX_NEW_TOKENS = 256;
/** Candidates requested per position; the first one is committed. */
export const THEIA_TOPK = 8;
/** Right-context tokens included in a chunk's block. */
const SPAN_CONTEXT_TOKENS = 32;

export interface TheiaDenoiseOptions {
  /** Called between denoise steps. */
  onStep?: () => void | Promise<void>;
  /**
   * True once the coordinator asked to abort this task. Checked between
   * forwards so a non-streaming run stops promptly instead of consuming the
   * whole `maxSteps` budget.
   */
  isCancelled?: () => boolean;
}

/** Bail out of a denoise loop as soon as the coordinator asks us to stop. */
function throwIfCancelled(isCancelled: (() => boolean) | undefined): void {
  if (isCancelled?.()) {
    throw new Error('theia-inference: cancelled by the coordinator');
  }
}

export interface TheiaSpanTokens {
  span: TheiaCanvasSpan;
  /** Token range `[start, end)` in the canvas token sequence. */
  start: number;
  end: number;
}

export interface TheiaCanvasTokens {
  tokens: number[];
  spans: TheiaSpanTokens[];
}

function requireToken(model: DllmModel, token: string): number {
  const id = model.token_id(token);
  if (id === undefined) {
    throw new Error(`theia-inference: model tokenizer has no ${token}`);
  }
  return id;
}

function encode(model: DllmModel, text: string): number[] {
  return Array.from(model.encode(text, false));
}

const CONTROL_TOKEN = /<\|[A-Za-z0-9_]+\|>/;

/**
 * Reject control markers in untrusted text.
 *
 * The tokenizer matches `<|im_start|>`-style tokens verbatim, so a message or
 * canvas that contains one could inject a turn. Theia has no need for them in
 * content: the executor adds the prompts itself.
 */
function assertNoControlTokens(text: string, where: string): void {
  if (CONTROL_TOKEN.test(text)) {
    throw new Error(`theia-inference: ${where} must not contain control tokens`);
  }
}

/** Qwen3 chat prompt with an assistant generation marker. */
export function buildChatTokens(
  model: DllmModel,
  messages: readonly TheiaChatMessage[],
): number[] {
  const imStart = requireToken(model, '<|im_start|>');
  const imEnd = requireToken(model, '<|im_end|>');
  const newline = encode(model, '\n');
  const ids: number[] = [];
  for (const message of messages) {
    assertNoControlTokens(message.content, 'message content');
    ids.push(imStart);
    ids.push(...encode(model, `${message.role}\n${message.content}`));
    ids.push(imEnd);
    ids.push(...newline);
  }
  ids.push(imStart);
  ids.push(...encode(model, 'assistant\n'));
  return ids;
}

/**
 * Tokenize the canvas and record where every span lands.
 *
 * The whole text is tokenized once. A span boundary that falls inside a BPE
 * pre-token cannot be represented as a token range, so the decoded range is
 * compared with the span text and a misaligned span is rejected instead of
 * silently replacing characters outside the span.
 */
export function tokenizeCanvas(model: DllmModel, canvas: TheiaCanvas): TheiaCanvasTokens {
  if (canvas.text.length > THEIA_MAX_CANVAS_CHARS) {
    throw new PermanentTaskError(
      `theia-inference: canvas text exceeds ${THEIA_MAX_CANVAS_CHARS} characters`,
      'INVALID_PAYLOAD',
    );
  }
  assertNoControlTokens(canvas.text, 'canvas text');
  const tokens = encode(model, canvas.text);
  const spans: TheiaSpanTokens[] = [];
  let cursor = 0;
  for (const span of canvas.spans) {
    if (span.start < cursor || span.end > canvas.text.length || span.start >= span.end) {
      throw new Error(`theia-inference: canvas span ${span.id} is out of bounds`);
    }
    if (!span.open) {
      // Closed spans are only context; they are never edited, so they do not
      // need a token range and a mid-token boundary must not fail the task.
      cursor = span.end;
      continue;
    }
    const spanText = canvas.text.slice(span.start, span.end);
    if (spanText.length > MAX_THEIA_DELTA_TEXT_CHARS) {
      throw new Error(
        `theia-inference: canvas span ${span.id} is ${spanText.length} characters; ` +
          `v1 replacements are limited to ${MAX_THEIA_DELTA_TEXT_CHARS}. Split the span.`,
      );
    }
    if (spanText !== spanText.trim()) {
      throw new Error(
        `theia-inference: canvas span ${span.id} has leading/trailing whitespace; ` +
          'put the whitespace outside the span',
      );
    }
    const prefix = encode(model, canvas.text.slice(0, span.start));
    const through = encode(model, canvas.text.slice(0, span.end));
    let common = 0;
    while (common < prefix.length && common < through.length && prefix[common] === through[common]) {
      common += 1;
    }
    const start = Math.min(common, tokens.length - 1);
    const end = Math.min(tokens.length, through.length);
    if (end <= start) {
      throw new Error(`theia-inference: canvas span ${span.id} has no tokens`);
    }
    const decoded = model.decode(tokens.slice(start, end)).trim();
    if (decoded !== spanText) {
      throw new Error(
        `theia-inference: canvas span ${span.id} does not align to a token boundary; ` +
          'split the span so it starts and ends on a token',
      );
    }
    spans.push({ span, start, end });
    cursor = span.end;
  }
  return { tokens, spans };
}

interface TopOneRow {
  position: number;
  token: number;
  probability: number;
}

interface DenoisedChunk {
  /** Forwards actually spent on this block. */
  steps: number;
  /** Mean probability of the tokens committed in this block. */
  confidence: number;
  /** Stop rule reached; the caller may advance to the next 32-token block. */
  stable: boolean;
  /** `<|im_end|>` was committed at the leftmost open position: stop. */
  eos: boolean;
  /**
   * Top-1 probability for each of the 32 block positions, in position order.
   * Positions never predicted (short chunk or EOS padding) use the chunk
   * confidence, so every slot is a finite value in `[0, 1]`.
   */
  tokenProbs: number[];
}

interface DenoiseChunkParams {
  /** Per-block forward cap (clamped by the caller). */
  steps: number;
  /** Forwards left in the task's global budget. */
  budget: number;
  maskId: number;
  eosId?: number;
  onStep?: () => void | Promise<void>;
  isCancelled?: () => boolean;
  /** Reuses the committed block/KV prefix across rounds on one canvas. */
  session?: DllmSessionHandle;
}

/** The top-1 tokens of the still-masked positions after one forward. */
type StabilitySignature = Map<number, number>;

/** Record one forward's predictions so the next forward can be compared. */
function stabilitySignature(rows: readonly TopOneRow[]): StabilitySignature {
  return new Map(rows.map((row) => [row.position, row.token]));
}

/**
 * Two consecutive forwards must agree on every still-masked position before
 * the rest of the block is committed at once.
 */
function signaturesMatch(previous: StabilitySignature | undefined, rows: readonly TopOneRow[]): boolean {
  return (
    previous !== undefined &&
    previous.size === rows.length &&
    rows.every((row) => previous.get(row.position) === row.token)
  );
}

/**
 * EOS only ends the answer at the leftmost still-uncommitted position.
 * Elsewhere the model emits it as block padding, which must not stop the run.
 */
function stopsGeneration(
  row: TopOneRow,
  remaining: readonly number[],
  eosId: number | undefined,
): boolean {
  return eosId !== undefined && row.token === eosId && remaining.length > 0 && row.position === remaining[0];
}

/**
 * Denoise one masked 32-token block with a one-token-per-forward schedule.
 *
 * Every forward requests top-k for the still-masked positions and commits the
 * SINGLE most-confident position. The block is "stabilized" (and the caller may
 * move to the next 32-token block) when any of these holds:
 *   1. all positions in the block are committed, or
 *   2. for `STABILITY_WINDOW` consecutive forwards the top-1 token predicted
 *      for every still-masked position is unchanged — the remaining positions
 *      are then committed in confidence order, or
 *   3. `<|im_end|>` is committed at the leftmost uncommitted position (an EOS
 *      anywhere else in the block is padding), or
 *   4. the global forward budget is exhausted.
 * The per-block `steps` cap is a last-resort variant of (4): when it is hit the
 * remaining positions are finalized from the last forward as well, so a mask
 * token never leaks into a delta or an answer. For `phase: 'generate'` the
 * caller sets this cap to the full response budget, so a 32-token block is
 * always committed by real forwards while the global budget remains.
 */
async function denoiseChunk(
  model: DllmModel,
  tokens: number[],
  start: number,
  end: number,
  params: DenoiseChunkParams,
): Promise<DenoisedChunk> {
  const positions: number[] = [];
  for (let position = start; position < end; position += 1) {
    tokens[position] = params.maskId;
    positions.push(position);
  }
  if (positions.length === 0) {
    return {
      steps: 0,
      confidence: 0,
      stable: true,
      eos: false,
      tokenProbs: new Array<number>(THEIA_BLOCK_SIZE).fill(0),
    };
  }

  const blockEnd = Math.min(tokens.length, end + SPAN_CONTEXT_TOKENS);
  const cap = Math.max(1, params.steps);
  let budget = Math.max(0, params.budget);
  let remaining = positions;
  let stepsRun = 0;
  let confidenceSum = 0;
  let confidenceCount = 0;
  let previousSignature: StabilitySignature | undefined;
  let pending: TopOneRow[] = [];
  let eos = false;
  let eosPosition = -1;
  let stable = false;
  // Indexed by chunk-relative position. A slot is filled when its token is
  // committed, then normalized into the 32-long block-level array below.
  const committedProbs: Array<number | undefined> = new Array(
    Math.max(THEIA_BLOCK_SIZE, end - start),
  );

  const commit = (row: TopOneRow): void => {
    tokens[row.position] = row.token;
    committedProbs[row.position - start] = row.probability;
    confidenceSum += row.probability;
    confidenceCount += 1;
    if (stopsGeneration(row, remaining, params.eosId)) {
      eos = true;
      eosPosition = row.position;
    }
  };

  /**
   * A genuine stop leaves later positions uncommitted. Pad them with EOS so
   * neither a mask nor discarded content can leak into the decoded answer.
   */
  const padAfterStop = (): void => {
    if (!eos || params.eosId === undefined) return;
    for (let position = eosPosition + 1; position < end; position += 1) {
      tokens[position] = params.eosId;
    }
  };

  while (remaining.length > 0 && stepsRun < cap && budget > 0 && !eos) {
    // Never start another forward once the coordinator asked us to stop.
    throwIfCancelled(params.isCancelled);
    const denoiseStarted = performance.now();
    const out = await (params.session
      ? params.session.denoiseTopK(model, tokens, remaining, start, blockEnd, THEIA_TOPK)
      : model.denoise_topk(tokens, remaining, start, blockEnd, THEIA_TOPK));
    // One line per denoise for the <5s acceptance gate. Only numeric stage
    // timings, position count and topK are logged: no URLs, keys or token ids.
    const timing: Partial<DllmTiming> = out.timing ?? {};
    const forwardMs = timing.forwardMs ?? 0;
    const logitsMs = timing.logitsMs ?? 0;
    const topkMs = timing.topkMs ?? 0;
    const totalMs = timing.totalMs ?? performance.now() - denoiseStarted;
    console.log(
      `[flaxia-node:theia] denoise forwardMs=${Math.round(forwardMs)} logitsMs=${Math.round(logitsMs)} ` +
        `topkMs=${Math.round(topkMs)} totalMs=${Math.round(totalMs)} ` +
        `positions=${remaining.length} topK=${THEIA_TOPK}`,
    );
    stepsRun += 1;
    budget -= 1;
    await params.onStep?.();
    // An abort can land while the forward runs. The worker's `onStep` already
    // throws with the coordinator's reason; this check also protects callers
    // that inject their own step callback (or none at all).
    throwIfCancelled(params.isCancelled);

    const rows: TopOneRow[] = remaining.map((position, row) => ({
      position,
      probability: Number(out.probabilities[row * out.topK] ?? 0),
      token: Number(out.tokenIds[row * out.topK] ?? 0),
    }));
    rows.sort((a, b) => b.probability - a.probability || a.position - b.position);
    pending = rows;
    // Qwen3.5 is a diffusion model: commit every position whose top-1
    // confidence clears the threshold in this forward. The legacy Qwen3 path
    // keeps the conservative one-token/stability protocol.
    const parallelDecode = model.architecture() === 'qwen3.5-dllm';

    // The previous forward already predicted these same positions. If its
    // top-1 tokens are identical, two consecutive forwards agree and the
    // block has converged.
    if (signaturesMatch(previousSignature, rows)) {
      // Confidence order is the order of `rows` (top probability first).
      // Commit every row: an EOS encountered here may be padding, and stopping
      // early would leave the rest of the block masked.
      for (const row of rows) commit(row);
      remaining = [];
      pending = [];
      stable = true;
      break;
    }

    // Normal step: Qwen3.5 commits every position >= 0.5 confidence; the
    // legacy path commits exactly one token, the most confident position.
    const chosen = parallelDecode
      ? rows.filter((row) => row.probability >= 0.5)
      : [];
    if (parallelDecode && chosen.length === 0) chosen.push(rows[0]);
    if (!parallelDecode) chosen.push(rows[0]);
    for (const row of chosen) {
      commit(row);
      if (eos) break;
    }
    if (eos) {
      remaining = [];
      pending = [];
      stable = true;
      break;
    }
    const committedPositions = new Set(chosen.map((row) => row.position));
    remaining = remaining.filter((position) => !committedPositions.has(position));
    pending = rows.filter((row) => !committedPositions.has(row.position));
    previousSignature = stabilitySignature(pending);
    if (remaining.length === 0) {
      stable = true;
      break;
    }
  }

  if (remaining.length > 0) {
    // Per-block cap or global budget ran out. Finalize from the last forward
    // so no masked token survives in the output.
    for (const row of pending) commit(row);
    remaining = [];
    stable = true;
  }
  padAfterStop();
  const confidence = clampConfidence(confidenceCount > 0 ? confidenceSum / confidenceCount : 0);
  // Theia's ensemble validator requires one finite [0, 1] probability per
  // block position, even for padded or never-predicted slots.
  const tokenProbs = Array.from({ length: THEIA_BLOCK_SIZE }, (_unused, offset) =>
    safeProbability(committedProbs[offset] ?? confidence, confidence),
  );

  return {
    steps: stepsRun,
    confidence,
    stable,
    eos,
    tokenProbs,
  };
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function safeProbability(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return clampConfidence(fallback);
  return Math.min(1, Math.max(0, value));
}

/**
 * Decode a generated range, dropping EOS padding.
 *
 * A block can emit EOS at any position other than the leftmost uncommitted one;
 * that token is padding and must not truncate the answer. When EOS really ends
 * generation, `denoiseChunk` pads the rest of the block with EOS as well, so
 * every EOS in a committed range can be skipped here. Leading whitespace is
 * also padding until the answer actually starts.
 */
export function decodeSpan(
  model: DllmModel,
  tokens: readonly number[],
  start: number,
  end: number,
  eosId: number | undefined,
): string {
  const ids: number[] = [];
  let sawContent = false;
  for (let position = start; position < end; position += 1) {
    const id = tokens[position];
    if (eosId !== undefined && id === eosId) continue;
    if (!sawContent) {
      // A decoded token can be a newline or a space; those are padding until
      // the answer actually starts.
      if (model.decode([id]).trim().length === 0) continue;
      sawContent = true;
    }
    ids.push(id);
  }
  return model.decode(ids);
}

function deltaId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `theia-${crypto.randomUUID()}`;
  }
  return `theia-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface RunTheiaOptions extends TheiaDenoiseOptions {
  /** Cache identity reported in the result; defaults to the pinned base dLLM. */
  modelId?: string;
  /** Host-owned dLLM session; reuses the committed prefix across rounds. */
  session?: DllmSessionHandle;
}

/**
 * Run one `theia-inference` task against an already-loaded model.
 *
 * Throws on a payload the node cannot serve (`expert` not distributed yet,
 * canvas too large, a span that is not token-aligned) instead of silently
 * returning a base-model result under an expert's name.
 */
export async function runTheiaInference(
  model: DllmModel,
  payload: TheiaInferencePayload,
  options: RunTheiaOptions = {},
): Promise<TheiaInferenceResult> {
  const startedAt = performance.now();
  const phase = payload.phase ?? 'generate';
  const expert = payload.expert;
  const loadedExpert = model.loraExpert?.();
  if (expert !== undefined) {
    if (!loadedExpert || loadedExpert !== expert) {
      throw new Error(
        `theia-inference: LoRA expert ${expert} is not distributed yet (base model only)`,
      );
    }
  } else if (loadedExpert) {
    throw new Error(`theia-inference: this node serves expert ${loadedExpert}; expert id is required`);
  }

  const prompt = buildChatTokens(model, payload.messages);
  const maskId = requireToken(model, '<|mask|>');
  const eosId = model.token_id('<|im_end|>') ?? model.eos_token_id?.();
  // `steps` is a per-block forward cap. Two forwards are needed to observe a
  // stable top-1 pair, so clamp up to the stability window and down to the
  // longest possible block.
  const steps = Math.max(
    STABILITY_WINDOW,
    Math.min(payload.steps ?? THEIA_DEFAULT_STEPS, THEIA_MAX_STEPS),
  );
  // The global budget is the only cap that spans blocks; the SDK validator
  // admits up to 4096, so clamp the node to the same bound.
  const totalBudget = Math.max(
    1,
    Math.min(payload.maxSteps ?? THEIA_DEFAULT_TOTAL_STEPS, THEIA_MAX_TOTAL_STEPS),
  );
  const modelId = options.modelId ?? THEIA_DLLM_MODEL_ID;

  if (phase === 'generate') {
    const newTokens = Math.max(
      1,
      Math.min(payload.maxNewTokens ?? THEIA_DEFAULT_NEW_TOKENS, THEIA_MAX_NEW_TOKENS),
    );
    if (prompt.length + newTokens > THEIA_MAX_CONTEXT_TOKENS) {
      throw new Error(
        `theia-inference: prompt (${prompt.length}) + new tokens (${newTokens}) exceed ${THEIA_MAX_CONTEXT_TOKENS}`,
      );
    }
    const tokens = [...prompt, ...new Array(newTokens).fill(maskId)];
    let stepsRun = 0;
    let eosCommitted = false;
    // Walk the response region left to right in forward windows. A wider
    // window denoises several training blocks per forward (same steps, same
    // commit rule), which amortises GPU weight loads and round trips.
    for (
      let blockStart = prompt.length;
      blockStart < tokens.length && stepsRun < totalBudget && !eosCommitted;
      blockStart += THEIA_FORWARD_BLOCK_TOKENS
    ) {
      throwIfCancelled(options.isCancelled);
      const blockEnd = Math.min(tokens.length, blockStart + THEIA_FORWARD_BLOCK_TOKENS);
      // The block cap is the response budget left, not the host's per-block
      // `steps` hint. Otherwise an 8-forward cap on a 32-token block would
      // commit the tail from ONE final prediction, which can contain EOS and
      // truncate the answer. Only a real global budget exhaustion may fall
      // back to that last-prediction finalization.
      const blockCap = Math.min(newTokens, totalBudget - stepsRun);
      const denoised = await denoiseChunk(model, tokens, blockStart, blockEnd, {
        steps: blockCap,
        budget: totalBudget - stepsRun,
        maskId,
        eosId,
        onStep: options.onStep,
        isCancelled: options.isCancelled,
        session: options.session,
      });
      stepsRun += denoised.steps;
      eosCommitted = denoised.eos;
      if (!denoised.stable) break;
    }
    return {
      output: decodeSpan(model, tokens, prompt.length, tokens.length, eosId).trim(),
      model: modelId,
      steps: stepsRun,
      expert,
      phase,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const canvas = payload.canvas;
  if (!canvas) {
    throw new Error('theia-inference: denoise requires a canvas');
  }
  const canvasTokens = tokenizeCanvas(model, canvas);
  const promptLength = prompt.length;
  const working = [...prompt, ...canvasTokens.tokens];
  const openSpans = canvasTokens.spans.filter(({ span, start, end }) => span.open && start < end);

  // Build blocks of at most one BD3LM block. A span that starts before the
  // current block ends but extends past it gets its own block; this prevents
  // "grouping" from chaining arbitrarily large blocks.
  const blocks: Array<{ start: number; end: number; spans: TheiaSpanTokens[] }> = [];
  for (const entry of openSpans) {
    const current = blocks[blocks.length - 1];
    if (!current || entry.start >= current.end) {
      blocks.push({
        start: entry.start,
        end: Math.max(entry.start + THEIA_BLOCK_SIZE, entry.end),
        spans: [entry],
      });
    } else if (entry.end <= current.end) {
      current.spans.push(entry);
    } else {
      blocks.push({
        start: entry.start,
        end: Math.max(entry.start + THEIA_BLOCK_SIZE, entry.end),
        spans: [entry],
      });
    }
  }

  const maxBlockEnd = blocks.reduce((max, block) => Math.max(max, block.end), 0);
  if (promptLength + maxBlockEnd + SPAN_CONTEXT_TOKENS > THEIA_MAX_CONTEXT_TOKENS) {
    throw new Error(
      `theia-inference: prompt (${promptLength}) + block (${maxBlockEnd}) exceed ` +
        `${THEIA_MAX_CONTEXT_TOKENS}; keep a block round small`,
    );
  }

  const deltas: TheiaDelta[] = [];
  // Absolute token position -> top-1 probability recorded when it committed.
  // Deltas need a 32-slot probability vector in span-token order; positions
  // outside a chunk fall back to the block confidence.
  const tokenProbsByPosition = new Map<number, number>();
  const round = payload.round ?? 0;
  const expertName = expert ?? 'base';
  let stepsRun = 0;
  let eosCommitted = false;
  for (const block of blocks) {
    throwIfCancelled(options.isCancelled);
    if (
      deltas.length >= MAX_THEIA_RESULT_DELTAS ||
      stepsRun >= totalBudget ||
      eosCommitted
    ) {
      break;
    }
    let blockConfidenceSum = 0;
    let blockTokens = 0;
    let blockComplete = true;
    // Long spans (or a block extended past 32 tokens) are generated left to
    // right in 32-token chunks, so every forward matches the training block.
    // Do not start the next chunk until this one has stabilized.
    for (let chunkStart = block.start; chunkStart < block.end; chunkStart += THEIA_BLOCK_SIZE) {
      throwIfCancelled(options.isCancelled);
      if (stepsRun >= totalBudget) {
        blockComplete = false;
        break;
      }
      const chunkEnd = Math.min(block.end, chunkStart + THEIA_BLOCK_SIZE);
      const absoluteEnd = promptLength + chunkEnd;
      while (working.length < absoluteEnd) working.push(maskId);
      const denoised = await denoiseChunk(model, working, promptLength + chunkStart, absoluteEnd, {
        steps,
        budget: totalBudget - stepsRun,
        maskId,
        eosId,
        onStep: options.onStep,
        isCancelled: options.isCancelled,
        session: options.session,
      });
      stepsRun += denoised.steps;
      if (denoised.eos) eosCommitted = true;
      if (!denoised.stable) {
        blockComplete = false;
        break;
      }
      for (let offset = 0; offset < denoised.tokenProbs.length; offset += 1) {
        tokenProbsByPosition.set(promptLength + chunkStart + offset, denoised.tokenProbs[offset]);
      }
      const count = chunkEnd - chunkStart;
      blockConfidenceSum += denoised.confidence * count;
      blockTokens += count;
    }
    if (!blockComplete) break;
    const blockConfidence = clampConfidence(
      blockTokens > 0 ? blockConfidenceSum / blockTokens : 0,
    );

    for (const [index, entry] of block.spans.entries()) {
      if (deltas.length >= MAX_THEIA_RESULT_DELTAS) break;
      const spanStart = promptLength + entry.start;
      // Grow the last span only when it reaches the end of the canvas; growing
      // into real following text would duplicate it (the op covers only the
      // original span characters).
      const atCanvasEnd = entry.end === canvasTokens.tokens.length;
      const growTo =
        index === block.spans.length - 1 && atCanvasEnd ? block.end : entry.end;
      let text = decodeSpan(model, working, spanStart, promptLength + growTo, eosId).trim();
      if (!text) continue;
      // A small span may grow into the rest of the block; the host guard still
      // bounds one replacement to MAX_THEIA_DELTA_TEXT_CHARS.
      if (text.length > MAX_THEIA_DELTA_TEXT_CHARS) {
        text = text.slice(0, MAX_THEIA_DELTA_TEXT_CHARS).trimEnd();
      }
      const delta: TheiaDelta = {
        id: deltaId(),
        expert: expertName,
        baseVersion: canvas.version,
        round,
        ops: [
          {
            kind: 'replace',
            span: [entry.span.start, entry.span.end],
            text,
            tokenProbs: Array.from({ length: THEIA_BLOCK_SIZE }, (_unused, offset) =>
              safeProbability(
                tokenProbsByPosition.get(promptLength + entry.start + offset) ?? blockConfidence,
                blockConfidence,
              ),
            ),
          },
        ],
        confidence: blockConfidence,
      };
      // The node must produce exactly what the host guard accepts.
      if (!isTheiaDelta(delta, canvas)) continue;
      deltas.push(delta);
    }
  }

  return {
    deltas,
    canvasVersion: canvas.version,
    round,
    model: modelId,
    steps: stepsRun,
    expert,
    phase,
    durationMs: Math.round(performance.now() - startedAt),
  };
}
