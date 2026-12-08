import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index";
import type {
  TaskRecord,
  TaskQueueStats,
  NodeResourceReport,
  NodeModelCacheSnapshot,
  WarmModelRange,
  WorkloadType,
} from "@flaxia/sdk";
import {
  DEFAULT_WORKLOAD_TIMEOUT_MS,
  HEAVY_WORKLOADS,
  MAX_SUBSCRIBER_INFLIGHT_TOKENS,
  MAX_SUBSCRIBER_INFLIGHT_BYTES,
  SUBSCRIBER_ACK_TIMEOUT_MS,
  SUBSCRIBER_PAUSE_AT_TOKENS,
  SUBSCRIBER_RESUME_AT_TOKENS,
  validateNodeResourceReport,
  isNodeModelCacheSnapshot,
  isTheiaExpertCapability,
  theiaExpertCapability,
  THEIA_DLLM_MODEL_ID,
  parseIPv6Address,
} from "@flaxia/sdk";
import { clampByteCapacity, createWebhookSignature, MAX_NODE_EXPERT_CAPABILITIES, validateCallbackUrl } from "../security";
import { parseWarmModels } from "../crowd";
import {
  selectBestPlacementCandidate,
  reservationBlocksAllocation,
  reservationMatches,
  type NodeReservation,
  type PlacementCandidate,
} from "./scheduler";
import { orderPendingTasks, parseTenantSchedulingWeights, TASK_PRIORITY_DEFAULT, type PendingTaskSummary } from "./queue-scheduler";

export const DEFAULT_TIMEOUT_MS = 60000;
/** Permanent failure recorded when the owning caller cancels a task. */
export const CANCELLED_BY_CALLER = 'cancelled_by_caller';
export const MAX_RETRIES = 3;
export const ALARM_INTERVAL_MS = 30000;
/**
 * A node is only garbage-collected after six missed heartbeat windows. Heavy
 * Theia nodes can be busy loading a ~342 MB base model (or a LoRA adapter) for
 * minutes; the old 60 s cutoff dropped a freshly registered node in the middle
 * of that work and failed its in-flight task.
 */
export const STALE_NODE_MS = 6 * ALARM_INTERVAL_MS;
/** Short retry so a task that missed a node's first eligible window is retried promptly. */
export const ASSIGN_RETRY_MS = 2000;

// --- Queue, fan-out and payload caps (DoS bounds) ---

/** Hard cap on the global pending queue; further enqueues get a 429. */
export const MAX_PENDING_TASKS = 500;
/** Hard cap on one tenant's pending tasks. */
export const MAX_PENDING_TASKS_PER_TENANT = 50;
/** Enqueues accepted per tenant per minute. */
export const MAX_ENQUEUE_PER_MINUTE = 60;
/**
 * A task that no eligible node picked up is failed after this long instead of
 * living in the queue forever.
 */
export const MAX_PENDING_TTL_MS = 5 * 60 * 1000;
/**
 * Theia waits for a node that has the requested LoRA expert resident; its host
 * timeout defaults to 30 minutes. The generic 5-minute cap would permanently
 * fail those tasks before the host's own deadline, so give this workload a cap
 * that matches its budget. A shorter explicit `timeoutMs` is still honoured.
 */
export const THEIA_MAX_PENDING_TTL_MS = DEFAULT_WORKLOAD_TIMEOUT_MS['theia-inference'];

/** The task's timeout, including the SDK's 30-minute Theia default. */
export function taskTimeoutMs(workload: string, timeoutMs?: number): number {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs;
  return workload === 'theia-inference' ? THEIA_MAX_PENDING_TTL_MS : DEFAULT_TIMEOUT_MS;
}

/** Per-workload pending deadline: the earlier of the task timeout and its cap. */
export function pendingTtlMs(workload: string, timeoutMs?: number): number {
  const cap = workload === 'theia-inference' ? THEIA_MAX_PENDING_TTL_MS : MAX_PENDING_TTL_MS;
  return Math.min(taskTimeoutMs(workload, timeoutMs), cap);
}
/** Concurrent `/crowd/subscribe` sockets per task. */
export const MAX_SUBSCRIBERS_PER_TASK = 8;
/** Subscribe upgrades accepted per task per minute. */
export const MAX_SUBSCRIBE_PER_MINUTE = 30;
/** Pending tasks examined per scheduling pass (bounds DO work per invocation). */
export const MAX_ASSIGN_PER_PASS = 32;
/** Keys per batched storage `get` (Durable Object storage request limit). */
const STORAGE_GET_BATCH = 128;
/** Task records loaded per batch; bounds peak memory to ~32 MiB of payloads. */
const TASK_LOAD_BATCH = 32;
/** Serialized result ceiling; a larger payload is dropped, not settled. */
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;
/** Progress token ceiling (#21) and per-task send rate. */
export const MAX_PROGRESS_TOKEN_CHARS = 4096;
export const MAX_PROGRESS_PER_SECOND = 50;
/** Node-supplied error text ceiling; it is persisted and relayed. */
export const MAX_NODE_ERROR_CHARS = 2048;
/** Ceiling on one inbound signaling frame before it is JSON-parsed. */
export const MAX_SIGNAL_FRAME_CHARS = 8 * 1024 * 1024;
/** Burst of persisted `pong` updates allowed per socket... */
const PONG_BURST = 5;
/** ...refilled at one token per 200 ms (5/s sustained). */
const PONG_REFILL_MS = 200;
/**
 * How long a settled task record stays readable (polling, webhook retries)
 * before the alarm sweep removes it. Without a sweep the single shared DO
 * grows forever and eventually rejects writes for every tenant.
 */
export const DEFAULT_TASK_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Task records examined per alarm sweep; bounds work per invocation. */
const TASK_SWEEP_LIMIT = 100;
/** WebSocket bytes queued for an older SDK without per-token acknowledgements. */
const MAX_LEGACY_SUBSCRIBER_BUFFERED_BYTES = 256 * 1024;

/**
 * Group a client address for per-IP budgets. One IPv6 host usually controls a
 * whole /64 and can rotate source addresses for free, so a literal /128 key
 * would make the register and live-node limits unbounded. IPv4 stays exact.
 */
export function clientIpBucket(raw: string): string {
  const ip = raw.trim().toLowerCase();
  if (!ip.includes(":")) return ip;
  const groups = parseIPv6Address(ip);
  if (!groups) return ip;
  return `${groups.slice(0, 4).map(group => group.toString(16)).join(":")}::/64`;
}

interface NodeRecord {
  id: string;
  status: "idle" | "busy";
  capabilities: WorkloadType[];
  /** Registered Theia LoRA expert capabilities (`theia-expert-<id>`). */
  expertCapabilities?: string[];
  cpuLoad: number;
  connectedAt: number;
  lastPongAt: number;
  currentTaskId?: string;
  /** True when the device is a mobile WebView / has < 4 GB RAM. */
  lowMemory?: boolean;
  /**
   * Legacy/self-reported site id. This is not authenticated and must never
   * satisfy a task's allowedSites restriction.
   */
  siteId?: string;
  /** Measured WASM memory the device can commit; used for placement ordering. */
  wasmMemoryBytes?: number;
  /** Node understands and can fetch the additive container `fileSources` field. */
  fileSources?: boolean;
  /** Model layer spans already cached on the node. */
  warmModels?: WarmModelRange[];
  /** Short-lived self-reported measurements; used only as scheduling hints. */
  resources?: NodeResourceReport;
  /** Self-reported executable model state; a short-lived scheduling hint only. */
  modelCache?: NodeModelCacheSnapshot;
  /** Tasks handed to this node so far, used as a fairness tie-break. */
  assignedCount?: number;
  /**
   * A reconnecting node must answer one heartbeat before it may receive new
   * work: its cache snapshot is only a saved hint until the node re-reports it.
   */
  awaitingPong?: boolean;
  /** Lease for the task currently holding this node; fenced by attempt generation. */
  reservation?: NodeReservation;
  /** Client IP at connect time, used to enforce the per-IP live-node cap. */
  connectIp?: string;
}

/**
 * Task-independent snapshot of one idle node for a single scheduling pass.
 * Built once so a pass never redoes the socket lookup or the report expiry
 * math for every (task, node) pair.
 */
interface IdleNodeView {
  id: string;
  record: NodeRecord;
  hasSocket: boolean;
  cache?: NodeModelCacheSnapshot;
  gpuCompletionMs: number | null;
  cpuLoad: number | null;
}

/**
 * Small projection of a pending task: enough to filter and rank it against
 * nodes. The full record (payload up to 1 MiB) is deliberately not retained
 * for the whole queue.
 */
interface PendingTaskView {
  id: string;
  tenantId: string;
  workload: WorkloadType;
  model?: string;
  adapterId?: string;
  wantDtype?: string;
  wantBackend?: string;
  cacheSensitive: boolean;
  needsFileSources: boolean;
  siteRestricted: boolean;
  placementReason?: TaskRecord['placementReason'];
  placementBlockers?: string[];
}

/** True for container tasks whose bytes are fetched from a scoped reference. */
function taskNeedsFileSources(task: TaskRecord): boolean {
  const payload = task.payload;
  return Boolean(
    task.workload === 'container' &&
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      'fileSources' in payload,
  );
}

/** Project a pending task onto the fields the scheduler needs. */
function pendingTaskView(task: TaskRecord): PendingTaskView {
  const payload = task.payload as {
    model?: unknown;
    expert?: unknown;
    phase?: unknown;
    options?: { dtype?: unknown; device?: unknown };
  } | null;
  const { modelId: model, adapterId } = resolveWarmTarget(task.workload, payload?.model, payload?.expert);
  const wantDtype = typeof payload?.options?.dtype === "string" ? payload.options.dtype : undefined;
  const wantBackend = typeof payload?.options?.device === "string" ? payload.options.device : undefined;
  // Only tasks whose exact cache identity matters need a freshly reported
  // snapshot. A base `theia-inference` generate loads its own dLLM and must
  // not be held back just because a reconnecting node has not ponged yet.
  const baseTheiaGenerate = task.workload === 'theia-inference' &&
    adapterId === undefined && payload?.phase !== 'denoise' &&
    wantDtype === undefined && wantBackend === undefined;
  return {
    id: task.id,
    tenantId: task.tenantId,
    workload: task.workload,
    model,
    adapterId,
    wantDtype,
    wantBackend,
    cacheSensitive: !baseTheiaGenerate,
    needsFileSources: taskNeedsFileSources(task),
    siteRestricted: !!task.allowedSites?.length,
    placementReason: task.placementReason,
    placementBlockers: task.placementBlockers,
  };
}

/**
 * Model a workload loads even though its payload has no reusable `model` field.
 *
 * Placement otherwise only sees a warm match for `ai-inference`, so a
 * node that already holds the embedding encoder or the detector never wins its
 * own follow-up tasks. These ids mirror `model-manifest.json`.
 */
export function implicitWarmModelId(workload: string): string {
  switch (workload) {
    case 'embed-gemma':
    case 'vector-embed':
      return 'google/embeddinggemma-2';
    case 'nudenet':
      return 'deepghs/nudenet_onnx';
    case 'theia-inference':
      return THEIA_DLLM_MODEL_ID;
    default:
      return '';
  }
}

/**
 * The cache identity a task will actually warm.
 *
 * `embed-gemma`/`vector-embed`/`nudenet` accept a public alias in
 * `payload.model` (`'320n'`, `'onnx-community/embeddinggemma-2-ONNX'`), never
 * the manifest id the node reports in its heartbeat. Prefer the workload
 * identity for those, otherwise warm placement silently never matches.
 */
export function resolveWarmModelId(workload: string, payloadModel: unknown): string {
  const implicit = implicitWarmModelId(workload);
  if (implicit) return implicit;
  return typeof payloadModel === 'string' && payloadModel ? payloadModel : '';
}

/**
 * Full warm-cache identity of a task: the base model plus, for `theia-expert`
 * tasks, the LoRA adapter that must be resident.
 *
 * A LoRA adapter is a different executable model from the base dLLM. Treating
 * either as warm for the other would send a task to a node that has to
 * download it after placement, or worse, serve it with the wrong adapter.
 */
export function resolveWarmTarget(
  workload: string,
  payloadModel: unknown,
  payloadExpert?: unknown,
): { modelId: string; adapterId?: string } {
  const modelId = resolveWarmModelId(workload, payloadModel);
  if (workload === 'theia-inference' && typeof payloadExpert === 'string' && payloadExpert) {
    return { modelId, adapterId: payloadExpert };
  }
  return { modelId };
}

/**
 * A cache entry is only warm for a task when it is the exact executable model
 * the task will load: same base, same adapter (none for a plain task), same
 * quantization and backend when the task pins them.
 */
function cacheEntryMatches(
  entry: NodeModelCacheSnapshot['entries'][number],
  modelId: string,
  adapterId: string | undefined,
  wantDtype: string | undefined,
  wantBackend: string | undefined,
): boolean {
  if (entry.modelId !== modelId || entry.state !== "ready" || entry.adapterId !== adapterId) return false;
  if (wantDtype !== undefined && entry.dtype !== wantDtype) return false;
  if (wantBackend !== undefined && entry.backend !== wantBackend) return false;
  return true;
}

/**
 * The delivery attempt currently allowed to settle a task. `attemptId` is
 * regenerated on every delivery and retired when the attempt ends, so a late
 * message from a previous attempt (or a forged one) changes nothing.
 */
interface AttemptRecord {
  attemptId: string;
  generation: string;
  nodeId: string;
  tenantId: string;
}

interface RateEntry {
  count: number;
  resetAt: number;
}

interface SubscriberAttachment {
  sentSequence: number;
  ackSequence: number;
  unackedTokenBytes: number[];
  inflightBytes: number;
  flowControl: boolean;
  lastAckAt: number;
}

interface TenantQueueCounters {
  assignedByPriority: Record<0 | 1 | 2 | 3, number>;
  rejectionCounts: Record<"global-cap" | "tenant-cap" | "enqueue-rate", number>;
  noCandidateCount: number;
  lastNoCandidateReason: string | null;
  lastNoCandidateAt: number | null;
  lastAssignmentWaitMs: number | null;
  maxAssignmentWaitMs: number | null;
  updatedAt: number | null;
}

function emptyTenantQueueCounters(): TenantQueueCounters {
  return {
    assignedByPriority: { 0: 0, 1: 0, 2: 0, 3: 0 },
    rejectionCounts: { "global-cap": 0, "tenant-cap": 0, "enqueue-rate": 0 },
    noCandidateCount: 0,
    lastNoCandidateReason: null,
    lastNoCandidateAt: null,
    lastAssignmentWaitMs: null,
    maxAssignmentWaitMs: null,
    updatedAt: null,
  };
}

/**
 * A result is accepted only when it is a plain object within the size cap.
 * Malformed or oversized payloads are dropped without settling the task: an
 * attacker must not be able to fail (or complete) a task by sending garbage.
 */
export function validateResultPayload(result: unknown): { ok: true } | { ok: false; reason: string } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: false, reason: "result must be an object" };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(result);
  } catch {
    return { ok: false, reason: "result is not serializable" };
  }
  if (serialized === undefined) return { ok: false, reason: "result is not serializable" };
  // The cap is a byte budget, not a UTF-16 code-unit count: multibyte text
  // could otherwise occupy ~3x MAX_RESULT_BYTES after UTF-8 encoding.
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > MAX_RESULT_BYTES) return { ok: false, reason: "result is too large" };
  return { ok: true };
}

export class Coordinator extends DurableObject<Env> {
  private pendingCache: string[] | null = null;
  private processingCache: string[] | null = null;
  /** Token bucket per socket; coalesces heartbeat frame floods. */
  private pongBuckets = new WeakMap<WebSocket, { tokens: number; last: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (!(await this.checkIpRateLimit(request, "signal"))) {
        return new Response("Rate limit exceeded", { status: 429 });
      }
      return this.handleWebSocket(request, url);
    }

    if (url.pathname === "/subscribe") {
      if (!(await this.checkIpRateLimit(request, "subscribe"))) {
        return new Response("Rate limit exceeded", { status: 429 });
      }
      return this.handleSubscribe(request, url);
    }

    // Storage-backed rate limit for the unauthenticated `/nodes/register`
    // route, which lives in the Worker but shares the coordinator's limiter.
    if (url.pathname === "/register-rate") {
      if (!(await this.checkIpRateLimit(request, "register"))) {
        return new Response("Rate limit exceeded", { status: 429 });
      }
      return new Response("OK");
    }

    if (url.pathname === "/enqueue") {
      return this.handleEnqueue(request);
    }

    if (url.pathname === "/queue-stats") {
      return this.handleQueueStats(url);
    }

    // `/task/<tenantId>/<taskId>`: the tenant is part of the key, so a caller
    // can only ever address a task inside its own tenant namespace.
    if (url.pathname.startsWith("/task/")) {
      const parts = url.pathname.slice("/task/".length).split("/").map(decodeURIComponent);
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return new Response("Not found", { status: 404 });
      }
      const task = await this.getTask(parts[1], parts[0]);
      if (!task) return new Response("Not found", { status: 404 });
      return Response.json(task);
    }

    // `/cancel/<tenantId>/<taskId>` is only called by the authenticated worker
    // route. The tenant is part of the key, so cancellation can never settle a
    // task in another tenant's namespace.
    if (url.pathname.startsWith("/cancel/")) {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      const parts = url.pathname.slice("/cancel/".length).split("/").map(decodeURIComponent);
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return new Response("Not found", { status: 404 });
      }
      return this.handleCancel(parts[1], parts[0]);
    }

    return new Response("Not Found", { status: 404 });
  }

  // --- WebSocket: Node signaling ---

  private async handleWebSocket(request: Request, url: URL): Promise<Response> {
    const nodeId = url.searchParams.get("nodeId");
    if (!nodeId) return new Response("nodeId is required", { status: 400 });
    // Ghost-node cap: bound the number of concurrently connected nodes per
    // client IP. Node tokens are minted anonymously, so the register rate
    // limit only bounds the minting rate — without a live-node ceiling a
    // single IP can still grow the pool without bound over time.
    const connectIp = clientIpBucket(request.headers.get("CF-Connecting-IP") || "unknown");
    const nodeIpCap = parseInt(this.env.MAX_NODES_PER_IP || '5', 10) || 5;
    const ipNodes = (await this.ctx.storage.get<string[]>(`nodes:ip:${connectIp}`)) || [];
    if (!ipNodes.includes(nodeId) && ipNodes.length >= nodeIpCap) {
      return new Response("Node capacity exceeded for this IP", { status: 429 });
    }
    const capabilities = (url.searchParams.get("capabilities") || "").split(",").filter(Boolean) as WorkloadType[];
    // The Worker copies these from the signed node token. Re-validate here so
    // an internal /ws request cannot smuggle an arbitrary expert claim into a
    // node record even if it bypasses the public /signal route.
    const rawExpertCapabilities = (url.searchParams.get("expertCapabilities") || "").split(",").filter(Boolean);
    const expertCapabilities = rawExpertCapabilities.length > 0 &&
      rawExpertCapabilities.length <= MAX_NODE_EXPERT_CAPABILITIES &&
      rawExpertCapabilities.every(isTheiaExpertCapability)
      ? rawExpertCapabilities
      : undefined;
    // `site` is only a client-submitted claim that was signed by the Worker.
    // Registration is public, so that signature does not prove control of the
    // claimed site. Keep it for diagnostics/legacy API shape only; restricted
    // tasks require a verified origin proof (not implemented), so no node is
    // eligible for allowedSites today.
    const siteId = url.searchParams.get("site") || undefined;
    const wasmRaw = url.searchParams.get("wasm");
    const wasmMemoryBytes = clampByteCapacity(wasmRaw === null ? undefined : Number(wasmRaw));
    let warmModels: WarmModelRange[] | undefined;
    const warmRaw = url.searchParams.get("warmModels");
    if (warmRaw) {
      try {
        warmModels = parseWarmModels(JSON.parse(warmRaw));
      } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // If the node reconnects while a single-node task is still in flight, keep the task
    // assigned to this node and deliver it on the new socket. Failing and
    // requeueing here would redeliver the same task on every reconnect
    // (mobile / tab-switch flapping) and consume retry budget, so a single
    // task could be dispatched to the node many times in a short window.
    const existing = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
    let resumeTask: TaskRecord | undefined;
    if (existing?.currentTaskId) {
      const inFlight = await this.getTask(existing.currentTaskId);
      if (inFlight && inFlight.status === "processing" && inFlight.assignedNodeId === nodeId) {
        resumeTask = inFlight;
      }
    }

    this.ctx.acceptWebSocket(server, [nodeId]);

    // The worker only forwards a connection after verifying a signed token that
    // is bound to this exact node id, so a socket already live for this identity
    // belongs to the same node (a reconnect) and is closed only now that the
    // token is proven. An attacker cannot obtain a token for someone else's id:
    // `/crowd/nodes/register` ignores client-supplied ids.
    for (const sock of this.ctx.getWebSockets(nodeId)) {
      if (sock === server) continue;
      try { sock.close(); } catch {}
    }

    // A reconnect rebuilds the record from unverified URL claims. Carry over
    // only still-fresh snapshots from the previous connection so an expert
    // task is not treated as cold while the node re-reports its cache.
    const reconnectedAt = Date.now();
    const savedResources = existing?.resources
      ? validateNodeResourceReport(existing.resources, reconnectedAt) ?? undefined
      : undefined;
    const savedModelCache = existing?.modelCache && isNodeModelCacheSnapshot(existing.modelCache, reconnectedAt)
      ? existing.modelCache
      : undefined;

    const node: NodeRecord = {
      id: nodeId,
      status: resumeTask ? "busy" : "idle",
      capabilities,
      expertCapabilities,
      // An unmeasured node must not receive the best possible load score.
      cpuLoad: existing?.cpuLoad ?? 1,
      connectedAt: existing?.connectedAt ?? reconnectedAt,
      lastPongAt: reconnectedAt,
      resources: savedResources,
      modelCache: savedModelCache,
      awaitingPong: !!existing,
      currentTaskId: resumeTask?.id,
      reservation: resumeTask
        ? existing?.reservation ?? {
            taskId: resumeTask.id,
            generation: crypto.randomUUID(),
            expiresAt: (resumeTask.assignedAt ?? Date.now()) + taskTimeoutMs(resumeTask.workload, resumeTask.timeoutMs),
          }
        : undefined,
      lowMemory: url.searchParams.get("lowMemory") === "true",
      siteId,
      fileSources: url.searchParams.get("fileSources") === "true",
      warmModels,
      wasmMemoryBytes,
      assignedCount: existing?.assignedCount ?? 0,
      connectIp,
    };

    // A reconnect from a different address must not leave the id in the old
    // IP's list: the close handler for the previous socket returns early while
    // the new socket is alive, so nothing else would ever release it.
    if (existing?.connectIp && existing.connectIp !== connectIp) {
      await this.releaseNodeIpSlot(existing.connectIp, nodeId);
    }

    await this.ctx.storage.put(`node:${nodeId}`, node);

    if (!ipNodes.includes(nodeId)) {
      ipNodes.push(nodeId);
      await this.ctx.storage.put(`nodes:ip:${connectIp}`, ipNodes);
    }

    const idleNodes = await this.getIdleNodes();
    if (resumeTask) {
      await this.ctx.storage.put("nodes:idle", idleNodes.filter(id => id !== nodeId));
    } else if (!idleNodes.includes(nodeId)) {
      idleNodes.push(nodeId);
      await this.ctx.storage.put("nodes:idle", idleNodes);
    }

    // Continue the in-flight task on the new socket so the node can finish it
    // instead of the coordinator requeueing a duplicate.
    if (resumeTask) {
      if (!(await this.deliverTask(resumeTask, server))) {
        await this.failTask(resumeTask.id, "Failed to deliver task to node");
      }
    }

    if (node.awaitingPong) {
      // Ask for the fresh snapshot now; the alarm below is the fallback ping if
      // this one is lost. Scheduling resumes in the `pong` handler. A short
      // retry alarm also picks up work that arrived while we waited: a node must
      // not sit invisible for a whole heartbeat window just because its first
      // pong was dropped.
      this.sendToNode(nodeId, { type: "ping" });
      await this.scheduleAlarmAt(Date.now() + ASSIGN_RETRY_MS);
    } else {
      await this.tryAssignAll();
    }

    // A signaling-only node can be the first activity in a fresh coordinator.
    // Start heartbeats without waiting for a task to schedule the first alarm,
    // and keep any earlier task deadline already pending.
    await this.scheduleAlarmAt(Date.now() + ALARM_INTERVAL_MS);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const tags = this.ctx.getTags(ws);
    const connectionId = tags[0];

    if (!connectionId) return;
    const subscriber = connectionId.startsWith("client:");

    // Node-to-coordinator messages are JSON. A binary frame has no protocol
    // meaning and is dropped without touching task state.
    if (message instanceof ArrayBuffer) return;

    // Bound the frame before parsing: the largest legitimate message is a
    // 4 MiB result plus JSON overhead, and the Durable Object is shared by
    // every tenant.
    if (message.length > MAX_SIGNAL_FRAME_CHARS) {
      try { ws.close(1009, "message too large"); } catch {}
      return;
    }

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(message as string);
    } catch {
      return;
    }

    try {
      if (subscriber) {
        await this.handleSubscriberControl(ws, connectionId.slice("client:".length), data);
        return;
      }

      const nodeId = connectionId;
      if (data.type === "pong") {
        // Coalesce heartbeats: a pong costs a durable read + write, so a flood
        // of tiny pongs must not serialize the shared DO's storage. A small
        // burst is allowed because a client may legitimately send a heartbeat
        // and a resource update back to back.
        const now = Date.now();
        const bucket = this.pongBuckets.get(ws) ?? { tokens: PONG_BURST, last: now };
        bucket.tokens = Math.min(PONG_BURST, bucket.tokens + (now - bucket.last) / PONG_REFILL_MS);
        bucket.last = now;
        if (bucket.tokens < 1) {
          this.pongBuckets.set(ws, bucket);
          return;
        }
        bucket.tokens -= 1;
        this.pongBuckets.set(ws, bucket);
        const node = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
        if (node) {
          node.lastPongAt = Date.now();
          const wasAwaitingPong = node.awaitingPong === true;
          node.awaitingPong = false;
          // The load is self-reported, so only accept a well-formed value: a
          // malformed one must not silently become the best possible score.
          const rawLoad = data.cpuLoad;
          if (typeof rawLoad === "number" && Number.isFinite(rawLoad)) {
            node.cpuLoad = Math.min(1, Math.max(0, rawLoad));
          }
          const resources = validateNodeResourceReport(data.resources);
          if (resources) {
            node.resources = resources;
          }
          if (data.modelCache === null) {
            // `null` means "cannot report a snapshot right now", not an
            // explicit eviction. Keep a still-fresh saved snapshot; only an
            // expired one is safe to discard.
            if (!isNodeModelCacheSnapshot(node.modelCache, Date.now())) delete node.modelCache;
          } else if (isNodeModelCacheSnapshot(data.modelCache)) {
            node.modelCache = data.modelCache;
          }
          await this.ctx.storage.put(`node:${nodeId}`, node);
          // A reconnected node's saved snapshots are only hints: resume
          // scheduling after its first heartbeat refreshes them.
          if (wasAwaitingPong) await this.tryAssignAll();
        }
        return;
      }

      if (data.type === "result" || data.type === "error") {
        await this.handleSettlement(ws, nodeId, data);
        return;
      }

      if (data.type === "progress") {
        await this.handleProgress(ws, nodeId, data);
        return;
      }
    } catch {}
  }

  // --- Node messaging ---

  private sendToNode(nodeId: string, message: unknown) {
    for (const sock of this.ctx.getWebSockets(nodeId)) {
      try {
        sock.send(JSON.stringify(message));
      } catch {}
    }
  }

  /**
   * Deliver a control message that starts a new attempt: the socket that
   * receives it is tagged with the attempt id, so only messages arriving back
   * on this socket can settle the attempt.
   */
  private sendAttemptToNode(nodeId: string, message: object, attemptId: string): boolean {
    for (const sock of this.ctx.getWebSockets(nodeId)) {
      try {
        sock.send(JSON.stringify({ ...message, attemptId }));
      } catch {
        continue;
      }
      try { sock.serializeAttachment({ attemptId }); } catch {}
      return true;
    }
    return false;
  }

  private async recordAttempt(taskId: string, nodeId: string, tenantId: string, attemptId: string) {
    await this.ctx.storage.put(`attempt:${taskId}`, {
      attemptId,
      generation: attemptId,
      nodeId,
      tenantId,
    } satisfies AttemptRecord);
  }

  private async retireAttempt(taskId: string) {
    await this.ctx.storage.delete(`attempt:${taskId}`);
  }

  /**
   * Accept a message from a node only when it carries the current attempt id
   * AND arrived on the socket that received that delivery. Returns the attempt
   * id, or null when the message must be ignored (no state change at all).
   */
  private async acceptAttempt(
    ws: WebSocket,
    taskId: string,
    nodeId: string,
    rawAttemptId: unknown,
  ): Promise<string | null> {
    if (typeof rawAttemptId !== "string" || !rawAttemptId) return null;
    const attempt = await this.ctx.storage.get<AttemptRecord>(`attempt:${taskId}`);
    if (!attempt || attempt.attemptId !== rawAttemptId || attempt.nodeId !== nodeId) return null;
    const node = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
    const generation = attempt.generation ?? attempt.attemptId;
    if (node?.reservation && (!reservationMatches(node.reservation, taskId, generation) ||
        node.reservation.expiresAt <= Date.now())) return null;
    let attachment: { attemptId?: string } | undefined;
    try {
      attachment = ws.deserializeAttachment() as { attemptId?: string } | undefined;
    } catch {
      attachment = undefined;
    }
    if (attachment?.attemptId !== attempt.attemptId) return null;
    return attempt.attemptId;
  }

  /**
   * Settle a task from a node message (`result` / `error`).
   *
   * Only the node holding the current delivery attempt may settle the task;
   * both the attempt id and the receiving socket are checked.
   */
  private async handleSettlement(ws: WebSocket, nodeId: string, data: Record<string, unknown>) {
    const taskId = typeof data.taskId === "string" ? data.taskId : "";
    if (!taskId) return;
    const isError = data.type !== "result";
    // The node controls this string and it is persisted, fanned out to
    // subscribers and signed into the webhook: cap it so one bad message
    // cannot grow a durable record by megabytes.
    const error = typeof data.error === "string" && data.error
      ? data.error.slice(0, MAX_NODE_ERROR_CHARS)
      : "Node error";

    const attemptId = await this.acceptAttempt(ws, taskId, nodeId, data.attemptId);
    if (!attemptId) return;

    if (isError) {
      // The node marks validation/capability failures permanent so they are
      // reported immediately instead of being re-placed on every retry.
      await this.failTask(taskId, error, nodeId, true, data.permanent === true);
    } else {
      await this.completeTask(taskId, data.payload, nodeId, attemptId);
    }

    await this.tryAssignAll();
  }

  /**
   * Relay a progress token to subscribers (#21). Only the node that currently
   * owns the task and holds the current attempt may stream, the token has a hard
   * length cap, and each task has a send-rate limit; violations are dropped
   * rather than forwarded.
   */
  private async handleProgress(ws: WebSocket, nodeId: string, data: Record<string, unknown>) {
    const token = data.token;
    if (typeof token !== "string" || token.length > MAX_PROGRESS_TOKEN_CHARS) return;

    const node = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
    const taskId = typeof data.taskId === "string" && data.taskId
      ? data.taskId
      : node?.currentTaskId;
    if (!taskId || !node || node.currentTaskId !== taskId) return;

    const task = await this.getTask(taskId);
    if (!task || task.assignedNodeId !== nodeId) return;

    if (!(await this.acceptAttempt(ws, taskId, nodeId, data.attemptId))) return;
    if (!(await this.checkRateLimitKey(`rate:progress:${taskId}`, MAX_PROGRESS_PER_SECOND, 1000))) return;

    const subs = this.ctx.getWebSockets(`client:${taskId}`);
    const excluded = new Set<WebSocket>();
    for (const sub of subs) {
      const attachment = this.readSubscriberAttachment(sub);
      const inflight = attachment.sentSequence - attachment.ackSequence;
      const bufferedAmount = (sub as WebSocket & { bufferedAmount?: number }).bufferedAmount;
      const sequence = attachment.sentSequence + 1;
      const message = JSON.stringify({ type: "token", token, sequence });
      const messageBytes = new TextEncoder().encode(message).byteLength;
      if (
        inflight >= MAX_SUBSCRIBER_INFLIGHT_TOKENS ||
        attachment.inflightBytes + messageBytes > MAX_SUBSCRIBER_INFLIGHT_BYTES ||
        (typeof bufferedAmount === "number" && bufferedAmount > MAX_SUBSCRIBER_INFLIGHT_BYTES) ||
        (!attachment.flowControl && typeof bufferedAmount === "number" && bufferedAmount > MAX_LEGACY_SUBSCRIBER_BUFFERED_BYTES)
      ) {
        this.closeSlowSubscriber(sub);
        excluded.add(sub);
        continue;
      }
      try {
        sub.send(message);
        if (inflight === 0) attachment.lastAckAt = Date.now();
        attachment.sentSequence = sequence;
        attachment.unackedTokenBytes.push(messageBytes);
        attachment.inflightBytes += messageBytes;
        this.writeSubscriberAttachment(sub, attachment);
        // Legacy SDKs do not acknowledge callback completion. Send at most one
        // fixed window, then disconnect them to keep their browser-side queue finite.
        if (!attachment.flowControl && sequence - attachment.ackSequence >= MAX_SUBSCRIBER_INFLIGHT_TOKENS) {
          this.closeSlowSubscriber(sub);
          excluded.add(sub);
        }
      } catch {
        excluded.add(sub);
      }
    }
    await this.updateSubscriberFlow(taskId, excluded);
  }

  async webSocketClose(ws: WebSocket) {
    const tags = this.ctx.getTags(ws);
    const tag = tags[0];

    if (!tag) {
      try { ws.close(); } catch {}
      return;
    }

    if (tag.startsWith("client:")) {
      try { ws.close(); } catch {}
      await this.updateSubscriberFlow(tag.slice("client:".length), new Set([ws]));
      return;
    }

    // Reciprocate the close frame. Required for compatibility dates before 2026-04-07.
    try { ws.close(); } catch {}

    const otherSockets = this.ctx.getWebSockets(tag).filter(s => s !== ws);
    if (otherSockets.length > 0) return;

    const node = await this.ctx.storage.get<NodeRecord>(`node:${tag}`);
    if (node?.currentTaskId) {
      await this.failTask(node.currentTaskId, "Node disconnected", undefined, false);
    }

    await this.ctx.storage.delete(`node:${tag}`);
    // Release the node's slot in the per-IP live-node cap.
    await this.releaseNodeIpSlot(node?.connectIp, tag);
    const idleNodes = await this.getIdleNodes();
    await this.ctx.storage.put("nodes:idle", idleNodes.filter(id => id !== tag));

    await this.tryAssignAll();
  }

  // --- WebSocket: Subscriber ---

  private readSubscriberAttachment(ws: WebSocket): SubscriberAttachment {
    try {
      const value = ws.deserializeAttachment() as Partial<SubscriberAttachment> | undefined;
      const sentSequence = Number.isSafeInteger(value?.sentSequence) && value!.sentSequence! >= 0
        ? value!.sentSequence!
        : 0;
      const rawAckSequence = Number.isSafeInteger(value?.ackSequence) && value!.ackSequence! >= 0
        ? value!.ackSequence!
        : 0;
      const ackSequence = Math.min(sentSequence, rawAckSequence);
      const rawBytes = Array.isArray(value?.unackedTokenBytes)
        ? value.unackedTokenBytes.filter((bytes) => Number.isSafeInteger(bytes) && bytes >= 0).slice(0, MAX_SUBSCRIBER_INFLIGHT_TOKENS)
        : [];
      if (rawBytes.length !== sentSequence - ackSequence) {
        return { sentSequence: 0, ackSequence: 0, unackedTokenBytes: [], inflightBytes: 0, flowControl: false, lastAckAt: Date.now() };
      }
      return {
        sentSequence,
        ackSequence,
        unackedTokenBytes: rawBytes,
        inflightBytes: rawBytes.reduce((sum, bytes) => sum + bytes, 0),
        flowControl: value?.flowControl === true,
        lastAckAt: typeof value?.lastAckAt === "number" && Number.isFinite(value.lastAckAt) ? value.lastAckAt : Date.now(),
      };
    } catch {
      return { sentSequence: 0, ackSequence: 0, unackedTokenBytes: [], inflightBytes: 0, flowControl: false, lastAckAt: Date.now() };
    }
  }

  private writeSubscriberAttachment(ws: WebSocket, attachment: SubscriberAttachment) {
    try { ws.serializeAttachment(attachment); } catch {}
  }

  private async handleSubscriberControl(ws: WebSocket, taskId: string, data: Record<string, unknown>) {
    const attachment = this.readSubscriberAttachment(ws);
    if (data.type === "flow-control" && data.version === 1) {
      attachment.flowControl = true;
      this.writeSubscriberAttachment(ws, attachment);
      await this.updateSubscriberFlow(taskId);
      return;
    }
    if (data.type !== "ack" || !attachment.flowControl) return;
    const sequence = data.sequence;
    if (!Number.isSafeInteger(sequence) || typeof sequence !== "number") return;
    if (sequence <= attachment.ackSequence || sequence > attachment.sentSequence) return;
    const acknowledged = sequence - attachment.ackSequence;
    if (acknowledged > attachment.unackedTokenBytes.length) return;
    attachment.unackedTokenBytes.splice(0, acknowledged);
    attachment.inflightBytes = attachment.unackedTokenBytes.reduce((sum, bytes) => sum + bytes, 0);
    attachment.ackSequence = sequence;
    attachment.lastAckAt = Date.now();
    this.writeSubscriberAttachment(ws, attachment);
    await this.updateSubscriberFlow(taskId);
  }

  private closeSlowSubscriber(ws: WebSocket) {
    try { ws.send(JSON.stringify({ type: "error", error: "Subscription closed because the token consumer is too slow" })); } catch {}
    try { ws.close(1013, "slow token consumer"); } catch {}
  }

  /** Pause the producer at a token boundary while any current subscriber is above its high watermark. */
  private async updateSubscriberFlow(taskId: string, excluded: Set<WebSocket> = new Set()) {
    const task = await this.getTask(taskId);
    if (!task || task.status !== "processing" || !task.assignedNodeId) return;

    const attempt = await this.ctx.storage.get<AttemptRecord>(`attempt:${taskId}`);
    const flowKey = `flow:${taskId}`;
    const previous = await this.ctx.storage.get<{ attemptId: string; paused: boolean }>(flowKey);
    const wasPaused = previous?.attemptId === attempt?.attemptId && previous?.paused === true;
    const now = Date.now();
    let paused = false;
    const subscribers = this.ctx.getWebSockets(`client:${taskId}`);
    for (const sub of subscribers) {
      if (excluded.has(sub)) continue;
      const attachment = this.readSubscriberAttachment(sub);
      const inflight = attachment.sentSequence - attachment.ackSequence;
      if (inflight > 0 && now - attachment.lastAckAt >= SUBSCRIBER_ACK_TIMEOUT_MS) {
        this.closeSlowSubscriber(sub);
        continue;
      }
      const bufferedAmount = (sub as WebSocket & { bufferedAmount?: number }).bufferedAmount;
      if (
        inflight >= MAX_SUBSCRIBER_INFLIGHT_TOKENS ||
        attachment.inflightBytes > MAX_SUBSCRIBER_INFLIGHT_BYTES ||
        (typeof bufferedAmount === "number" && bufferedAmount > MAX_SUBSCRIBER_INFLIGHT_BYTES) ||
        (!attachment.flowControl && typeof bufferedAmount === "number" && bufferedAmount > MAX_LEGACY_SUBSCRIBER_BUFFERED_BYTES)
      ) {
        this.closeSlowSubscriber(sub);
        continue;
      }
      if (attachment.flowControl && (inflight >= SUBSCRIBER_PAUSE_AT_TOKENS ||
          (wasPaused && inflight > SUBSCRIBER_RESUME_AT_TOKENS))) paused = true;
    }

    if (!attempt) return;
    if (previous?.attemptId === attempt.attemptId && previous.paused === paused) return;
    if (previous?.attemptId !== attempt.attemptId && !paused) {
      await this.ctx.storage.delete(flowKey);
      return;
    }
    await this.ctx.storage.put(flowKey, { attemptId: attempt.attemptId, paused });
    this.sendAttemptToNode(attempt.nodeId, { type: "task-flow", taskId, paused }, attempt.attemptId);
  }

  private async handleSubscribe(request: Request, url: URL): Promise<Response> {
    const taskId = url.searchParams.get("taskId");
    const tenantId = url.searchParams.get("tenantId");
    if (!taskId) return new Response("taskId is required", { status: 400 });
    // Set by the worker from the verified subscribe token, never by the client.
    if (!tenantId) return new Response("tenantId is required", { status: 400 });

    const existing = await this.getTask(taskId, tenantId);
    if (!existing) return new Response("Task not found", { status: 404 });

    // Fan-out cap: a known task id must not turn into unbounded replication.
    if (this.ctx.getWebSockets(`client:${taskId}`).length >= MAX_SUBSCRIBERS_PER_TASK) {
      return new Response("Too many subscribers for this task", { status: 429 });
    }
    if (!(await this.checkRateLimitKey(`rate:subscribe:${taskId}`, MAX_SUBSCRIBE_PER_MINUTE))) {
      return new Response("Rate limit exceeded", { status: 429 });
    }

    if (existing.status === "done" || existing.status === "failed") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      const msg = existing.status === "done"
        ? { type: "done", result: existing.result }
        : { type: "error", error: existing.error };
      server.send(JSON.stringify(msg));
      server.close();
      return new Response(null, { status: 101, webSocket: client });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [`client:${taskId}`]);
    this.writeSubscriberAttachment(server, {
      sentSequence: 0,
      ackSequence: 0,
      unackedTokenBytes: [],
      inflightBytes: 0,
      flowControl: false,
      lastAckAt: Date.now(),
    });
    server.send(JSON.stringify({ type: "subscribed", taskId, flowControl: "ack-v1" }));
    await this.updateSubscriberFlow(taskId);
    return new Response(null, { status: 101, webSocket: client });
  }

  // --- Task management ---

  private async handleEnqueue(request: Request): Promise<Response> {
    let body: TaskRecord;
    try {
      body = await request.json() as TaskRecord;
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    if (!body?.id) return Response.json({ error: "Task id is required" }, { status: 400 });
    if (typeof body.tenantId !== "string" || !body.tenantId || body.tenantId.length > 128) {
      return Response.json({ error: "Task tenantId is required" }, { status: 400 });
    }
    if (typeof body.createdAt !== "number" || !Number.isFinite(body.createdAt)) {
      return Response.json({ error: "Task createdAt must be a finite timestamp" }, { status: 400 });
    }
    if (body.priority !== undefined &&
        !(typeof body.priority === "number" && Number.isInteger(body.priority) && body.priority >= 0 && body.priority <= 3)) {
      return Response.json({ error: "Task priority must be an integer between 0 and 3" }, { status: 400 });
    }
    body.priority ??= TASK_PRIORITY_DEFAULT;
    // Fail closed rather than deliver an unsigned (forgeable) webhook.
    if (body.callbackUrl && !this.env.WEBHOOK_SIGNING_SECRET) {
      return Response.json({ error: "Webhook signing is not configured" }, { status: 400 });
    }

    const pending = await this.getPending();
    if (pending.length >= MAX_PENDING_TASKS) {
      await this.recordQueueRejection(body.tenantId, "global-cap");
      return Response.json({ error: "Task queue is full" }, { status: 429 });
    }
    const tenantPending = await this.getTenantPending(body.tenantId);
    if (tenantPending.length >= MAX_PENDING_TASKS_PER_TENANT) {
      await this.recordQueueRejection(body.tenantId, "tenant-cap");
      return Response.json({ error: "Tenant pending-task limit reached" }, { status: 429 });
    }
    if (!(await this.checkRateLimitKey(`rate:enqueue:${body.tenantId}`, MAX_ENQUEUE_PER_MINUTE))) {
      await this.recordQueueRejection(body.tenantId, "enqueue-rate");
      return Response.json({ error: "Enqueue rate limit exceeded" }, { status: 429 });
    }

    if (typeof body.queuedAt !== "number" || !Number.isFinite(body.queuedAt)) body.queuedAt = body.createdAt;

    await this.ctx.storage.put(this.taskKey(body.tenantId, body.id), body);
    // Global task id -> tenant, so node messages can resolve their task without
    // the node having to know (or assert) a tenant id.
    await this.ctx.storage.put(`taskindex:${body.id}`, body.tenantId);

    pending.push(body.id);
    this.pendingCache = pending;
    await this.ctx.storage.put("queue:pending", pending);
    tenantPending.push(body.id);
    await this.putTenantPending(body.tenantId, tenantPending);

    await this.tryAssignAll();

    const alarm = await this.ctx.storage.getAlarm();
    // Wake up for the earliest deadline that matters: the task timeout, or the
    // workload's pending TTL when that is sooner (a task nobody can serve must
    // not sit in the queue for a full hour just because it asked for a long
    // timeout). Theia's cap matches its 30-minute host budget.
    const sweepAt = Date.now() + pendingTtlMs(body.workload, body.timeoutMs);
    if (!alarm || alarm > sweepAt) {
      await this.ctx.storage.setAlarm(sweepAt);
    }
    // A task submitted while the only node is momentarily ineligible (first
    // heartbeat, stale lease) must be re-broadcast soon, not left pending until
    // the next heartbeat or the workload's (30-minute Theia) deadline. Without
    // a task that was assigned immediately there is nothing to retry, so keep
    // the original TTL sweep.
    if ((await this.getIdleNodes()).length > 0 && (await this.getPending()).includes(body.id)) {
      await this.scheduleAlarmAt(Date.now() + ASSIGN_RETRY_MS);
    }

    return Response.json({ message: "Task submitted", taskId: body.id });
  }

  /**
   * Nodes that could take work right now ("standby"): registered and in the
   * scheduler's idle set, with a heartbeat no older than STALE_NODE_MS, no
   * in-flight/assigned task (including an unexpired reservation), and no
   * pending first pong after a reconnect. The Theia count is the subset that
   * advertises `theia-inference`, so a caller can size expert fan-out against
   * actual spare capacity instead of total registrations.
   */
  private async countStandbyNodes(now: number): Promise<{ standbyNodes: number; standbyTheiaNodes: number }> {
    const idleNodes = await this.getIdleNodes();
    let standbyNodes = 0;
    let standbyTheiaNodes = 0;
    for (const nodeId of idleNodes) {
      const node = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
      if (!node) continue;
      if (!Number.isFinite(node.lastPongAt) || now - node.lastPongAt > STALE_NODE_MS) continue;
      if (node.awaitingPong === true) continue;
      if (node.status !== "idle" || node.currentTaskId) continue;
      if (reservationBlocksAllocation(node.reservation, now)) continue;
      standbyNodes++;
      if (node.capabilities.includes("theia-inference")) standbyTheiaNodes++;
    }
    return { standbyNodes, standbyTheiaNodes };
  }

  private async handleQueueStats(url: URL): Promise<Response> {
    const tenantId = url.searchParams.get("tenantId");
    if (!tenantId || tenantId.length > 128) return Response.json({ error: "Invalid tenant" }, { status: 400 });
    const counters = await this.ctx.storage.get<TenantQueueCounters>(`queue:stats:${tenantId}`) ?? emptyTenantQueueCounters();
    const pendingByPriority: Record<0 | 1 | 2 | 3, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
    const pendingIds = (await this.getTenantPending(tenantId)).slice(0, MAX_PENDING_TASKS_PER_TENANT);
    let oldestPendingWaitMs: number | null = null;
    const now = Date.now();
    for (const taskId of pendingIds) {
      const task = await this.getTask(taskId, tenantId);
      if (!task || task.status !== "pending") continue;
      const priority = task.priority === 0 || task.priority === 2 || task.priority === 3 ? task.priority : 1;
      pendingByPriority[priority]++;
      const queueStartedAt = Number.isFinite(task.queuedAt) ? task.queuedAt! : task.createdAt;
      const waitMs = Math.max(0, now - queueStartedAt);
      oldestPendingWaitMs = oldestPendingWaitMs === null ? waitMs : Math.max(oldestPendingWaitMs, waitMs);
    }
    const stats: TaskQueueStats = {
      pendingCount: Object.values(pendingByPriority).reduce((sum, value) => sum + value, 0),
      pendingByPriority,
      assignedByPriority: counters.assignedByPriority,
      rejectionCounts: counters.rejectionCounts,
      noCandidateCount: counters.noCandidateCount,
      lastNoCandidateReason: counters.lastNoCandidateReason,
      lastNoCandidateAt: counters.lastNoCandidateAt,
      oldestPendingWaitMs,
      lastAssignmentWaitMs: counters.lastAssignmentWaitMs,
      maxAssignmentWaitMs: counters.maxAssignmentWaitMs,
      updatedAt: counters.updatedAt,
      ...await this.countStandbyNodes(now),
    };
    return Response.json(stats);
  }

  private async readTenantQueueCounters(tenantId: string): Promise<TenantQueueCounters> {
    const stored = await this.ctx.storage.get<Partial<TenantQueueCounters>>(`queue:stats:${tenantId}`);
    // Counters added after deployment are missing on records written by the
    // previous version; merge instead of producing NaN on the first update.
    return { ...emptyTenantQueueCounters(), ...stored };
  }

  private async recordQueueRejection(
    tenantId: string,
    reason: "global-cap" | "tenant-cap" | "enqueue-rate",
  ) {
    const stats = await this.readTenantQueueCounters(tenantId);
    stats.rejectionCounts[reason] = Math.min(Number.MAX_SAFE_INTEGER, stats.rejectionCounts[reason] + 1);
    stats.updatedAt = Date.now();
    await this.ctx.storage.put(`queue:stats:${tenantId}`, stats);
  }

  private async recordQueueAssignment(task: TaskRecord) {
    const stats = await this.readTenantQueueCounters(task.tenantId);
    const priority = task.priority === 0 || task.priority === 2 || task.priority === 3 ? task.priority : 1;
    stats.assignedByPriority[priority] = Math.min(Number.MAX_SAFE_INTEGER, stats.assignedByPriority[priority] + 1);
    stats.lastAssignmentWaitMs = task.queueWaitMs ?? 0;
    stats.maxAssignmentWaitMs = Math.max(stats.maxAssignmentWaitMs ?? 0, task.queueWaitMs ?? 0);
    stats.updatedAt = Date.now();
    await this.ctx.storage.put(`queue:stats:${task.tenantId}`, stats);
  }

  /**
   * Explain a scheduling pass that found no eligible node. The reason is kept
   * on the task (visible via GET /crowd/tasks/:id) and aggregated per tenant in
   * /crowd/queue/stats, so a stalled queue no longer looks like a flaky miss.
   */
  /**
   * Record why a pending task could not be placed. The projection carries the
   * previous outcome, so the task record is only re-read and rewritten when the
   * reason actually changed (steady state: no I/O).
   */
  private async recordNoCandidateById(taskId: string, view: PendingTaskView | undefined, reason: string) {
    const blockers = reason.split(",");
    const reasonChanged = view?.placementReason !== 'no-eligible-candidate' ||
      JSON.stringify(view?.placementBlockers ?? []) !== JSON.stringify(blockers);
    if (!reasonChanged) return;
    const tenantId = view?.tenantId ?? await this.ctx.storage.get<string>(`taskindex:${taskId}`);
    if (!tenantId) return;
    const task = await this.ctx.storage.get<TaskRecord>(this.taskKey(tenantId, taskId));
    if (!task) return;
    task.placementReason = 'no-eligible-candidate';
    task.placementBlockers = blockers;
    await this.ctx.storage.put(this.taskKey(tenantId, taskId), task);
  }

  /** Count one stalled placement window per tenant, not per pending task. */
  private async recordNoCandidateStats(tenantId: string, reason: string) {
    const stats = await this.readTenantQueueCounters(tenantId);
    // A short retry alarm can run several passes in a row; count one stalled
    // window, not every identical pass.
    if (stats.lastNoCandidateReason === reason && stats.lastNoCandidateAt !== null &&
        Date.now() - stats.lastNoCandidateAt < ASSIGN_RETRY_MS) return;
    stats.noCandidateCount = Math.min(Number.MAX_SAFE_INTEGER, stats.noCandidateCount + 1);
    stats.lastNoCandidateReason = reason;
    stats.lastNoCandidateAt = Date.now();
    stats.updatedAt = Date.now();
    await this.ctx.storage.put(`queue:stats:${tenantId}`, stats);
  }

  private async completeTask(taskId: string, result: unknown, nodeId: string, attemptId: string) {
    const task = await this.getTask(taskId);
    if (!task || task.status !== "processing") return;
    if (task.assignedNodeId !== nodeId) return;
    // A malformed or oversized result is dropped: the task stays processing
    // (and will time out) instead of being settled with attacker-chosen data.
    if (!validateResultPayload(result).ok) return;

    task.status = "done";
    task.result = result;
    task.resultNodeId = nodeId;
    task.resultAttemptId = attemptId;
    task.completedAt = Date.now();
    await this.ctx.storage.put(this.taskKey(task.tenantId, taskId), task);
    await this.ctx.storage.put(this.settledKey(task.completedAt, taskId), { tenantId: task.tenantId });
    await this.retireAttempt(taskId);
    await this.ctx.storage.delete(`flow:${taskId}`);
    await this.removeFromTenantPending(task.tenantId, taskId);
    await this.releaseNode(nodeId, taskId, attemptId);

    const processing = await this.getProcessing();
    this.processingCache = processing.filter(id => id !== taskId);
    await this.ctx.storage.put("queue:processing", this.processingCache);

    const subs = this.ctx.getWebSockets(`client:${taskId}`);
    const msg = JSON.stringify({ type: "done", result });
    for (const sub of subs) {
      try { sub.send(msg); sub.close(); } catch {}
    }

    if (task.callbackUrl) {
      await this.deliverCallback(task.callbackUrl, {
        taskId,
        status: 'done',
        result: task.result,
        // Audit trail: the signature attests delivery, so the receiver must be
        // able to record which node and which attempt produced the value.
        nodeId: task.resultNodeId,
        attemptId: task.resultAttemptId,
      });
    }
  }

  /**
   * Fail a task. Transient failures (timeout, disconnect) are retried up to
   * MAX_RETRIES; `permanent` is for protocol violations that would fail the same
   * way on every attempt, so they are reported to the caller immediately.
   */
  private async failTask(taskId: string, error: string, expectedNodeId?: string, release = true, permanent = false) {
    const task = await this.getTask(taskId);
    if (!task || (task.status !== "pending" && task.status !== "processing")) return;
    if (expectedNodeId && task.assignedNodeId && task.assignedNodeId !== expectedNodeId) return;

    // The delivery attempt ends here either way, so a late message from it must
    // not be able to settle the task after this point.
    const reservedNode = task.assignedNodeId
      ? await this.ctx.storage.get<NodeRecord>(`node:${task.assignedNodeId}`)
      : undefined;
    const reservationGeneration = reservedNode?.reservation?.taskId === taskId
      ? reservedNode.reservation.generation
      : undefined;
    await this.retireAttempt(taskId);
    await this.ctx.storage.delete(`flow:${taskId}`);

    const running = task.assignedNodeId ? [task.assignedNodeId] : [];
    for (const nodeId of running) {
      this.sendToNode(nodeId, { type: "abort", taskId, error });
    }
    if (task.assignedNodeId && release) {
      await this.releaseNode(task.assignedNodeId, taskId, reservationGeneration);
    }

    // Retry transient failures (timeout / disconnect) up to MAX_RETRIES times.
    // Keyed on retryCount (not status) so a task that was already requeued by
    // an earlier failure keeps its remaining retries instead of being
    // permanently failed by a second overlapping failure signal.
    if (!permanent && task.retryCount < MAX_RETRIES) {
      if (task.status === "processing") task.retryCount++;
      task.streamEpoch = (task.streamEpoch ?? 0) + 1;
      const reset = JSON.stringify({ type: "reset", epoch: task.streamEpoch });
      for (const sub of this.ctx.getWebSockets(`client:${taskId}`)) {
        try { sub.send(reset); } catch {}
      }
      task.status = "pending";
      task.assignedNodeId = undefined;
      task.assignedAt = undefined;
      task.queuedAt = Date.now();
      await this.ctx.storage.put(this.taskKey(task.tenantId, taskId), task);

      const processing = await this.getProcessing();
      this.processingCache = processing.filter(id => id !== taskId);
      await this.ctx.storage.put("queue:processing", this.processingCache);

      const pending = await this.getPending();
      if (!pending.includes(taskId)) {
        pending.push(taskId);
        this.pendingCache = pending;
        await this.ctx.storage.put("queue:pending", pending);
      }
      const tenantPending = await this.getTenantPending(task.tenantId);
      if (!tenantPending.includes(taskId)) {
        tenantPending.push(taskId);
        await this.putTenantPending(task.tenantId, tenantPending);
      }
      return;
    }

    task.status = "failed";
    task.error = error;
    task.completedAt = Date.now();
    await this.ctx.storage.put(this.taskKey(task.tenantId, taskId), task);
    await this.ctx.storage.put(this.settledKey(task.completedAt, taskId), { tenantId: task.tenantId });

    if (task.assignedNodeId) {
      const processing = await this.getProcessing();
      this.processingCache = processing.filter(id => id !== taskId);
      await this.ctx.storage.put("queue:processing", this.processingCache);
    } else {
      const pending = await this.getPending();
      this.pendingCache = pending.filter(id => id !== taskId);
      await this.ctx.storage.put("queue:pending", this.pendingCache);
    }
    await this.removeFromTenantPending(task.tenantId, taskId);

    const subs = this.ctx.getWebSockets(`client:${taskId}`);
    const msg = JSON.stringify({ type: "error", error });
    for (const sub of subs) {
      try { sub.send(msg); sub.close(); } catch {}
    }

    if (task.callbackUrl) {
      await this.deliverCallback(task.callbackUrl, {
        taskId, status: 'failed', error: task.error,
      });
    }
  }

  /**
   * Cancel a task on behalf of its owning tenant. Cancellation is permanent:
   * `failTask` sends the existing `abort` control frame to the assigned node,
   * retires the attempt, releases the node's reservation and removes the task
   * from both pending queues — without the transient-retry path. Tasks already
   * in a terminal state are returned untouched, making retries idempotent.
   */
  private async handleCancel(taskId: string, tenantId: string): Promise<Response> {
    const task = await this.getTask(taskId, tenantId);
    if (!task) return new Response("Not found", { status: 404 });
    if (task.status === "done" || task.status === "failed") return Response.json(task);

    await this.failTask(taskId, CANCELLED_BY_CALLER, undefined, true, true);
    const settled = await this.getTask(taskId, tenantId);
    return Response.json(settled ?? task);
  }

  private async releaseNode(nodeId: string, taskId?: string, generation?: string) {
    const node = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
    if (!node) return;
    if (taskId && node.currentTaskId && node.currentTaskId !== taskId) return;
    if (taskId && node.reservation && !reservationMatches(node.reservation, taskId, generation)) return;
    node.status = "idle";
    node.currentTaskId = undefined;
    node.reservation = undefined;
    await this.ctx.storage.put(`node:${nodeId}`, node);

    const idleNodes = await this.getIdleNodes();
    if (!idleNodes.includes(nodeId)) {
      idleNodes.push(nodeId);
      await this.ctx.storage.put("nodes:idle", idleNodes);
    }
  }

  private async deliverCallback(url: string, body: Record<string, unknown>) {
    // Tasks with a callbackUrl are rejected at submit time when the secret is
    // missing; the guard stays so a misconfigured deployment can never deliver
    // an unsigned webhook that a receiver would have to trust blindly.
    const secret = this.env.WEBHOOK_SIGNING_SECRET;
    if (!secret) return;
    // Revalidate persisted URLs; never follow a webhook response to a new host
    // or scheme, otherwise a public HTTPS endpoint can redirect the signed POST
    // into a private network address despite the submit-time check.
    const safeUrl = validateCallbackUrl(url);
    if (!safeUrl) return;
    try {
      const payload = JSON.stringify(body);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = crypto.randomUUID();
      const signature = await createWebhookSignature(secret, timestamp, nonce, payload);
      await fetch(safeUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'X-Flaxia-Signature': signature,
          'X-Flaxia-Timestamp': timestamp,
          'X-Flaxia-Nonce': nonce,
        },
        body: payload,
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      // Callback failure is non-critical; task result remains available via REST API.
      console.warn('Webhook delivery failed:', error);
    }
  }

  /**
   * Deliver a task on a fresh attempt. Every delivery (including a resume after
   * reconnect) gets a new attempt id, and only the receiving socket is allowed
   * to settle it, so a replayed or forged result cannot complete the task.
   */
  private async deliverTask(task: TaskRecord, socket?: WebSocket, generation = crypto.randomUUID()): Promise<boolean> {
    if (!task.assignedNodeId) return false;
    const attemptId = generation;
    const node = await this.ctx.storage.get<NodeRecord>(`node:${task.assignedNodeId}`);
    if (node?.currentTaskId === task.id) {
      node.reservation = {
        taskId: task.id,
        generation,
        expiresAt: (task.assignedAt ?? Date.now()) + taskTimeoutMs(task.workload, task.timeoutMs),
      };
      await this.ctx.storage.put(`node:${task.assignedNodeId}`, node);
    }
    const message = JSON.stringify({
      type: "task",
      taskId: task.id,
      workload: task.workload,
      payload: task.payload,
      timeoutMs: task.timeoutMs,
      attemptId,
    });
    const targets = socket ? [socket] : this.ctx.getWebSockets(task.assignedNodeId);
    for (const sock of targets) {
      try {
        sock.send(message);
      } catch {
        continue;
      }
      try { sock.serializeAttachment({ attemptId }); } catch {}
      await this.recordAttempt(task.id, task.assignedNodeId, task.tenantId, attemptId);
      return true;
    }
    return false;
  }

  private async tryAssignAll() {
    const pendingIds = await this.getPending();
    if (pendingIds.length === 0) return;

    const idleIds = await this.getIdleNodes();
    if (idleIds.length === 0) return;

    const now = Date.now();

    // Load every idle node in batched gets and snapshot the task-independent
    // parts once: the socket lookup is per node, not per (task, node) pair,
    // and the cache/report expiry math does not depend on the task.
    const nodeRecords = await this.getMany<NodeRecord>(idleIds.map((id) => `node:${id}`));
    const nodes = new Map<string, NodeRecord>();
    const idleNodes: IdleNodeView[] = [];
    for (const id of idleIds) {
      const record = nodeRecords.get(`node:${id}`);
      if (!record) continue;
      nodes.set(id, record);
      idleNodes.push(this.snapshotIdleNode(id, record, now));
    }

    // Resolve each pending task's tenant in one batched get, then load bodies
    // in bounded batches (payloads can be 1 MiB each) and keep only a small
    // projection. The full record is read again only for tasks we assign.
    const tenantByTask = await this.getMany<string>(pendingIds.map((id) => `taskindex:${id}`));
    const views = new Map<string, PendingTaskView>();
    const summaries: PendingTaskSummary[] = [];
    for (let offset = 0; offset < pendingIds.length; offset += TASK_LOAD_BATCH) {
      const keys: string[] = [];
      for (const id of pendingIds.slice(offset, offset + TASK_LOAD_BATCH)) {
        const tenantId = tenantByTask.get(`taskindex:${id}`);
        if (typeof tenantId === "string") keys.push(this.taskKey(tenantId, id));
      }
      const records = await this.getMany<TaskRecord>(keys);
      for (const [key, task] of records) {
        if (!task || task.status !== "pending" || this.taskKey(task.tenantId, task.id) !== key) continue;
        views.set(task.id, pendingTaskView(task));
        summaries.push({
          id: task.id,
          tenantId: task.tenantId,
          createdAt: task.queuedAt ?? task.createdAt,
          priority: task.priority,
        });
      }
    }

    const queueOrder = orderPendingTasks(
      summaries,
      now,
      parseTenantSchedulingWeights(this.env.TENANT_SCHEDULING_WEIGHTS),
      await this.ctx.storage.get<string>("queue:tenantCursor") ?? null,
      await this.ctx.storage.get<number>("queue:tenantServed") ?? 0,
    );
    const orderedIds = queueOrder.ordered.map((task) => task.id);

    if (idleNodes.length === 0) {
      // The idle index named nodes that no longer exist: record the explicit
      // placement outcome on the highest-priority task, as before.
      if (orderedIds.length) {
        await this.recordNoCandidateById(orderedIds[0], views.get(orderedIds[0]), "no-idle-node");
      }
      return;
    }

    // Group the pool by workload capability: a task only ever competes for
    // nodes that can run it, instead of scanning the whole pool.
    const byCapability = new Map<WorkloadType, IdleNodeView[]>();
    for (const node of idleNodes) {
      for (const capability of node.record.capabilities) {
        const bucket = byCapability.get(capability);
        if (bucket) bucket.push(node);
        else byCapability.set(capability, [node]);
      }
    }

    let assignments = 0;
    let servedCursor: { tenantId: string; served: number } | undefined;
    let remainingPending = pendingIds.slice();
    const remainingIdle = new Set(idleNodes.map((node) => node.id));
    // One stats row per tenant instead of one read+write per stalled task.
    const noCandidateStats = new Map<string, string>();

    for (const taskId of orderedIds) {
      if (assignments >= MAX_ASSIGN_PER_PASS || remainingIdle.size === 0) break;
      const view = views.get(taskId);
      if (!view) continue;
      const blockers = new Set<string>();
      const candidates: PlacementCandidate[] = [];

      for (const idle of byCapability.get(view.workload) ?? []) {
        if (!remainingIdle.has(idle.id)) continue;
        const node = idle.record;
        if (node.status !== "idle") { blockers.add("node-not-idle"); continue; }
        if (reservationBlocksAllocation(node.reservation, now)) { blockers.add("node-reserved"); continue; }
        if (view.needsFileSources && !node.fileSources) { blockers.add("file-sources"); continue; }
        // The bucket already guarantees the workload capability.
        // A LoRA expert is an opt-in capability: never send an expert task to
        // a node that did not register that exact adapter. Tasks without an
        // expert keep the old, capability-only routing.
        if (view.adapterId !== undefined && !node.expertCapabilities?.includes(theiaExpertCapability(view.adapterId))) {
          blockers.add("expert-capability-mismatch");
          continue;
        }
        // There is no verified node-site proof yet. Do not treat a signed but
        // self-asserted `siteId` as authentication for a site's allow-list.
        if (view.siteRestricted) { blockers.add("site-restricted"); continue; }
        if (!idle.hasSocket) { blockers.add("no-socket"); continue; }
        // A reconnecting node's saved snapshots are hints until its first pong,
        // but only for tasks that actually depend on a cached model identity.
        if (node.awaitingPong && view.cacheSensitive) { blockers.add("awaiting-pong"); continue; }

        const cache = idle.cache;
        // A resident base model proves this node can commit the heavy weights,
        // even if its registration-time low-memory claim was stale or missing.
        const residentBase = !!view.model && !!cache?.entries.some((entry) =>
          cacheEntryMatches(entry, view.model!, undefined, undefined, undefined));
        if (node.lowMemory && HEAVY_WORKLOADS.has(view.workload) && !residentBase) {
          blockers.add("low-memory");
          continue;
        }

        // The resident base and each LoRA adapter are distinct cache entries:
        // an expert task needs its own adapter, every other task the bare base.
        const warmModel = !!view.model && !!cache?.entries.some((entry) =>
          cacheEntryMatches(entry, view.model!, view.adapterId, view.wantDtype, view.wantBackend));
        // Legacy layer ranges describe the base only. A resident base cannot
        // make an expert task fully warm (the adapter still needs loading), but
        // it still beats a cold node. Conversely, an adapter entry never makes
        // an expert-less task base-warm.
        const warmBase = !!view.model && view.adapterId !== undefined && !warmModel && (
          !!node.warmModels?.some((entry) => entry.modelId === view.model) ||
          !!cache?.entries.some((entry) => cacheEntryMatches(entry, view.model!, undefined, view.wantDtype, view.wantBackend))
        );
        candidates.push({
          nodeId: idle.id,
          warmModel,
          warmBase,
          gpuCompletionMs: idle.gpuCompletionMs,
          capacityBytes: clampByteCapacity(node.wasmMemoryBytes) ?? null,
          cpuLoad: idle.cpuLoad,
          assignedCount: node.assignedCount ?? 0,
          connectedAt: node.connectedAt,
          // Prefer nodes with a fresh snapshot, but never exclude a capable
          // node from a base task just because its heartbeat is still in flight.
          needsHeartbeat: node.awaitingPong === true,
          lowMemoryPenalty: node.lowMemory === true && !residentBase,
        });
      }

      // One linear scan instead of sorting every candidate for every task.
      const selected = selectBestPlacementCandidate(candidates);

      if (!selected) {
        const reason = blockers.size ? [...blockers].sort().join(",") : "no-idle-node";
        if (!noCandidateStats.has(view.tenantId)) noCandidateStats.set(view.tenantId, reason);
        await this.recordNoCandidateById(taskId, view, reason);
        continue;
      }
      const chosenNode = selected.candidate.nodeId;

      // Re-read the full record only for the task that is actually assigned.
      const task = await this.getTask(taskId, view.tenantId);
      if (!task || task.status !== "pending") continue;
      assignments++;
      servedCursor = queueOrder.cursorAfter[taskId];
      task.placementReason = selected.reason as TaskRecord['placementReason'];
      task.placementBlockers = undefined;

      task.status = "processing";
      task.assignedNodeId = chosenNode;
      task.assignedAt = Date.now();
      const queueStartedAt = Number.isFinite(task.queuedAt) ? task.queuedAt! : task.createdAt;
      task.queueWaitMs = Math.max(0, task.assignedAt - queueStartedAt);
      await this.recordQueueAssignment(task);
      await this.ctx.storage.put(this.taskKey(task.tenantId, taskId), task);

      remainingPending = remainingPending.filter(id => id !== taskId);
      this.pendingCache = remainingPending;
      await this.ctx.storage.put("queue:pending", this.pendingCache);
      await this.removeFromTenantPending(task.tenantId, taskId);

      const processing = await this.getProcessing();
      this.processingCache = processing;
      if (!this.processingCache.includes(taskId)) {
        this.processingCache.push(taskId);
      }
      await this.ctx.storage.put("queue:processing", this.processingCache);

      const node = nodes.get(chosenNode);
      const generation = crypto.randomUUID();
      if (node) {
        node.status = "busy";
        node.currentTaskId = taskId;
        node.assignedCount = (node.assignedCount ?? 0) + 1;
        node.reservation = {
          taskId,
          generation,
          expiresAt: task.assignedAt + taskTimeoutMs(task.workload, task.timeoutMs),
        };
        await this.ctx.storage.put(`node:${chosenNode}`, node);
      }

      remainingIdle.delete(chosenNode);

      const sent = await this.deliverTask(task, undefined, generation);

      // If the send failed, immediately fail the task (with retry) instead of
      // leaving it stuck in `processing`.
      if (!sent) {
        await this.failTask(taskId, "Failed to deliver task to node");
      }
    }

    // The idle index only needs one write per pass; node records were already
    // flipped to busy above, so a concurrent pass cannot double-assign.
    await this.ctx.storage.put("nodes:idle", idleNodes.filter((node) => remainingIdle.has(node.id)).map((node) => node.id));

    for (const [tenantId, reason] of noCandidateStats) {
      await this.recordNoCandidateStats(tenantId, reason);
    }

    if (servedCursor) {
      await this.ctx.storage.put("queue:tenantCursor", servedCursor.tenantId);
      await this.ctx.storage.put("queue:tenantServed", servedCursor.served);
    }
  }

  async alarm() {
    const now = Date.now();
    const processingIds = await this.getProcessing();

    for (const taskId of processingIds) {
      const task = await this.getTask(taskId);
      if (!task) {
        // Unresolvable queue entry (e.g. a record from before tenant-scoped
        // keys): drop it instead of keeping the alarm loop alive forever.
        this.processingCache = processingIds.filter(id => id !== taskId);
        await this.ctx.storage.put("queue:processing", this.processingCache);
        continue;
      }
      if (task.assignedAt && now - task.assignedAt > taskTimeoutMs(task.workload, task.timeoutMs)) {
        await this.failTask(taskId, "Task timed out");
      }
      const current = await this.getTask(taskId);
      if (current?.status === "processing") await this.updateSubscriberFlow(taskId);
    }

    // Sweep the pending queue: a task nobody can serve must fail instead of
    // living forever (and pinning storage) when no eligible node ever appears.
    this.pendingCache = null;
    const pendingIds = await this.ctx.storage.get<string[]>("queue:pending") || [];
    this.pendingCache = pendingIds;
    for (const taskId of pendingIds) {
      const task = await this.getTask(taskId);
      if (!task || task.status !== "pending") {
        this.pendingCache = this.pendingCache.filter(id => id !== taskId);
        await this.ctx.storage.put("queue:pending", this.pendingCache);
        continue;
      }
      const ttl = pendingTtlMs(task.workload, task.timeoutMs);
      // Measure from the latest queue entry: a task requeued after a transient
      // failure gets a fresh waiting window rather than inheriting its age.
      const queuedAt = Number.isFinite(task.queuedAt) ? task.queuedAt! : task.createdAt;
      if (now - queuedAt > ttl) {
        // No serviceable node inside the deadline is an explicit permanent
        // failure; retrying would run into the same empty node pool.
        const reason = task.allowedSites?.length
          ? "No eligible node for the requested sites"
          : `No eligible node picked up ${task.workload} before its ${Math.round(ttl / 60_000)}-minute queue deadline`;
        await this.failTask(taskId, reason, undefined, true, true);
      }
    }

    // Ping live nodes and garbage-collect stale ones (idle or busy).
    const idleNodes = await this.getIdleNodes();
    const nodeEntries = await this.ctx.storage.list({ prefix: "node:" });

    for (const [key, record] of nodeEntries) {
      const nodeId = key.slice("node:".length);
      let node = record as unknown as NodeRecord;

      if (node.reservation && now >= node.reservation.expiresAt) {
        const lease = node.reservation;
        const task = await this.getTask(lease.taskId);
        if (task?.status === "processing") {
          await this.failTask(task.id, "Node reservation expired");
        } else {
          await this.releaseNode(nodeId, lease.taskId, lease.generation);
        }
        node = (await this.ctx.storage.get<NodeRecord>(key)) ?? node;
      }

      if (now - node.lastPongAt > STALE_NODE_MS) {
        if (node.currentTaskId) {
          await this.failTask(node.currentTaskId, "Node stale", undefined, false);
        }
        await this.ctx.storage.delete(key);
        // The socket may already be gone (abrupt disconnect), so the close
        // handler never released this node's per-IP slot. Release it here or
        // the IP hits its cap after a handful of ghost nodes.
        await this.releaseNodeIpSlot(node.connectIp, nodeId);
        const idx = idleNodes.indexOf(nodeId);
        if (idx !== -1) idleNodes.splice(idx, 1);
        continue;
      }

      const sockets = this.ctx.getWebSockets(nodeId);
      for (const sock of sockets) {
        try {
          sock.send(JSON.stringify({ type: "ping" }));
        } catch {}
      }
    }
    const idleIds = new Set([...idleNodes, ...(await this.getIdleNodes())]);
    const reconciledIdle: string[] = [];
    for (const nodeId of idleIds) {
      const node = await this.ctx.storage.get<NodeRecord>(`node:${nodeId}`);
      if (node?.status === "idle" && now - node.lastPongAt <= STALE_NODE_MS) reconciledIdle.push(nodeId);
    }
    await this.ctx.storage.put("nodes:idle", reconciledIdle);

    await this.sweepTerminalTasks(now);

    // GC expired rate-limit entries. Paged: an address-rotating flood can
    // create far more keys than one alarm should materialize in memory.
    const rateLimit = 1000;
    const rateEntries = await this.ctx.storage.list({ prefix: "rate:", limit: rateLimit });
    for (const [key, entry] of rateEntries) {
      const rate = entry as unknown as RateEntry;
      if (now > rate.resetAt) {
        await this.ctx.storage.delete(key);
      }
    }
    if (rateEntries.size === rateLimit) {
      // More may remain; come back soon instead of loading everything at once.
      await this.scheduleAlarmAt(now + 1000);
    }

    const pending = await this.getPending();
    const processing = await this.getProcessing();
    const remainingIdle = await this.getIdleNodes();
    if (pending.length > 0 && remainingIdle.length > 0) await this.tryAssignAll();
    if (pending.length > 0 || processing.length > 0 || remainingIdle.length > 0) {
      await this.ctx.storage.setAlarm(now + ALARM_INTERVAL_MS);
    }
  }

  /** Time-ordered index key for the terminal-task sweep. */
  private settledKey(completedAt: number, taskId: string): string {
    return `settled:${String(completedAt).padStart(15, "0")}:${taskId}`;
  }

  /**
   * Remove settled task records past their retention window. Every tenant
   * shares one Durable Object, so an unbounded task history would eventually
   * exhaust its storage and break enqueue for everyone. The `settled:` index
   * is time-ordered, so the first page is the oldest and the sweep always
   * makes progress; work per alarm is bounded.
   */
  private async sweepTerminalTasks(now: number): Promise<void> {
    const configured = parseInt(this.env.TASK_RETENTION_MS || "", 10);
    const retention = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TASK_RETENTION_MS;
    const prefix = "settled:";
    const entries = await this.ctx.storage.list<{ tenantId?: string }>({ prefix, limit: TASK_SWEEP_LIMIT });
    let removed = 0;
    for (const [key, value] of entries) {
      const settledAt = Number(key.slice(prefix.length, prefix.length + 15));
      if (!Number.isFinite(settledAt) || now - settledAt < retention) continue;
      const taskId = key.slice(prefix.length + 16);
      if (value?.tenantId) await this.ctx.storage.delete(this.taskKey(value.tenantId, taskId));
      await this.ctx.storage.delete(`taskindex:${taskId}`);
      await this.ctx.storage.delete(key);
      removed++;
    }
    if (removed > 0 && removed === entries.size) {
      // A full page of expired entries: more may remain, come back soon.
      await this.scheduleAlarmAt(now + 1000);
    }
  }

  // --- Rate limiting (storage-backed, shared across Worker isolates) ---

  private async checkRateLimitKey(key: string, max: number, windowMs = 60000): Promise<boolean> {
    const now = Date.now();
    const entry = await this.ctx.storage.get<RateEntry>(key);
    if (!entry || now > entry.resetAt) {
      await this.ctx.storage.put(key, { count: 1, resetAt: now + windowMs });
      // The alarm is the only GC for rate keys. Ensure it runs even when no
      // node or task keeps the alarm alive (register-only traffic).
      await this.scheduleAlarmAt(now + windowMs + 1000);
      return true;
    }
    if (entry.count >= max) return false;
    entry.count++;
    await this.ctx.storage.put(key, entry);
    return true;
  }

  private async checkIpRateLimit(request: Request, kind: string): Promise<boolean> {
    // `/nodes/register` mints node tokens anonymously, so it gets its own,
    // much tighter budget than the generic route limiter: the shared
    // RATE_LIMIT_MAX (100/min) let one IP mint 100 ghost nodes every minute.
    const maxStr = kind === "register"
      ? (this.env.REGISTER_RATE_MAX || '10')
      : (this.env.RATE_LIMIT_MAX || '100');
    const max = parseInt(maxStr, 10) || (kind === "register" ? 10 : 100);
    const ip = clientIpBucket(request.headers.get('CF-Connecting-IP') || 'unknown');
    return this.checkRateLimitKey(`rate:${kind}:${ip}`, max);
  }

  /**
   * Drop a node id from its per-IP live-node list. Called from every path that
   * ends a node's life (socket close, stale garbage collection, reconnect from
   * a different address): a slot that is never released would eventually lock
   * the whole IP out of the pool. The key is deleted with the last slot so the
   * list cannot accumulate empty entries.
   */
  private async releaseNodeIpSlot(connectIp: string | undefined, nodeId: string): Promise<void> {
    if (!connectIp) return;
    const key = `nodes:ip:${connectIp}`;
    const ipNodes = (await this.ctx.storage.get<string[]>(key)) || [];
    const next = ipNodes.filter(id => id !== nodeId);
    if (next.length === ipNodes.length) return;
    if (next.length === 0) {
      await this.ctx.storage.delete(key);
    } else {
      await this.ctx.storage.put(key, next);
    }
  }

  // --- Helpers ---

  /** Batched `storage.get` over many keys, chunked to the platform limit. */
  private async getMany<T>(keys: string[]): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    for (let offset = 0; offset < keys.length; offset += STORAGE_GET_BATCH) {
      const chunk = keys.slice(offset, offset + STORAGE_GET_BATCH);
      if (chunk.length === 0) continue;
      const entries = await this.ctx.storage.get<T>(chunk);
      for (const [key, value] of entries) found.set(key, value);
    }
    return found;
  }

  /** Capture the task-independent parts of an idle node once per pass. */
  private snapshotIdleNode(id: string, record: NodeRecord, now: number): IdleNodeView {
    const cache = record.modelCache && isNodeModelCacheSnapshot(record.modelCache, now)
      ? record.modelCache
      : undefined;
    const report = record.resources;
    const gpuMetric = report?.gpu.computeCompletionMs;
    const gpuCompletionMs = report && report.expiresAt > now && report.gpu.expiresAt > now &&
      gpuMetric?.source === "measured" && gpuMetric.expiresAt > now && gpuMetric.value !== null
      ? gpuMetric.value
      : null;
    const cpuMetric = report?.cpuLoad;
    const cpuLoad = report && report.expiresAt > now && cpuMetric?.source === "measured" &&
      cpuMetric.expiresAt > now && cpuMetric.value !== null
      ? cpuMetric.value
      : now - record.lastPongAt <= STALE_NODE_MS ? loadBucket(record.cpuLoad) : null;
    return {
      id,
      record,
      hasSocket: this.ctx.getWebSockets(id).length > 0,
      cache,
      gpuCompletionMs,
      cpuLoad,
    };
  }

  private taskKey(tenantId: string, taskId: string): string {
    return `task:${tenantId}:${taskId}`;
  }

  /**
   * Resolve a task by its global id. The tenant comes from the internal index
   * unless the caller (the tenant-scoped REST route) supplies it, so node
   * messages never need to carry a tenant id and a cross-tenant read is
   * impossible: the key itself is namespaced.
   */
  private async getTask(taskId: string, tenantId?: string): Promise<TaskRecord | undefined> {
    const tenant = tenantId ?? await this.ctx.storage.get<string>(`taskindex:${taskId}`);
    if (!tenant) return undefined;
    const task = await this.ctx.storage.get<TaskRecord>(this.taskKey(tenant, taskId));
    if (!task || task.tenantId !== tenant) return undefined;
    return task;
  }

  private async getPending(): Promise<string[]> {
    if (this.pendingCache) return this.pendingCache;
    this.pendingCache = (await this.ctx.storage.get<string[]>("queue:pending")) || [];
    return this.pendingCache;
  }

  private async getProcessing(): Promise<string[]> {
    if (this.processingCache) return this.processingCache;
    this.processingCache = (await this.ctx.storage.get<string[]>("queue:processing")) || [];
    return this.processingCache;
  }

  /** Bring the next wake-up forward without delaying an earlier deadline. */
  private async scheduleAlarmAt(at: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  private async getIdleNodes(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>("nodes:idle")) || [];
  }

  private async getTenantPending(tenantId: string): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>(`pending:${tenantId}`)) || [];
  }

  private async putTenantPending(tenantId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) {
      await this.ctx.storage.delete(`pending:${tenantId}`);
      return;
    }
    await this.ctx.storage.put(`pending:${tenantId}`, ids);
  }

  private async removeFromTenantPending(tenantId: string, taskId: string): Promise<void> {
    const ids = await this.getTenantPending(tenantId);
    if (!ids.includes(taskId)) return;
    await this.putTenantPending(tenantId, ids.filter(id => id !== taskId));
  }
}

/** Quantize a self-reported load so ties fall through to the fairness counter. */
function loadBucket(load: number): number {
  if (!Number.isFinite(load)) return 1;
  return Math.round(Math.min(1, Math.max(0, load)) * 4) / 4;
}
