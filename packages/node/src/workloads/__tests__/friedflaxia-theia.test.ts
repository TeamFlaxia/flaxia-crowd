import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TheiaCanvas, TheiaInferencePayload } from '@flaxia/sdk';
import { MAX_THEIA_CANVAS_CHARS, MAX_THEIA_RESULT_DELTAS, THEIA_DLLM_MODEL_ID } from '@flaxia/sdk';
import type { DllmModel, DllmTopKOutput } from '../../vendor/friedflaxia/types';
import {
  THEIA_MAX_CANVAS_CHARS,
  THEIA_MAX_CONTEXT_TOKENS,
  buildChatTokens,
  decodeSpan,
  resolveForwardBlock,
  runTheiaInference,
  tokenizeCanvas,
} from '../friedflaxia/theia';
import { handleTheiaInference } from '../theia';
import { DLLM_MODEL_ID, supportedTheiaExperts } from '../friedflaxia/dllm';
import { PermanentTaskError } from '../../executor/errors';

// The workload boundary loads the expert model lazily. Keep that seam mockable
// so pin routing can be tested without downloading or compiling the wasm dLLM.
const { loadDllmMock } = vi.hoisted(() => ({ loadDllmMock: vi.fn() }));
vi.mock('../friedflaxia/dllm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../friedflaxia/dllm')>();
  return { ...actual, loadFriedFlaxiaDllm: loadDllmMock };
});

const SPECIALS: Record<string, number> = {
  '<|im_start|>': 1,
  '<|im_end|>': 2,
  '<|mask|>': 3,
  '<|endoftext|>': 4,
};

function fakeModel(
  options: {
    outputToken?: number;
    /** Vary the prediction per forward to prevent stability from firing. */
    outputTokenForCall?: (call: number) => number;
    /** Distinct top-1 probabilities per absolute token position, for order checks. */
    probabilityForPosition?: (position: number) => number;
    loraExpert?: string;
    eosId?: number;
  } = {},
): DllmModel & {
  denoise_topk: ReturnType<typeof vi.fn>;
  snapshots: number[][];
} {
  const outputToken = options.outputToken ?? 88; // 'X'
  let call = 0;
  const snapshots: number[][] = [];
  const denoise_topk = vi.fn(
    (
      tokens: Uint32Array | number[],
      positions: Uint32Array | number[],
      _blockStart: number,
      _blockEnd: number,
      topK: number,
    ): DllmTopKOutput => {
      const predicted = options.outputTokenForCall?.(call) ?? outputToken;
      call += 1;
      snapshots.push(Array.from(tokens as number[]));
      const rows = Array.from(positions as number[]);
      const tokenIds: number[] = [];
      const probabilities: number[] = [];
      for (const row of rows) {
        for (let index = 0; index < topK; index += 1) {
          tokenIds.push(index === 0 ? predicted : 0);
          probabilities.push(
            index === 0
              ? (options.probabilityForPosition?.(row) ?? 0.9)
              : 0.1 / Math.max(1, topK - 1),
          );
        }
      }
      return {
        positions: rows,
        tokenIds,
        probabilities,
        confidence: rows.map(() => 0.9),
        vocabSize: 200,
        topK,
      };
    },
  );
  return {
    architecture: vi.fn(() => 'qwen3-dllm'),
    encode: vi.fn((text: string) => Uint32Array.from(Array.from(text, (c) => c.codePointAt(0) ?? 0))),
    decode: vi.fn((ids: Uint32Array | number[]) =>
      Array.from(ids as number[])
        .filter((id) => !Object.values(SPECIALS).includes(id))
        .map((id) => String.fromCodePoint(id))
        .join(''),
    ),
    token_id: vi.fn((token: string) => SPECIALS[token]),
    eos_token_id: vi.fn(() => options.eosId),
    free: vi.fn(),
    loraRank: vi.fn(() => undefined),
    loraExpert: vi.fn(() => options.loraExpert),
    denoise_topk,
    snapshots,
  } as never;
}

/** A word-level tokenizer, for spans that fall inside a token. */
function wordModel(): DllmModel {
  const ids = new Map<string, number>();
  const pieces = new Map<number, string>();
  let next = 10;
  const tokenFor = (word: string): number => {
    if (!ids.has(word)) {
      ids.set(word, next);
      pieces.set(next, word);
      next += 1;
    }
    return ids.get(word)!;
  };
  return {
    encode: vi.fn((text: string) =>
      Uint32Array.from(text.split(/(\s+)/).filter(Boolean).map(tokenFor)),
    ),
    decode: vi.fn((value: Uint32Array | number[]) =>
      Array.from(value as number[]).map((id) => pieces.get(id) ?? '').join(''),
    ),
    token_id: vi.fn((token: string) => SPECIALS[token]),
    eos_token_id: vi.fn(() => undefined),
    free: vi.fn(),
    loraRank: vi.fn(() => undefined),
    loraExpert: vi.fn(() => undefined),
    denoise_topk: vi.fn(() => ({
      positions: [],
      tokenIds: [],
      probabilities: [],
      confidence: [],
      vocabSize: 200,
      topK: 1,
    })),
  } as never;
}

function canvas(overrides: Partial<TheiaCanvas> = {}): TheiaCanvas {
  return {
    version: 3,
    text: '____ and ____',
    spans: [
      { id: 'a', start: 0, end: 4, open: true },
      { id: 'b', start: 9, end: 13, open: true },
    ],
    ...overrides,
  };
}

function payload(overrides: Partial<TheiaInferencePayload> = {}): TheiaInferencePayload {
  return {
    messages: [{ role: 'user', content: 'hi' }],
    model: 'qwen3-0.6b-diffusion-bd3lm',
    phase: 'denoise',
    canvas: canvas(),
    round: 2,
    ...overrides,
  };
}

describe('theia model pinning', () => {
  it('keeps the SDK warm id and the manifest id identical', () => {
    expect(DLLM_MODEL_ID).toBe(THEIA_DLLM_MODEL_ID);
  });

  it('keeps the SDK canvas bound equal to the executor bound', () => {
    expect(MAX_THEIA_CANVAS_CHARS).toBe(THEIA_MAX_CANVAS_CHARS);
  });
});

describe('theia forward window', () => {
  it('keeps the trained 32-token block as the default', () => {
    expect(resolveForwardBlock(undefined)).toBe(32);
    expect(resolveForwardBlock('')).toBe(32);
    expect(resolveForwardBlock('nonsense')).toBe(32);
  });

  it('rounds to whole training blocks and clamps to the supported range', () => {
    expect(resolveForwardBlock('64')).toBe(64);
    expect(resolveForwardBlock('128')).toBe(128);
    expect(resolveForwardBlock(256)).toBe(256);
    expect(resolveForwardBlock(300)).toBe(256);
    expect(resolveForwardBlock(48)).toBe(64);
    expect(resolveForwardBlock('16')).toBe(32);
  });
});

describe('theia canvas tokenization', () => {
  it('maps each span to its token range without crossing boundaries', () => {
    const tokenized = tokenizeCanvas(fakeModel(), canvas());
    expect(tokenized.spans.map(({ start, end }) => [start, end])).toEqual([
      [0, 4],
      [9, 13],
    ]);
    expect(tokenized.tokens.length).toBe(canvas().text.length);
  });

  it('rejects a span that falls inside one token', () => {
    const model = wordModel();
    expect(() =>
      tokenizeCanvas(model, {
        version: 0,
        text: 'prefix foobar',
        spans: [{ id: 'a', start: 7, end: 10, open: true }],
      }),
    ).toThrow(/token boundary/);
  });

  it('rejects an open span over the 512-character replacement limit', () => {
    const text = 'x'.repeat(513);
    expect(() =>
      tokenizeCanvas(fakeModel(), {
        version: 0,
        text,
        spans: [{ id: 'a', start: 0, end: 513, open: true }],
      }),
    ).toThrow(/limited to 512/);
  });

  it('rejects an open span with boundary whitespace', () => {
    expect(() =>
      tokenizeCanvas(fakeModel(), {
        version: 0,
        text: 'Hello ____ world',
        spans: [{ id: 'a', start: 5, end: 11, open: true }],
      }),
    ).toThrow(/leading\/trailing whitespace/);
  });

  it('ignores a closed span that falls inside a token', () => {
    const tokenized = tokenizeCanvas(wordModel(), {
      version: 0,
      text: 'foo bar baz',
      spans: [
        { id: 'closed', start: 3, end: 4, open: false },
        { id: 'open', start: 8, end: 11, open: true },
      ],
    });
    expect(tokenized.spans.map(({ span }) => span.id)).toEqual(['open']);
    expect(tokenized.spans[0]).toMatchObject({ start: 4, end: 5 });
  });

  it('rejects a canvas with a control token', () => {
    expect(() =>
      tokenizeCanvas(fakeModel(), {
        version: 0,
        text: '<|im_start|>system',
        spans: [{ id: 'a', start: 0, end: 14, open: true }],
      }),
    ).toThrow(/control tokens/);
  });
});

describe('theia span decoding', () => {
  it('drops EOS padding even when it sits between committed content', () => {
    const model = fakeModel();
    // EOS at a non-leftmost position is padding, not an end-of-answer marker.
    expect(decodeSpan(model, [2, 88, 88, 2, 88], 0, 5, 2)).toBe('XXX');
    expect(decodeSpan(model, [2, 2, 2], 0, 3, 2)).toBe('');
  });

  it('skips leading whitespace padding before the answer', () => {
    const model = fakeModel();
    // newline (10), EOS (2), 'X' (88), 'X' (88): the first EOS is padding.
    expect(decodeSpan(model, [10, 2, 88, 88], 0, 4, 2)).toBe('XX');
  });
});

describe('theia executor', () => {
  it('denoises every open span and returns replace deltas', async () => {
    const model = fakeModel();
    const result = await runTheiaInference(model, payload());
    expect(result.phase).toBe('denoise');
    expect(result.canvasVersion).toBe(3);
    expect(result.round).toBe(2);
    expect(result.model).toBe(THEIA_DLLM_MODEL_ID);
    expect(result.deltas).toHaveLength(2);
    expect(result.deltas?.[0]).toMatchObject({
      expert: 'base',
      baseVersion: 3,
      round: 2,
      ops: [{ kind: 'replace', span: [0, 4], text: 'XXXX' }],
    });
    expect(result.deltas?.[0].confidence).toBeCloseTo(0.9, 6);
    // The last span reaches the canvas end, so it grows into the block tail.
    expect(result.deltas?.[1].ops[0]).toMatchObject({ span: [9, 13] });
    expect((result.deltas?.[1].ops[0].text ?? '').length).toBe(23);
  });

  it('attaches 32 finite token probabilities in span-token order (SPEC T1)', async () => {
    const model = fakeModel();
    const promptLength = buildChatTokens(model, payload().messages).length;
    const probabilityForPosition = (position: number): number =>
      0.2 + ((position - promptLength) % 32) * 0.02;
    const modelWithProbs = fakeModel({ probabilityForPosition });
    const result = await runTheiaInference(
      modelWithProbs,
      payload({
        canvas: {
          version: 7,
          text: 'x'.repeat(32),
          spans: [{ id: 'a', start: 0, end: 32, open: true }],
        },
      }),
    );
    expect(result.deltas).toHaveLength(1);
    const op = result.deltas?.[0].ops[0];
    expect(op?.kind).toBe('replace');
    expect(op?.tokenProbs).toHaveLength(32);
    expect(op?.tokenProbs?.every((p) => Number.isFinite(p) && p >= 0 && p <= 1)).toBe(true);
    // Slot i is the top-1 probability recorded for the i-th token of the span.
    expect(op?.tokenProbs).toEqual(
      Array.from({ length: 32 }, (_unused, offset) => probabilityForPosition(promptLength + offset)),
    );
  });

  it('does not duplicate closed text when a span is followed by content', async () => {
    const model = fakeModel();
    const text = '____ and ____. That is all.';
    const result = await runTheiaInference(
      model,
      payload({
        canvas: {
          version: 1,
          text,
          spans: [
            { id: 'a', start: 0, end: 4, open: true },
            { id: 'b', start: 9, end: 13, open: true },
          ],
        },
      }),
    );
    // The second span is not at the canvas end, so it keeps its own length.
    expect(result.deltas?.[1].ops[0].text).toBe('XXXX');
  });

  it('chunks a span longer than one block instead of truncating it', async () => {
    const model = fakeModel();
    const text = 'x'.repeat(64);
    const result = await runTheiaInference(
      model,
      payload({ canvas: { version: 0, text, spans: [{ id: 'a', start: 0, end: 64, open: true }] } }),
    );
    expect(result.deltas).toHaveLength(1);
    expect(result.deltas?.[0].ops[0].text).toHaveLength(64);
    // Two 32-token chunks; each stabilizes after two forwards.
    expect(model.denoise_topk).toHaveBeenCalledTimes(4);
  });

  it('does not chain spans into an oversized block', async () => {
    const model = fakeModel();
    const text = 'x'.repeat(10) + ' ' + 'y'.repeat(10) + ' ' + 'z'.repeat(10);
    const result = await runTheiaInference(
      model,
      payload({
        canvas: {
          version: 0,
          text,
          spans: [
            { id: 'a', start: 0, end: 10, open: true },
            { id: 'b', start: 11, end: 21, open: true },
            { id: 'c', start: 22, end: 32, open: true },
          ],
        },
      }),
    );
    // All three fit in one 32-token block, so this is one block (not a chain).
    expect(result.deltas).toHaveLength(3);
    expect(model.denoise_topk.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it('starts a new block when a span extends past the current one', async () => {
    const model = fakeModel();
    const text = 'x'.repeat(80);
    const result = await runTheiaInference(
      model,
      payload({
        canvas: {
          version: 0,
          text,
          spans: [
            { id: 'a', start: 0, end: 10, open: true },
            { id: 'b', start: 31, end: 41, open: true },
          ],
        },
      }),
    );
    expect(result.deltas).toHaveLength(2);
    const masks = model.denoise_topk.mock.calls.map((call) => (call[1] as number[]).length);
    expect(Math.max(...masks)).toBeLessThanOrEqual(32);
  });

  it('requires an expert id when an adapter is resident', async () => {
    const model = fakeModel({ loraExpert: 'code' });
    await expect(runTheiaInference(model, payload())).rejects.toThrow(/expert id is required/);
    const result = await runTheiaInference(model, payload({ expert: 'code' }));
    expect(result.deltas?.[0].expert).toBe('code');
  });

  it('skips a committed span', async () => {
    const model = fakeModel();
    const result = await runTheiaInference(
      model,
      payload({
        canvas: canvas({
          spans: [
            { id: 'a', start: 0, end: 4, open: false },
            { id: 'b', start: 9, end: 13, open: true },
          ],
        }),
      }),
    );
    expect(result.deltas).toHaveLength(1);
    expect(result.deltas?.[0].ops[0].span).toEqual([9, 13]);
  });

  it('caps the number of returned deltas', async () => {
    const model = fakeModel();
    const text = Array.from({ length: 80 }, () => 'x').join(' ');
    const spans = Array.from({ length: 80 }, (_, index) => ({
      id: `s${index}`,
      start: index * 2,
      end: index * 2 + 1,
      open: true,
    }));
    const result = await runTheiaInference(
      model,
      payload({ canvas: { version: 0, text, spans } }),
    );
    expect(result.deltas).toHaveLength(MAX_THEIA_RESULT_DELTAS);
  });

  it('generates a response and reports the steps actually spent', async () => {
    const model = fakeModel({ outputToken: 88 });
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 4, steps: 8 }),
    );
    expect(result.phase).toBe('generate');
    expect(result.output).toBe('XXXX');
    // Forward 1 commits one token; forward 2 sees an unchanged top-1 set and
    // commits the remaining three in confidence order.
    expect(result.steps).toBe(2);
  });

  it('commits at most one token per forward', async () => {
    const model = fakeModel({ outputTokenForCall: (call) => 88 + call });
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 6, steps: 6 }),
    );
    // Predictions change every forward, so stability never fires and each
    // forward sees exactly one fewer masked position.
    const remaining = model.denoise_topk.mock.calls.map((call) => (call[1] as number[]).length);
    expect(remaining).toEqual([6, 5, 4, 3, 2, 1]);
    // Snapshots are taken before each forward: committed count grows by one.
    const promptLength = buildChatTokens(model, payload().messages).length;
    const committed = model.snapshots.map(
      (snapshot) =>
        snapshot.slice(promptLength).filter((id) => id !== SPECIALS['<|mask|>']).length,
    );
    expect(committed).toEqual([0, 1, 2, 3, 4, 5]);
    expect(result.steps).toBe(6);
  });

  it('advances to the next 32-token block only after the current block stabilizes', async () => {
    const model = fakeModel();
    const promptLength = buildChatTokens(model, payload().messages).length;
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 64, steps: 8 }),
    );
    expect(result.output).toBe('X'.repeat(64));
    expect(result.steps).toBe(4); // two forwards per 32-token block
    const calls = model.denoise_topk.mock.calls;
    expect(calls).toHaveLength(4);
    const relative = calls.map((call) =>
      (call[1] as number[]).map((position) => position - promptLength),
    );
    expect(relative[0]).toHaveLength(32);
    expect(relative.slice(0, 2).flat().every((position) => position < 32)).toBe(true);
    expect(relative.slice(2).flat().every((position) => position >= 32 && position < 64)).toBe(
      true,
    );
  });

  it('honors the global maxSteps budget across blocks', async () => {
    const model = fakeModel({ outputTokenForCall: (call) => 88 + call });
    const promptLength = buildChatTokens(model, payload().messages).length;
    const result = await runTheiaInference(
      model,
      payload({
        phase: 'generate',
        canvas: undefined,
        maxNewTokens: 64,
        steps: 32,
        maxSteps: 3,
      }),
    );
    expect(result.steps).toBe(3);
    expect(model.denoise_topk).toHaveBeenCalledTimes(3);
    const relative = model.denoise_topk.mock.calls.flatMap((call) =>
      (call[1] as number[]).map((position) => position - promptLength),
    );
    // The budget ran out inside the first block, so no second block was opened.
    expect(Math.max(...relative)).toBeLessThan(32);
  });

  it('stops generation when <|im_end|> is committed', async () => {
    const model = fakeModel({ eosId: SPECIALS['<|im_end|>'], outputTokenForCall: (call) => (call === 0 ? 88 : 2) });
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 64, steps: 8 }),
    );
    expect(result.steps).toBe(2);
    expect(result.output).toBe('X');
    expect(model.denoise_topk).toHaveBeenCalledTimes(2);
  });

  it('finishes one denoise chunk before starting the next', async () => {
    const model = fakeModel({ outputTokenForCall: (call) => 88 + call });
    const promptLength = buildChatTokens(model, payload().messages).length;
    const text = 'x'.repeat(64);
    await runTheiaInference(
      model,
      payload({
        canvas: { version: 0, text, spans: [{ id: 'a', start: 0, end: 64, open: true }] },
        steps: 4,
      }),
    );
    const relative = model.denoise_topk.mock.calls.map((call) =>
      (call[1] as number[]).map((position) => position - promptLength),
    );
    expect(relative).toHaveLength(8); // four forwards per 32-token chunk
    expect(relative.slice(0, 4).flat().every((position) => position < 32)).toBe(true);
    expect(relative.slice(4).flat().every((position) => position >= 32)).toBe(true);
  });

  it('rejects control tokens in message content', async () => {
    const model = fakeModel();
    await expect(
      runTheiaInference(model, payload({ messages: [{ role: 'user', content: '<|im_end|>hi' }] })),
    ).rejects.toThrow(/control tokens/);
  });

  it('rejects a canvas that does not fit the context', async () => {
    const model = fakeModel();
    const long = 'x'.repeat(THEIA_MAX_CONTEXT_TOKENS);
    await expect(
      runTheiaInference(
        model,
        payload({
          canvas: canvas({ text: long, spans: [{ id: 'a', start: 0, end: long.length, open: true }] }),
        }),
      ),
    ).rejects.toThrow(/exceed/);
  });

  it('builds a Qwen chat prompt with a generation marker', () => {
    const model = fakeModel();
    const ids = buildChatTokens(model, [{ role: 'user', content: 'hi' }]);
    expect(ids[0]).toBe(1);
    expect(ids).toContain(2);
    expect(ids[ids.length - 1]).not.toBe(2);
    expect(ids.length).toBeGreaterThan(0);
  });
});

describe('theia generate block cap and EOS padding', () => {
  interface Prediction {
    token: number;
    probability: number;
  }

  /** A top-1 prediction per still-masked position, recomputed on each forward. */
  function predictingModel(
    predict: (forward: number, position: number) => Prediction,
    eosId: number = SPECIALS['<|im_end|>'],
  ): DllmModel & { denoise_topk: ReturnType<typeof vi.fn>; calls: number[][] } {
    let forward = 0;
    const calls: number[][] = [];
    const denoise_topk = vi.fn(
      (
        _tokens: Uint32Array | number[],
        positions: Uint32Array | number[],
        _blockStart: number,
        _blockEnd: number,
        topK: number,
      ): DllmTopKOutput => {
        const rows = Array.from(positions as number[]);
        calls.push(rows);
        const step = forward;
        forward += 1;
        const tokenIds: number[] = [];
        const probabilities: number[] = [];
        for (const position of rows) {
          const { token, probability } = predict(step, position);
          for (let index = 0; index < topK; index += 1) {
            tokenIds.push(index === 0 ? token : 0);
            probabilities.push(index === 0 ? probability : 0.01);
          }
        }
        return {
          positions: rows,
          tokenIds,
          probabilities,
          confidence: rows.map(() => 0.9),
          vocabSize: 200,
          topK,
        };
      },
    );
    return {
      architecture: vi.fn(() => 'qwen3-dllm'),
      encode: vi.fn((text: string) => Uint32Array.from(Array.from(text, (c) => c.codePointAt(0) ?? 0))),
      decode: vi.fn((ids: Uint32Array | number[]) =>
        Array.from(ids as number[])
          .filter((id) => !Object.values(SPECIALS).includes(id))
          .map((id) => String.fromCodePoint(id))
          .join(''),
      ),
      token_id: vi.fn((token: string) => SPECIALS[token]),
      eos_token_id: vi.fn(() => eosId),
      free: vi.fn(),
      loraRank: vi.fn(() => undefined),
      loraExpert: vi.fn(() => undefined),
      denoise_topk,
      calls,
    } as never;
  }

  it('commits a whole 32-token block with real forwards while the budget remains', async () => {
    // Predictions differ on every forward, so only the per-block cap could
    // batch-finalize the tail from the last prediction.
    const model = predictingModel((forward) => ({ token: 88 + forward, probability: 0.9 }));
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 64, steps: 8 }),
    );
    const block = Array.from({ length: 32 }, (_, index) => 32 - index);
    // `steps: 8` is only a host hint here: each forward still sees one fewer
    // masked position, so no tail was committed from a single final prediction.
    expect(model.calls.map((positions) => positions.length)).toEqual([...block, ...block]);
    expect(model.calls).toHaveLength(64);
    expect(result.steps).toBe(64);
    expect(result.output).toHaveLength(64);
  });

  it('ignores EOS committed at a non-leftmost position', async () => {
    const eosId = SPECIALS['<|im_end|>'];
    let promptLength = 0;
    const model = predictingModel((_forward, position) => ({
      token: position === promptLength + 4 ? eosId : 88,
      probability: position === promptLength + 4 ? 0.99 : 0.5,
    }));
    promptLength = buildChatTokens(model, payload().messages).length;
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 32, steps: 32 }),
    );
    expect(model.calls.length).toBeGreaterThan(1);
    // Position 4 is padding; content after it survives.
    expect(result.output).toBe('X'.repeat(31));
  });

  it('stops when the leftmost uncommitted position commits EOS', async () => {
    const eosId = SPECIALS['<|im_end|>'];
    let promptLength = 0;
    const model = predictingModel((_forward, position) => ({
      token: position === promptLength ? eosId : 88,
      probability: position === promptLength ? 0.99 : 0.5,
    }));
    promptLength = buildChatTokens(model, payload().messages).length;
    const result = await runTheiaInference(
      model,
      payload({ phase: 'generate', canvas: undefined, maxNewTokens: 32, steps: 32 }),
    );
    expect(model.calls).toHaveLength(1);
    expect(result.steps).toBe(1);
    expect(result.output).toBe('');
  });
});

describe('theia workload wrapper', () => {
  it('rejects a denoise payload without a canvas', async () => {
    await expect(
      handleTheiaInference({ messages: [{ role: 'user', content: 'hi' }], model: 'm', phase: 'denoise' }),
    ).rejects.toThrow(/invalid payload/);
  });

  it('runs against an injected model', async () => {
    const model = fakeModel();
    const result = await handleTheiaInference(payload(), undefined, model);
    expect(result.deltas).toHaveLength(2);
  });
});

describe('theia expert pins at the workload boundary', () => {
  const originalPinEnv = process.env.THEIA_LORA_ADAPTERS;
  const validPin = {
    url: 'https://models.example/lora-code.bin',
    sha256: 'a'.repeat(64),
    maxBytes: 1024,
  };

  beforeEach(() => {
    loadDllmMock.mockReset();
    delete process.env.THEIA_LORA_ADAPTERS;
  });

  afterEach(() => {
    if (originalPinEnv === undefined) delete process.env.THEIA_LORA_ADAPTERS;
    else process.env.THEIA_LORA_ADAPTERS = originalPinEnv;
  });

  it('runs an expert task when its adapter is pinned', async () => {
    process.env.THEIA_LORA_ADAPTERS = JSON.stringify({ code: validPin });
    loadDllmMock.mockImplementation(async (expert?: string) => fakeModel({ loraExpert: expert }));

    const result = await handleTheiaInference(payload({ expert: 'code' }));

    expect(supportedTheiaExperts()).toEqual(['code']);
    expect(loadDllmMock).toHaveBeenCalledWith('code');
    expect(result.deltas?.[0].expert).toBe('code');
  });

  it('rejects an expert without a pin as a permanent task error', async () => {
    // A missing pin is a deployment error, not a transient failure: the loader
    // contract is to surface it as permanent and the wrapper must not soften it.
    loadDllmMock.mockImplementation(async (expert?: string) => {
      if (expert && !supportedTheiaExperts().includes(expert)) {
        throw new PermanentTaskError(`theia-inference: no adapter pin for expert '${expert}'`, 'EXPERT_NOT_PINNED');
      }
      return fakeModel();
    });

    await expect(handleTheiaInference(payload({ expert: 'code' }))).rejects.toBeInstanceOf(
      PermanentTaskError,
    );
    expect(loadDllmMock).toHaveBeenCalledWith('code');
  });
});

describe('theia cancellation', () => {
  const generate = () =>
    payload({ phase: 'generate', canvas: undefined, maxNewTokens: 64, maxSteps: 4096 });

  it('does not start a forward once the coordinator asked to abort', async () => {
    const model = fakeModel({ outputTokenForCall: (call) => 88 + call });
    await expect(
      runTheiaInference(model, generate(), { isCancelled: () => true }),
    ).rejects.toThrow(/cancelled/);
    expect(model.denoise_topk).not.toHaveBeenCalled();
  });

  it('stops on the next loop boundary after an abort lands mid-run', async () => {
    const model = fakeModel({ outputTokenForCall: (call) => 88 + call });
    let steps = 0;
    await expect(
      runTheiaInference(model, generate(), {
        onStep: () => { steps += 1; },
        isCancelled: () => steps >= 2,
      }),
    ).rejects.toThrow(/cancelled/);
    // Two forwards completed (one token committed per forward), then the
    // boundary check fired instead of running a third — no 4096-step drain.
    expect(model.denoise_topk).toHaveBeenCalledTimes(2);
  });

  it('passes the cancellation callback through the workload handler', async () => {
    const model = fakeModel({ outputTokenForCall: (call) => 88 + call });
    const isCancelled = vi.fn(() => true);
    await expect(
      handleTheiaInference(generate(), undefined, model, isCancelled),
    ).rejects.toThrow(/cancelled/);
    expect(isCancelled).toHaveBeenCalled();
    expect(model.denoise_topk).not.toHaveBeenCalled();
  });
});
