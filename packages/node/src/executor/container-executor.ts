import { WASI, File, Directory, PreopenDirectory } from "@bjorn3/browser_wasi_shim";
import type { ContainerFileSource, ContainerPayload, ContainerResult } from "@flaxia/sdk";
import { assertPublicUrl, fetchGuarded } from "./egress-guard";

/**
 * Origins allowed to serve container WASM images.
 *
 * Fail closed: the default is EMPTY, which means every `container` task is
 * rejected until an operator opts in. A `container` task names an arbitrary
 * `https://…/*.wasm` URL, and fetching it means executing code from a host the
 * submitter chose — so the operator must decide which registries are trusted
 * (see `docs/04-workloads.md`).
 */
let allowedImageOrigins: readonly string[] = [];

/** Maximum size of a container WASM image (128 MiB). */
export const MAX_CONTAINER_IMAGE_BYTES = 128 * 1024 * 1024;

/** Content types a container image may be served with. */
const CONTAINER_IMAGE_CONTENT_TYPES = ['application/wasm', 'application/octet-stream'] as const;
const CONTAINER_FILE_SOURCE_CONTENT_TYPES = ['application/octet-stream'] as const;
/** Aggregate decoded input-file ceiling; keeps reference downloads bounded. */
export const MAX_CONTAINER_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_CONTAINER_INPUT_FILES = 4096;

/**
 * Per-stream cap on captured container output. A chatty container can print
 * gigabytes; accumulating that as JS strings and then joining it is enough to
 * OOM a phone and to blow past the orchestrator's result-size limit.
 */
export const MAX_CONTAINER_OUTPUT_CHARS = 1_000_000;

export interface BoundedOutputCapture {
  write: (data: Uint8Array) => number;
  text: () => string;
}

/**
 * Build a stdout/stderr sink that keeps at most `MAX_CONTAINER_OUTPUT_CHARS`
 * characters per stream and marks the result when it was truncated.
 */
export function createBoundedOutputCapture(): BoundedOutputCapture {
  const buffer: string[] = [];
  const decoder = new TextDecoder();
  let chars = 0;
  let truncated = false;
  return {
    write: (data: Uint8Array): number => {
      const text = decoder.decode(data);
      const room = MAX_CONTAINER_OUTPUT_CHARS - chars;
      if (room > 0) {
        buffer.push(text.length > room ? text.slice(0, room) : text);
        chars += Math.min(text.length, room);
      }
      if (text.length > room) truncated = true;
      return data.length;
    },
    text: () => buffer.join('') + (truncated ? '\n[truncated]' : ''),
  };
}

/** Memory bounds for `memoryLimitMb` (clamped): 32 MiB .. 4 GiB. */
export const MIN_CONTAINER_MEMORY_MB = 32;
export const MAX_CONTAINER_MEMORY_MB = 4096;
/** Default memory cap when the payload omits `memoryLimitMb`. */
export const DEFAULT_CONTAINER_MEMORY_MB = 512;

const WASM_PAGE_SIZE = 65536;

/** Origin of a URL, e.g. `https://cdn.example.com` (empty when unparseable). */
function originOf(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

/**
 * Replace the container image origin allowlist. Hosts/operators call this once
 * at start-up; entries must be exact origins (`https://cdn.example.com`).
 */
export function configureContainerImageOrigins(origins: readonly string[]): void {
  const normalized: string[] = [];
  for (const entry of origins) {
    const origin = originOf(entry);
    if (!origin || origin === 'null') {
      throw new Error(`Invalid container image origin: ${entry}`);
    }
    if (!origin.startsWith('https://')) {
      throw new Error(`Container image origins must use https: ${entry}`);
    }
    if (!normalized.includes(origin)) normalized.push(origin);
  }
  allowedImageOrigins = normalized;
}

/** Origins currently allowed to serve container images (empty = disabled). */
export function getAllowedContainerImageOrigins(): readonly string[] {
  return allowedImageOrigins;
}

/**
 * Validate a container image URL. The origin allowlist is the primary control;
 * the shared egress guard additionally rejects loopback/private hosts,
 * non-default ports, credentials, non-HTTPS schemes and non-`.wasm` paths.
 */
export function validateImageUrl(urlStr: string, origins: readonly string[] = allowedImageOrigins): URL {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error(`Invalid image URL: ${urlStr}`);
  }

  if (origins.length === 0) {
    throw new Error(
      'container workload disabled: no container image origins are configured (set containerImageOrigins on the node host)',
    );
  }

  if (!origins.includes(url.origin)) {
    throw new Error(`Container image origin not allowed: ${url.origin}`);
  }

  if (!url.pathname.endsWith('.wasm')) {
    throw new Error(`Image URL must point to a .wasm file: ${url.pathname}`);
  }

  // Credentials, odd ports, loopback/private hosts and non-HTTPS schemes are
  // rejected here too: an operator allowlist entry must never widen the guard.
  return assertPublicUrl(url);
}

export interface WasmMemoryLimits {
  /** Declared minimum memory in bytes (0 when the module does not declare any). */
  initialBytes: number;
  /** Declared maximum memory in bytes, or null when the module declares none. */
  maximumBytes: number | null;
}

/**
 * Read the memory section of a WASM binary.
 *
 * A WASI module exports its own `WebAssembly.Memory`, so the shim cannot inject
 * a capped memory: the only pre-execution guarantee available in the browser is
 * to inspect what the module *declares* and refuse to instantiate when it is
 * allowed to exceed `memoryLimitMb`. See `docs/04-workloads.md` for the exact
 * guarantee this does (and does not) provide.
 */
export function parseWasmMemoryLimits(binary: Uint8Array): WasmMemoryLimits {
  if (binary.byteLength < 8) throw new Error('Invalid WASM image: truncated header');
  if (binary[0] !== 0x00 || binary[1] !== 0x61 || binary[2] !== 0x73 || binary[3] !== 0x6d) {
    throw new Error('Invalid WASM image: bad magic number');
  }
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  if (view.getUint32(4, true) !== 1) {
    throw new Error('Unsupported WASM image version');
  }

  let offset = 8;
  while (offset < binary.byteLength) {
    const sectionId = binary[offset++];
    const size = readULEB128(binary, offset);
    offset = size.next;
    const sectionEnd = offset + size.value;
    if (sectionEnd > binary.byteLength) throw new Error('Invalid WASM image: truncated section');

    if (sectionId === 5) {
      // Memory section: a vector of limits. The payload may declare several
      // memories; the largest declared limit is the one that can hurt us.
      let cursor = offset;
      const count = readULEB128(binary, cursor);
      cursor = count.next;
      let initialBytes = 0;
      let maximumBytes: number | null = null;
      for (let i = 0; i < count.value; i++) {
        const flags = readULEB128(binary, cursor);
        cursor = flags.next;
        const initialPages = readULEB128(binary, cursor);
        cursor = initialPages.next;
        const shared = (flags.value & 0x2) !== 0;
        const hasMaximum = (flags.value & 0x1) !== 0 || shared;
        let maxPages: number | null = null;
        if (hasMaximum) {
          const maximum = readULEB128(binary, cursor);
          cursor = maximum.next;
          maxPages = maximum.value;
        }
        if (cursor > sectionEnd) throw new Error('Invalid WASM image: malformed memory section');
        initialBytes = Math.max(initialBytes, initialPages.value * WASM_PAGE_SIZE);
        if (maxPages !== null) {
          const bytes = maxPages * WASM_PAGE_SIZE;
          maximumBytes = maximumBytes === null ? bytes : Math.max(maximumBytes, bytes);
        }
      }
      return { initialBytes, maximumBytes };
    }
    offset = sectionEnd;
  }
  return { initialBytes: 0, maximumBytes: null };
}

function readULEB128(binary: Uint8Array, start: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let offset = start;
  for (;;) {
    if (offset >= binary.byteLength) throw new Error('Invalid WASM image: truncated LEB128 value');
    const byte = binary[offset++];
    // Accumulate with multiplication, not `<<`: a 5th byte would otherwise
    // wrap into 32 bits and could make a memory64 module's real maximum look
    // small enough to pass the memoryLimitMb check.
    result += (byte & 0x7f) * 2 ** shift;
    if (result > 0xffffffff) throw new Error('Invalid WASM image: LEB128 value out of range');
    if ((byte & 0x80) === 0) return { value: result, next: offset };
    shift += 7;
    if (shift > 28) throw new Error('Invalid WASM image: oversized LEB128 value');
  }
}

/** Clamp `memoryLimitMb` into the supported range. */
export function resolveMemoryLimitMb(requested?: number): number {
  const value = requested ?? DEFAULT_CONTAINER_MEMORY_MB;
  if (!Number.isFinite(value)) {
    throw new Error(`memoryLimitMb must be a finite number, got ${String(requested)}`);
  }
  return Math.min(MAX_CONTAINER_MEMORY_MB, Math.max(MIN_CONTAINER_MEMORY_MB, Math.floor(value)));
}

/**
 * Enforce the payload's memory cap against the module's declared memory limits.
 * Rejects a module without an explicit maximum, one that could grow past the
 * cap, or one that needs more than the cap just to start.
 */
export function assertWasmMemoryWithinLimit(binary: Uint8Array, limitMb: number): WasmMemoryLimits {
  const limitBytes = limitMb * 1024 * 1024;
  const limits = parseWasmMemoryLimits(binary);
  if (limits.initialBytes > limitBytes) {
    throw new Error(
      `Container image declares ${Math.round(limits.initialBytes / 1024 / 1024)}MB of initial memory, above memoryLimitMb=${limitMb}`,
    );
  }
  if (limits.maximumBytes === null) {
    throw new Error('Container image has no declared maximum memory; memoryLimitMb cannot be enforced');
  }
  if (limits.maximumBytes > limitBytes) {
    throw new Error(
      `Container image may grow to ${Math.round(limits.maximumBytes / 1024 / 1024)}MB, above memoryLimitMb=${limitMb}`,
    );
  }
  return limits;
}

function validateFileMountName(name: string): void {
  if (
    !name ||
    name.length > 255 ||
    name.startsWith('/') ||
    name.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(name) ||
    name.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error(`Invalid container input mount name: ${name}`);
  }
}

function validateFileSourceUrl(value: string, allowedOrigins: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid container file-source URL');
  }
  if (url.search || url.hash) throw new Error('Container file-source URLs cannot contain query strings or fragments');
  if (url.username || url.password) throw new Error('Container file-source URLs cannot contain credentials');
  if (!allowedOrigins.includes(url.origin)) {
    throw new Error(`Container file-source origin not allowed: ${url.origin}`);
  }
  return assertPublicUrl(url);
}

function isContainerFileSource(value: unknown): value is ContainerFileSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const source = value as Partial<ContainerFileSource>;
  return (
    typeof source.url === 'string' &&
    source.url.length <= 2048 &&
    typeof source.token === 'string' &&
    source.token.length <= 4096 &&
    /^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(source.token) &&
    Number.isSafeInteger(source.size) &&
    (source.size as number) >= 0 &&
    (source.size as number) <= MAX_CONTAINER_INPUT_BYTES &&
    typeof source.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(source.sha256)
  );
}

/**
 * Decode base64 into a preallocated Uint8Array. `Uint8Array.from(binary, ...)`
 * builds an intermediate JS array of numbers (up to ~200 MB transient for a
 * 25 MB file) before copying; a plain loop avoids that spike.
 */
function decodeBase64ToBytes(name: string, encoded: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error(`Container file ${name} is not valid base64`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Decode inline files and download scoped references before mounting either. */
export async function resolveContainerFiles(
  payload: Pick<ContainerPayload, 'files' | 'fileSources'>,
  allowedFileSourceOrigins: readonly string[] = [],
): Promise<Map<string, Uint8Array>> {
  const inlineFiles = payload.files ?? {};
  const fileSources = payload.fileSources ?? {};
  if (!inlineFiles || typeof inlineFiles !== 'object' || Array.isArray(inlineFiles)) {
    throw new Error('Container files must be a filename-to-base64 map');
  }
  if (!fileSources || typeof fileSources !== 'object' || Array.isArray(fileSources)) {
    throw new Error('Container fileSources must be a filename-to-source map');
  }

  const inlineEntries = Object.entries(inlineFiles);
  const sourceEntries = Object.entries(fileSources);
  if (inlineEntries.length + sourceEntries.length > MAX_CONTAINER_INPUT_FILES) {
    throw new Error(`Container input file count exceeds ${MAX_CONTAINER_INPUT_FILES}`);
  }
  const resolved = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const [name, encoded] of inlineEntries) {
    validateFileMountName(name);
    if (typeof encoded !== 'string') throw new Error(`Container file ${name} must be base64 text`);
    if (encoded.length > Math.ceil(MAX_CONTAINER_INPUT_BYTES / 3) * 4) {
      throw new Error(`Container file ${name} exceeds the 25 MiB input limit`);
    }
    const bytes = decodeBase64ToBytes(name, encoded);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_CONTAINER_INPUT_BYTES) throw new Error('Container input files exceed the 25 MiB limit');
    resolved.set(name, bytes);
  }

  for (const [name, sourceValue] of sourceEntries) {
    validateFileMountName(name);
    if (resolved.has(name)) throw new Error(`Container input file is defined twice: ${name}`);
    if (!isContainerFileSource(sourceValue)) throw new Error(`Container file source ${name} is malformed`);
    const source = sourceValue;
    totalBytes += source.size;
    if (totalBytes > MAX_CONTAINER_INPUT_BYTES) throw new Error('Container input files exceed the 25 MiB limit');

    const safeUrl = validateFileSourceUrl(source.url, allowedFileSourceOrigins);
    const response = await fetchGuarded({
      url: safeUrl,
      allowContentTypes: CONTAINER_FILE_SOURCE_CONTENT_TYPES,
      maxBytes: Math.max(1, source.size),
      timeoutMs: 60_000,
      headers: { Authorization: `Bearer ${source.token}` },
    });
    if (!response.ok || response.status !== 200) {
      throw new Error(`Failed to download container file source: HTTP ${response.status}`);
    }
    if (response.byteLength !== source.size) {
      throw new Error(`Container file source ${name} size mismatch: expected ${source.size}, got ${response.byteLength}`);
    }
    const digest = await crypto.subtle.digest('SHA-256', response.bytes.slice().buffer);
    const actualSha = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    if (actualSha !== source.sha256) throw new Error(`Container file source ${name} SHA-256 mismatch`);
    resolved.set(name, response.bytes);
  }

  return resolved;
}

export const runContainer = async (
  payload: ContainerPayload,
  allowedFileSourceOrigins: readonly string[] = [],
  containerImageOrigins: readonly string[] = allowedImageOrigins,
): Promise<ContainerResult> => {
  const { image, command, memoryLimitMb } = payload;
  const safeImageUrl = validateImageUrl(image, containerImageOrigins);
  const memoryLimit = resolveMemoryLimitMb(memoryLimitMb);
  const resolvedFiles = await resolveContainerFiles(payload, allowedFileSourceOrigins);

  console.log(`Starting container: ${image} with command: ${command.join(' ')}`);

  // 1. Prepare Filesystem
  const fds: any[] = [];
  const stdoutCapture = createBoundedOutputCapture();
  const stderrCapture = createBoundedOutputCapture();

  // Mock stdout/stderr streams
  const stdout = { write: stdoutCapture.write } as any;
  const stderr = { write: stderrCapture.write } as any;

  const rootFiles = new Map<string, any>();
  
  // Map inline and verified remote-reference files into the WASI filesystem.
  for (const [path, bytes] of resolvedFiles) {
    rootFiles.set(path, new File(bytes));
  }

  const rootDir = new PreopenDirectory("/", rootFiles);

  // 2. Initialize WASI
  const wasi = new WASI(command, [], [
    // stdin (empty)
    new File(new Uint8Array()),
    // stdout
    { write: stdout.write } as any,
    // stderr
    { write: stderr.write } as any,
    rootDir
  ]);

  // 3. Load and Instantiate WASM (through the shared egress guard: the image URL
  // is customer-supplied, so protocol/host/port/content-type/size are enforced).
  const response = await fetchGuarded({
    url: safeImageUrl,
    allowContentTypes: CONTAINER_IMAGE_CONTENT_TYPES,
    maxBytes: MAX_CONTAINER_IMAGE_BYTES,
  });
  if (!response.ok) {
    throw new Error(`Failed to download container image: ${safeImageUrl.toString()} (HTTP ${response.status})`);
  }
  const wasmBinary = response.bytes;

  // 3b. Enforce `memoryLimitMb` before instantiation: a WASI module exports its
  // own memory, so a module allowed to grow past the cap is rejected instead.
  const limits = assertWasmMemoryWithinLimit(wasmBinary, memoryLimit);
  console.log(
    `[flaxia-node] container: memory cap ${memoryLimit}MB (declared initial=${Math.round(limits.initialBytes / 1024 / 1024)}MB max=${limits.maximumBytes === null ? 'unbounded' : `${Math.round(limits.maximumBytes / 1024 / 1024)}MB`})`,
  );

  const { instance } = (await WebAssembly.instantiate(wasmBinary.slice().buffer, {
    wasi_snapshot_preview1: wasi.wasiImport
  })) as unknown as { instance: WebAssembly.Instance };

  // 4. Run
  try {
    const exitCode = wasi.start(instance as any);
    
    // 5. Collect Output Files (any new files in root)
    const outputFiles: Record<string, string> = {};
    // Note: In a real implementation, we would diff the filesystem or look for specific outputs
    // For now, we collect anything that was modified or added if possible.
    // (Simplified for Phase 1)

    return {
      files: outputFiles,
      stdout: stdoutCapture.text(),
      stderr: stderrCapture.text(),
      exitCode
    };
  } catch (err) {
    return {
      files: {},
      stdout: stdoutCapture.text(),
      stderr: stderrCapture.text(),
      exitCode: -1
    };
  }
};
