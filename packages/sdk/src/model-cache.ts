/** Maximum number of executable cache entries reported by one node. */
export const MAX_NODE_MODEL_CACHE_ENTRIES = 8;
/** Coordinator treats a cache snapshot as stale after one minute. */
export const NODE_MODEL_CACHE_TTL_MS = 60_000;

export type ModelCacheState = 'loading' | 'ready' | 'evicting' | 'failed';
export type ModelCacheBackend = 'wasm' | 'cpu' | 'webgpu';

export interface ModelCacheEntryStatus {
  modelId: string;
  revision: string;
  dtype: string;
  backend: ModelCacheBackend;
  layerRange?: [number, number];
  state: ModelCacheState;
  referenceCount: number;
  /** LoRA adapter id when this entry is an expert model. */
  adapterId?: string;
}

/** Short-lived snapshot of executable models currently resident in memory. */
export interface NodeModelCacheSnapshot {
  version: 1;
  sampledAt: number;
  expiresAt: number;
  entries: ModelCacheEntryStatus[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Identity text reported by a node (`modelId`, `revision`, `dtype`) is later
 * used by hosts as a cache key and log field. Bound it and reject control
 * characters, backslashes and dot segments so it is safe to embed.
 */
function isSafeIdentity(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f\\]/.test(value) && !value.includes('..') && value[0] !== '/';
}

function isEntry(value: unknown): value is ModelCacheEntryStatus {
  if (!isRecord(value) || !isSafeIdentity(value.modelId, 128) ||
      !isSafeIdentity(value.revision, 128) ||
      !isSafeIdentity(value.dtype, 32) ||
      (value.backend !== 'wasm' && value.backend !== 'cpu' && value.backend !== 'webgpu') ||
      (value.state !== 'loading' && value.state !== 'ready' && value.state !== 'evicting' && value.state !== 'failed') ||
      !Number.isInteger(value.referenceCount) || (value.referenceCount as number) < 0 || (value.referenceCount as number) > 64) {
    return false;
  }
  if (value.adapterId !== undefined) {
    if (
      typeof value.adapterId !== 'string' ||
      value.adapterId.length === 0 ||
      value.adapterId.length > 51 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.adapterId)
    ) return false;
  }
  if (value.layerRange === undefined) return true;
  const range = value.layerRange;
  return Array.isArray(range) && range.length === 2 && Number.isInteger(range[0]) && Number.isInteger(range[1]) &&
    range[0] >= 0 && range[1] > range[0] && range[1] <= 1024;
}

export function isNodeModelCacheSnapshot(value: unknown, now = Date.now()): value is NodeModelCacheSnapshot {
  if (!isRecord(value) || value.version !== 1 || !Number.isSafeInteger(value.sampledAt) ||
      !Number.isSafeInteger(value.expiresAt) || !Array.isArray(value.entries) ||
      value.entries.length > MAX_NODE_MODEL_CACHE_ENTRIES || !value.entries.every(isEntry)) return false;
  const sampledAt = value.sampledAt as number;
  const expiresAt = value.expiresAt as number;
  return sampledAt <= now + 5_000 && sampledAt >= now - NODE_MODEL_CACHE_TTL_MS &&
    expiresAt > now && expiresAt > sampledAt && expiresAt - sampledAt <= NODE_MODEL_CACHE_TTL_MS;
}
