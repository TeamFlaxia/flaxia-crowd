import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DllmModel, DllmSessionHandle, DllmTopKOutput } from '../../vendor/friedflaxia/types';
import {
  acquireDllmSession,
  releaseCache,
  releaseDllmSessions,
} from '../friedflaxia/dllm';
import { runTheiaInference } from '../friedflaxia/theia';

const { sessionCtor } = vi.hoisted(() => ({
  sessionCtor: vi.fn(),
}));

vi.mock('../../vendor/friedflaxia/friedflaxia_wasm.js', () => ({
  DllmSession: class {
    constructor() {
      sessionCtor();
      return {
        clear: vi.fn(),
        free: vi.fn(),
        prefixLen: vi.fn(() => 0),
        denoiseTopK: vi.fn(),
      } as unknown as DllmSessionHandle;
    }
  },
}));

const SPECIALS: Record<string, number> = {
  '<|im_start|>': 1,
  '<|im_end|>': 2,
  '<|mask|>': 3,
  '<|endoftext|>': 4,
};

function fakeModel(): DllmModel {
  return {
    architecture: vi.fn(() => 'qwen3.5-dllm'),
    encode: vi.fn((text: string) => Uint32Array.from(Array.from(text, (c) => c.codePointAt(0) ?? 0))),
    decode: vi.fn((ids: Uint32Array | number[]) =>
      Array.from(ids as number[]).map((id) => String.fromCodePoint(id)).join(''),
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
      topK: 8,
    })),
  } as never;
}

function fakeSession(): DllmSessionHandle {
  const output = (positions: Uint32Array | number[], topK: number): DllmTopKOutput => ({
    positions: Array.from(positions as number[]),
    tokenIds: Array.from(positions as number[]).flatMap(() =>
      Array.from({ length: topK }, (_, index) => (index === 0 ? 88 : 0)),
    ),
    probabilities: Array.from(positions as number[]).flatMap(() =>
      Array.from({ length: topK }, (_, index) => (index === 0 ? 0.9 : 0.1 / (topK - 1))),
    ),
    confidence: Array.from(positions as number[]).map(() => 0.9),
    vocabSize: 200,
    topK,
    timing: { forwardMs: 12.4, logitsMs: 5.6, topkMs: 0.8, totalMs: 18.8 },
  });
  return {
    denoiseTopK: vi.fn(async (_model, tokens, positions, _start, _end, topK) =>
      output(positions, topK),
    ),
    prefixLen: vi.fn(() => 0),
    clear: vi.fn(),
    free: vi.fn(),
  };
}

describe('dLLM session reuse and denoise timing', () => {
  beforeEach(() => {
    sessionCtor.mockClear();
    releaseDllmSessions();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    releaseDllmSessions();
    vi.restoreAllMocks();
  });

  it('keys sessions by base model + canvas version and invalidates on change', async () => {
    const model = fakeModel();
    const first = await acquireDllmSession(model, 7);
    expect(await acquireDllmSession(model, 7)).toBe(first);
    const nextVersion = await acquireDllmSession(model, 8);
    expect(nextVersion).not.toBe(first);
    expect(sessionCtor).toHaveBeenCalledTimes(2);
    releaseCache({ includeBase: true });
    expect(sessionCtor).toHaveBeenCalledTimes(2);
    expect(await acquireDllmSession(model, 7)).not.toBe(first);
  });

  it('reuses one session for the same expert, phase, version and content', async () => {
    const model = fakeModel();
    const context = {
      expert: 'legal',
      phase: 'denoise' as const,
      messages: [{ role: 'user', content: 'rewrite this' }],
      canvasText: 'hello world',
    };
    const first = await acquireDllmSession(model, 3, context);
    const again = await acquireDllmSession(model, 3, context);
    expect(again).toBe(first);
    expect(sessionCtor).toHaveBeenCalledTimes(1);
  });

  it('disposes the old session and builds a new one when the prompt text changes', async () => {
    const model = fakeModel();
    const base = { phase: 'generate' as const, messages: [{ role: 'user', content: 'one' }] };
    const first = await acquireDllmSession(model, 1, base);
    const second = await acquireDllmSession(model, 1, {
      ...base,
      messages: [{ role: 'user', content: 'two' }],
    });
    expect(second).not.toBe(first);
    expect(first.free).toHaveBeenCalledTimes(1);
    expect(sessionCtor).toHaveBeenCalledTimes(2);
  });

  it('creates a separate session for a different expert', async () => {
    const model = fakeModel();
    const content = {
      phase: 'denoise' as const,
      messages: [{ role: 'user', content: 'hi' }],
      canvasText: 'canvas',
    };
    const base = await acquireDllmSession(model, 2, content);
    const expert = await acquireDllmSession(model, 2, { ...content, expert: 'legal' });
    expect(expert).not.toBe(base);
    expect(sessionCtor).toHaveBeenCalledTimes(2);
  });

  it('keeps generate and denoise sessions separate', async () => {
    const model = fakeModel();
    const shared = {
      messages: [{ role: 'user', content: 'hi' }],
      canvasText: 'canvas',
    };
    const generate = await acquireDllmSession(model, 4, { ...shared, phase: 'generate' });
    const denoise = await acquireDllmSession(model, 4, { ...shared, phase: 'denoise' });
    expect(denoise).not.toBe(generate);
    expect(sessionCtor).toHaveBeenCalledTimes(2);
  });

  it('reuses the committed prefix for the same canvas text across rounds', async () => {
    const model = fakeModel();
    const context = {
      expert: 'legal',
      phase: 'denoise' as const,
      messages: [{ role: 'user', content: 'continue' }],
      canvasText: 'same canvas text',
    };
    const first = await acquireDllmSession(model, 5, context);
    // `round` lives on the payload, not the session context: a later round with
    // unchanged content must reuse the committed prefix.
    const nextRound = await acquireDllmSession(model, 5, { ...context });
    expect(nextRound).toBe(first);
    expect(sessionCtor).toHaveBeenCalledTimes(1);
  });

  it('logs one timing line per denoise without token ids or URLs', async () => {
    const session = fakeSession();
    await runTheiaInference(fakeModel(), {
      messages: [{ role: 'user', content: 'hi' }],
      model: 'm',
      phase: 'generate',
      maxNewTokens: 1,
    } as never, { session });
    expect(session.denoiseTopK).toHaveBeenCalled();
    const lines = vi.mocked(console.log).mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('[flaxia-node:theia] denoise'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/forwardMs=\d+ logitsMs=\d+ topkMs=\d+ totalMs=\d+ positions=\d+ topK=8/);
      expect(line).not.toMatch(/https?:|tokenIds|88/);
    }
  });
});
