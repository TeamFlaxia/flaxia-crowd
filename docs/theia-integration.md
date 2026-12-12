# Theia integration contract (`theia-inference`)

Theia is the chat service that runs small diffusion language models (dLLMs) across
Crowd nodes and merges their token distributions asynchronously. This document
defines the protocol contract **and** the node executor that serves it.

## Status

| Piece | State |
|---|---|
| `WorkloadType` / `WORKLOAD_TYPES` | declared |
| `DEFAULT_WORKLOAD_TIMEOUT_MS` | 1,800,000 ms |
| `HEAVY_WORKLOADS` | yes (a node holds dLLM weights and runs iterative denoising) |
| `ROUTABLE_WORKLOADS` | yes (base-model executor) |
| Worker submit validator | `isTheiaInferencePayload` |
| Node executor | `packages/node/src/workloads/theia.ts` + `friedflaxia/theia.ts` |
| Pinned base dLLM | `qwen3.5-0.8b-diffusion` (Q8_0, 814 MB; zero-shot) |
| LoRA adapters | pinned via `THEIA_LORA_ADAPTERS`; unpinned `expert` → `PermanentTaskError` |
| Theia consumer | `TeamFlaxia/theia` `CrowdInference` (submit → poll/subscribe) / `EnsembleInference` (`THEIA_ENSEMBLE=1`) |

## Payload

```ts
interface TheiaInferencePayload {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string; id?: string; createdAt?: number }>;
  model: string;                 // base model, e.g. 'qwen-dlm-4b'
  phase?: 'generate' | 'denoise'; // default 'generate'
  expert?: string;               // LoRA adapter id, e.g. 'code' | 'math' | 'chat'
  canvas?: TheiaCanvas;          // required for phase 'denoise'
  round?: number;                // denoise round (freshness / stale detection)
  steps?: number;                // per-32-token-block forward cap, default 8
  maxSteps?: number;             // global forward budget, default 128
  maxNewTokens?: number;         // generate response budget, default 64
  strength?: number;             // Self-Repulsion λ, default 64
  temperature?: number;          // node-side sampling, default 0.6
  mergeRule?: 'confidence-count' | 'logit-mean' | 'probability-mean' | 'poe';
  theia?: { preferWarm?: boolean };
}
```

`phase: 'generate'` runs a complete response for one expert (baseline and the
existing Theia `CrowdInference` path). `phase: 'denoise'` runs at most `maxSteps`
denoise forwards over the supplied canvas (`canvas` is required, and forbidden
in generate mode) and returns edit deltas for the host reducer. `steps` is a
per-block forward cap (default 8), not the number of tokens committed per
forward: each forward commits exactly one token. `round` defaults to 0.
Placement is independent per task; there is no room or session record.

## Node executor

The node builds a Qwen chat prompt from `messages`, appends the canvas, masks the
open span tokens with `<|mask|>`, and runs low-confidence remasking with
`denoise_topk`:

- Open spans are grouped into **32-token blocks** (BD3LM's training block). A
  span longer than 32 tokens is generated left to right in 32-token chunks, not
  truncated. Closed spans stay in the text as context; if one falls inside a
  regenerated block its tokens are regenerated too, but no delta is returned
  for it.
- Open spans must fall on token boundaries, must not include leading/trailing
  whitespace, and are limited to `MAX_THEIA_DELTA_TEXT_CHARS` (512)
  characters. Otherwise the task fails with an explicit error instead of
  returning a delta the host would discard. Closed spans are only context and
  are not token-checked.
- The last span in a block grows into the generated tail **only when it ends at
  the canvas end**; otherwise it keeps its own token count so following text is
  not duplicated. Give the span enough characters for the expected answer.
- Each forward requests top-k for the still-masked positions of the **active**
  block only and commits the SINGLE most-confident position (tie broken by
  position order); the stabilizing forward instead commits the remainder in
  confidence order. The next 32-token block starts only after the current one
  is stabilized; a forward never denoises positions from two blocks.
- The prompt plus the padded block must fit `THEIA_MAX_CONTEXT_TOKENS = 512`
  (the validation model's training window). A canvas longer than
  `THEIA_MAX_CANVAS_CHARS = 16_000` is rejected before tokenization.
- `phase: 'generate'` walks the response region left to right in 32-token
  blocks, uses the same per-block loop, and stops at `<|im_end|>`.
  `maxNewTokens` bounds the response (default 64, max 256);
  `maxSteps` bounds forwards across all blocks (default 128).
- Control markers (`<|...|>`) in message or canvas text are rejected: the
  tokenizer matches them verbatim, so allowing them would inject turns.
- A requested `expert` is served only when the node has a matching pin in
  `THEIA_LORA_ADAPTERS`; an unpinned expert fails with `PermanentTaskError`
  (no retry) instead of falling back to the base model. An adapter-loaded node
  also rejects an expert-less payload. The node never silently returns a
  base-model answer under an expert's name.
- `temperature`, `strength`, `mergeRule` and `theia.preferWarm` are accepted by
  the contract but not used by this executor. `steps` is a per-block forward
  cap (clamped to at least 2 so two consecutive forwards can be compared, and
  at most 128); `result.steps` is the total forwards actually spent.
- At most `MAX_THEIA_RESULT_DELTAS` (64) deltas are returned per task. A
  replacement is capped at `MAX_THEIA_DELTA_TEXT_CHARS` (512) characters; a
  longer open span must be split by the host.
  `result.model` is the pinned cache id (`qwen3.5-0.8b-diffusion`), not the
  requested alias.

### Stabilization rule (32-token blocks)

The node processes the response region (generate) or each open-span chunk
(denoise) in **32-token blocks**, left to right, advancing one step at a time.
Within the active block, a normal forward commits exactly one token: the
remaining position with the highest top-1 probability (ties by position order).
The forward that detects stabilization commits the remainder in confidence
order. The block advances to the next 32-token block only when it is
**stabilized**, defined as the first of:

1. **All positions committed** — every token in the block is no longer masked.
2. **Top-1 set unchanged for 2 consecutive forwards** — for every still-masked
   position, the predicted top-1 token id from the latest forward equals the
   one from the immediately preceding forward. The remaining positions are then
   committed in confidence order (highest probability first) during that same
   forward.
3. **`<|im_end|>` committed at the leftmost uncommitted position** — generation
   stops entirely; no later block is started. EOS at any other position in the
   block is padding and does not stop the run.
4. **Global forward budget exhausted** — `maxSteps` (default 128) counts every
   forward across all blocks, so the node stops when it reaches zero.

The `steps` hint (default 8) is a per-block forward cap for `phase: 'denoise'`
only. In `phase: 'generate'` the block cap is the full response budget
(`min(maxNewTokens, remaining maxSteps)`), so all positions of a 32-token block
are committed by real forwards; falling back to the last forward's prediction
happens only when the global budget is actually exhausted. Either way, a mask
token never leaks into an answer or a delta, and the following forwards use the
next 32-token block; a block never reopens after it is left.

The pinned model is `qwen3.5-0.8b-diffusion` (Q8_0, SHA-256 pinned in the
FriedFlaxia manifest; 18 GatedDeltaNet + 6 full-attention layers). Nodes report it in `modelCache`, so the coordinator's
`resolveWarmModelId` can favor a warm node. The Qwen3.5 GDN conv/recurrent prefix is cached across committed blocks and
full-attention K/V is reused. Qwen3.5 commits every position with top-1
confidence >= 0.5 per forward (parallel diffusion decode); the legacy
qwen3-dllm path keeps one token per forward. The active block is still a full
forward, which is why the default step budget is small and the host timeout is
30 minutes. The coordinator therefore gives
`theia-inference` a 30-minute pending cap (other workloads keep five minutes):
a task waiting for an expert node is only failed permanently after its full
timeout budget, with `No eligible node picked up theia-inference before its
30-minute queue deadline`.

```ts
interface TheiaSpan {
  id: string;
  start: number;                 // UTF-16 offsets into canvas.text
  end: number;
}

interface TheiaCanvasSpan extends TheiaSpan {
  open: boolean;                 // false once committed (revisable if enabled)
}

interface TheiaCanvas {
  version: number;
  text: string;
  spans: TheiaCanvasSpan[];
}

type TheiaEditOp = {
  kind: 'replace';               // v1 is replace-only
  span: [number, number];        // must match an editable span
  text: string;
  tokenProbs?: number[];
};

interface TheiaDelta {
  id: string;                    // idempotency key
  expert: string;
  baseVersion: number;           // canvas version this proposal edits
  round: number;
  ops: TheiaEditOp[];
  confidence: number;            // 0..1, host calibrates it
  entropy?: number;
  ageRounds?: number;
}
```

**Delta granularity (v1).** `replace` only, with a span slot that may change
length when committed. Insert/delete need stable span ids and Levenshtein
alignment (LLaDA2.2 style) and are a later protocol version. Revisions of a
committed span are behind `allowRevisions`, which is off by default, so v1
commits each span once and cannot oscillate.

## Result

```ts
interface TheiaInferenceResult {
  output?: string;               // generate
  deltas?: TheiaDelta[];         // denoise
  canvasVersion?: number;
  round?: number;
  model: string;
  steps: number;
  expert?: string;
  phase?: 'generate' | 'denoise';
  tokens?: string[];
  expertCount?: number;          // host fan-out K
  mergeRule?: TheiaMergeRule;
  nodes?: Array<{
    nodeId: string;
    expert?: string;
    confidence: number;          // 0..1
    steps: number;
    deltaCount?: number;
    ageRounds?: number;          // staleness in merge rounds when merged
  }>;
  durationMs: number;
}
```

`nodes` and `expertCount` are **host-side aggregates**: a single node task returns one
expert's deltas, and a node cannot observe how many deltas were later superseded.

## Wire example: denoise round

One task per expert per canvas snapshot. `canvas.text` is capped at
`THEIA_MAX_CANVAS_CHARS = 16_000` characters (rejected before tokenization), and
`expert` is included only when Theia opts in with `THEIA_ENSEMBLE_SEND_EXPERT=1`
and the node has a matching `THEIA_LORA_ADAPTERS` pin.

```jsonc
// POST /crowd/tasks
{
  "workload": "theia-inference",
  "payload": {
    "messages": [{ "role": "user", "content": "..." }],
    "model": "qwen-dlm-4b",
    "phase": "denoise",
    "expert": "code",
    "canvas": {
      "version": 3,
      "text": "Use ____ to sort.",
      "spans": [{ "id": "s1", "start": 4, "end": 8, "open": true }]
    },
    "round": 2,
    "steps": 8
  },
  "timeoutMs": 120000,
  "priority": 3
}
```

`round` is the host's block-round stamp and `steps` is the per-block forward cap;
`result.steps` is the total forwards actually spent.

```jsonc
// GET /crowd/tasks/:id -> result (one expert's proposal)
{
  "model": "qwen3.5-0.8b-diffusion",
  "phase": "denoise",
  "expert": "code",
  "round": 2,
  "steps": 8,
  "canvasVersion": 3,
  "deltas": [
    {
      "id": "<uuid>",
      "expert": "code",
      "baseVersion": 3,
      "round": 2,
      "ops": [{ "kind": "replace", "span": [4, 8], "text": "np.argsort" }],
      "confidence": 0.82
    }
  ],
  "durationMs": 1234
}
```

The host batches `result.deltas` from all experts, checks `baseVersion`/`round`
and the delta-to-task `expert` binding, then reduces them into the next canvas
version.

## Host flow (target)

Theia is a **star topology**. The host owns the canvas and fans normal tasks out
to expert nodes; Crowd is a compute pool, not a session orchestrator.

1. The host builds a canvas (text + open span slots) for the response.
2. Every block round, it snapshots the canvas and submits one
   `theia-inference` task per expert (`phase: 'denoise'`, `steps: 8`, same
   `canvas.version`).
3. Each node runs its LoRA expert over the snapshot and returns `deltas`.
4. The host validates and accumulates deltas as evidence, then projects and
   commits with the gate (margin, support, persistence, cooldown, revision
   budget). Missing or slow experts contribute nothing to that round.
5. The committed canvas feeds the next block round until the stop rule fires
   (all spans committed, patience, or max rounds).

The reducer lives on the host. The coordinator only performs ordinary task
placement: each round is a set of independent tasks, and it stores no peer
transport, layer planner, hop HMAC or session record. `ageRounds` carries
staleness.

## Asynchrony

The research question is how much staleness the merge tolerates. Deltas carry
`baseVersion` and `round`; the host rejects a delta whose base version is not the
current snapshot and decays evidence by `decay^age`. A soft deadline (all experts
or `T` ms) means a straggler never blocks the round.

## WebSocket subscribe

For streaming task progress (Theia: `THEIA_CROWD_SUBSCRIBE=1`), Crowd exposes
`wss://<host>/crowd/subscribe?taskId=<taskId>`. The short-lived `subscribeToken`
returned by `POST /crowd/tasks` (or `GET /crowd/tasks/:id`) is carried as a
WebSocket subprotocol, never in the query string:

```
Sec-WebSocket-Protocol: flaxia-subscribe-v1, bearer.<subscribeToken>
```

The token is bound to one task id: a token for task A cannot stream task B.
Immediately after `open`, the client sends
`{"type":"flow-control","version":1}`; without it the coordinator applies a
fixed legacy in-flight window instead of per-token flow control. Server frames
are JSON:

| Frame | Meaning |
|---|---|
| `{"type":"token","token":...,"sequence":n}` | streamed token; `sequence` starts at 1 |
| `{"type":"reset","epoch":n}` | stream restarted; drop buffered tokens |
| `{"type":"done","result":...}` | terminal task result; close the socket |
| `{"type":"error","error":...}` | terminal error; close the socket |

For every `token` frame the client replies `{"type":"ack","sequence":n}` once
the token has been consumed. A subscriber that exceeds the in-flight
token/byte budget is paused; a slow consumer is closed with 1013. Polling
`GET /crowd/tasks/:id` remains the fallback when the WebSocket is unavailable.

## LoRA experts (v1)

Heterogeneous tokenizers are deferred. v1 uses one base model
(Qwen3.5-0.8B-diffusion; Qwen3-0.6B-bd3lm is kept only for legacy validation)
plus LoRA adapters for `code`,
`math`, and `chat`. The tokenizer and vocabulary are shared by construction, so
deltas and confidences are directly comparable.

- Distribution: base GGUF + adapter files, each pinned by SHA-256. Adapter pins
  are configured per Node in `THEIA_LORA_ADAPTERS`, a JSON object
  `id -> { url, sha256, maxBytes, revision }`; a requested `expert` without a
  pin fails with `PermanentTaskError`. Malformed pins are ignored with a
  `console.warn` naming the expert id and reason (pin values are never logged),
  so a typo does not silently remove an expert from `supportedTheiaExperts()`.
- Routing: `expertCapabilities` advertises `theia-expert-<id>` (for example
  `theia-expert-code`) alongside the existing `capabilities: WorkloadType[]`.

**Internal-test pins (Theia Alpha 0.1.0-alpha.1).** The current public pins are
DETERMINISTIC SEEDS generated by the FriedFlaxia RQ3 adapter factory, **not
trained experts** — use them only for wiring/E2E validation. They are published
at an immutable Hugging Face revision and mirrored in `theia/model-dev/adapters.json`:

```json
{
  "code": {
    "url": "https://huggingface.co/RemydreScarlet/theia-lora-adapters/resolve/148a0139aa0370e32fa153d46f68b4e0dcb9da38/theia-code-zero-f32.gguf",
    "sha256": "5e8f0bb1b7ff098ec3ae0483599f5aa354b5432e7df7978fb1e329aab8ceaf0f",
    "maxBytes": 80767200,
    "revision": "148a0139aa0370e32fa153d46f68b4e0dcb9da38"
  },
  "math": {
    "url": "https://huggingface.co/RemydreScarlet/theia-lora-adapters/resolve/148a0139aa0370e32fa153d46f68b4e0dcb9da38/theia-math-zero-f32.gguf",
    "sha256": "85457b47eef61ba66d0b04ad4ee8072753256e370e92773a9f13e1f84ed3e1fc",
    "maxBytes": 80767200,
    "revision": "148a0139aa0370e32fa153d46f68b4e0dcb9da38"
  },
  "chat": {
    "url": "https://huggingface.co/RemydreScarlet/theia-lora-adapters/resolve/148a0139aa0370e32fa153d46f68b4e0dcb9da38/theia-chat-zero-f32.gguf",
    "sha256": "7f2066cf98110c77a725e3a4f28506983e260c69c0ba3bd47c22ac97bd2f3529",
    "maxBytes": 80767200,
    "revision": "148a0139aa0370e32fa153d46f68b4e0dcb9da38"
  }
}
```

Verify pins before rollout with
`npm run validate:adapters -- --verify-download` in the Theia repo; it fetches
each file and checks SHA-256 and byte size.
- Warm placement: `modelCache` snapshot entries carry `adapterId` for resident
  experts (the base entry has none), so `preferWarm` favors a node that already
  holds the dLLM and the requested adapter.


## Validation

The SDK exports the same guards the node/worker should use:

```ts
isTheiaInferencePayload(value)                       // messages/model/phase/canvas
isTheiaCanvas(value)                                 // bounds + sorted spans
isTheiaDelta(value, canvas, { allowRevisions })      // op -> editable span match
```

`isTheiaDelta` needs the canvas because v1 ops must target an existing editable
span; a shape-only check would accept deltas the host discards. Each delta is
capped at 8 ops and 512 chars/op; a denoise result should keep at most
`MAX_THEIA_RESULT_DELTAS` (64). Message `id`/`createdAt` are validated when
present; unknown extra fields are ignored.

## Model candidates

License safety comes first; avoid PolyForm Noncommercial models.

| Model | Params | License | Role |
|---|---|---|---|
| `yifanyu/QwenDLM-4B` | 4B | Apache-2.0 | primary (Qwen3-4B block diffusion) |
| `nvidia/Nemotron-Labs-Diffusion-3B` | 3B | NVIDIA Open Model License | 3B alternative |
| `dllm-hub/Qwen3-0.6B-diffusion-bd3lm-v0.1` | 0.8B | Apache-2.0 | algorithm validation |

## Rollout checklist

- [x] Declare the payload/result contract, phase, canvas and delta types.
- [x] Add the submit validation branch in the worker using the SDK guards.
- [x] Add the node executor: `generate` and `denoise` over the pinned base dLLM.
- [x] Move `theia-inference` into `ROUTABLE_WORKLOADS` with the executor.
- [x] Add expert capabilities (`theia-expert-<id>` via `expertCapabilities`),
      distribute LoRA adapters via `THEIA_LORA_ADAPTERS` pins
      (`url`/`sha256`/`maxBytes`/`revision`) and extend warm `modelCache`
      entries with `adapterId` (T5).
- [x] Add the block/KV cache so a denoise step does not recompute the prefix.
      Committed prefixes live in wasm `DllmSession` instances. A session is keyed
      by model, expert, phase (`generate`/`denoise`), `canvas.version` and an
      FNV-1a fingerprint of the prompt + canvas text, so it is reused across
      rounds only while all of those are unchanged; any other change disposes
      the old prefix and builds a fresh session.
- [ ] Add a Theia single-expert / multi-expert generation check.
