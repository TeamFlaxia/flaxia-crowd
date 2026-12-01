/**
 * WebGPU Q8_0 matmul backend.
 *
 * Keeps the GGUF Q8_0 weights quantized on the device (packed i8 quads plus f32
 * block scales) and dequantizes inside the shader, so the 814 MB artifact is
 * not inflated to f16. Tensors larger than the storage-binding limit are split
 * into row chunks with their own buffers, uniform and bind group.
 *
 * Every entry point declines instead of throwing when the device cannot handle
 * a request; the Rust forward then uses its wasm SIMD kernel, which is also the
 * only path on browsers without WebGPU.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export const Q8_GEMM_WGSL = `
struct Dims {
  rows: u32,
  cols: u32,
  tokens: u32,
  row_base: u32,
  total_rows: u32,
  _p0: u32,
  _p1: u32,
  _p2: u32,
};

@group(0) @binding(0) var<uniform> dims: Dims;
@group(0) @binding(1) var<storage, read> wq: array<u32>;
@group(0) @binding(2) var<storage, read> ws: array<f32>;
@group(0) @binding(3) var<storage, read> act: array<f32>;
@group(0) @binding(4) var<storage, read_write> out: array<f32>;

const TN: u32 = 32u;
const BK: u32 = 32u;
const STRIDE: u32 = BK + 1u;

var<workgroup> aTile: array<f32, 32u * STRIDE>;
var<workgroup> wTile: array<f32, 32u * STRIDE>;

fn unpack(packed: u32, lane: u32) -> i32 {
  let byte = (packed >> (lane * 8u)) & 0xffu;
  return select(i32(byte) - 256, i32(byte), byte < 128u);
}

@compute @workgroup_size(256)
fn main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) tid: u32,
) {
  let row0 = wid.x * TN;
  let tok0 = wid.y * TN;
  let blocks = dims.cols / 32u;
  let quads = dims.cols / 4u;

  let token_local = tid / 8u;
  let row_group = tid % 8u;
  let token = tok0 + token_local;

  var acc: array<f32, 4>;
  for (var j = 0u; j < 4u; j = j + 1u) {
    acc[j] = 0.0;
  }

  for (var bb = 0u; bb < blocks; bb = bb + 1u) {
    let k0 = bb * BK;

    for (var n = 0u; n < 4u; n = n + 1u) {
      let idx = tid + n * 256u;
      let t = idx / BK;
      let k = idx % BK;
      let gt = tok0 + t;
      aTile[t * STRIDE + k] = select(0.0, act[gt * dims.cols + k0 + k], gt < dims.tokens);
    }

    for (var n = 0u; n < 4u; n = n + 1u) {
      let idx = tid + n * 256u;
      let r = idx / BK;
      let k = idx % BK;
      let gr = row0 + r;
      if (gr < dims.rows) {
        let packed = wq[gr * quads + k0 / 4u + k / 4u];
        wTile[r * STRIDE + k] = f32(unpack(packed, k % 4u)) * ws[gr * blocks + bb];
      } else {
        wTile[r * STRIDE + k] = 0.0;
      }
    }

    workgroupBarrier();
    for (var k = 0u; k < BK; k = k + 1u) {
      let a = aTile[token_local * STRIDE + k];
      for (var j = 0u; j < 4u; j = j + 1u) {
        acc[j] = acc[j] + a * wTile[(row_group * 4u + j) * STRIDE + k];
      }
    }
    workgroupBarrier();
  }

  for (var j = 0u; j < 4u; j = j + 1u) {
    let gr = row0 + row_group * 4u + j;
    if (gr < dims.rows && token < dims.tokens) {
      out[token * dims.total_rows + dims.row_base + gr] = acc[j];
    }
  }
}
`;

// Elementwise gated activation for the GPU-resident SwiGLU chain: silu(a) * b.
export const SILU_MUL_WGSL = `
struct Dims {
  n: u32,
  _p0: u32,
  _p1: u32,
  _p2: u32,
};

@group(0) @binding(0) var<uniform> dims: Dims;
@group(0) @binding(1) var<storage, read> a: array<f32>;
@group(0) @binding(2) var<storage, read> b: array<f32>;
@group(0) @binding(3) var<storage, read_write> out: array<f32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= dims.n) {
    return;
  }
  let x = a[i];
  out[i] = (x / (1.0 + exp(-x))) * b[i];
}
`;

// Numeric values from the WebGPU spec; the package's tsconfig does not pull in
// the DOM WebGPU type definitions.
const GPU_BUFFER_USAGE = {
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;
const GPU_MAP_READ = 0x0001;

const SCRATCH_BYTES = 16 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 48 * 1024 * 1024;

interface Chunk {
  n: number;
  base: number;
  wq: any;
  ws: any;
  dims: Uint32Array;
  dimsBuf: any;
  bind: any;
  generation: number;
  // The FFN chain binds its own GPU-resident handles, so its bind groups must
  // stay separate from the ones used by matmul/matmulGroup.
  ffnBind?: any;
  ffnSrc?: any;
  ffnDst?: any;
}

interface GpuHandle {
  buffer: any;
  cap: number;
}

interface TensorEntry {
  rows: number;
  cols: number;
  bytes: number;
  chunks: Chunk[];
}

function f16ToF32(bits: number): number {
  const s = (bits >> 15) & 1;
  const e = (bits >> 10) & 0x1f;
  const f = bits & 0x3ff;
  if (e === 0) return (s ? -1 : 1) * (f / 1024) * 2 ** -14;
  if (e === 0x1f) return f ? NaN : s ? -Infinity : Infinity;
  return (s ? -1 : 1) * (1 + f / 1024) * 2 ** (e - 15);
}

export class Q8WebGpuBackend {
  static async create(memory: WebAssembly.Memory, options: { chunkBytes?: number } = {}) {
    const gpu = (globalThis as any).navigator?.gpu;
    if (!gpu) return null;
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return null;
      const limits = adapter.limits;
      const device = await adapter.requestDevice({
        requiredLimits: {
          maxBufferSize: Math.max(
            Math.min(limits.maxBufferSize, 512 * 1024 * 1024),
            256 * 1024 * 1024,
          ),
          maxStorageBufferBindingSize: Math.max(
            Math.min(limits.maxStorageBufferBindingSize, 128 * 1024 * 1024),
            128 * 1024 * 1024,
          ),
        },
      });
      return new Q8WebGpuBackend(device, memory, options);
    } catch {
      return null;
    }
  }

  private tensors = new Map<string, TensorEntry>();
  private uploadedBytes = 0;
  private disabled = false;
  private matmuls = 0;
  private resident = new Map<number, { buffer: any; cap: number }>();
  private nextHandle = 1;
  private chunkBytes: number;
  private pipeline: any;
  private layout: any;
  private actBuf: any;
  private outBuf: any;
  private readBuf: any;
  private generation = 0;
  private handles = new Map<number, GpuHandle>();
  private siluPipeline: any;
  private siluDims = new Uint32Array(4);
  private siluDimsBuf: any;

  private constructor(
    private device: any,
    private memory: WebAssembly.Memory,
    options: { chunkBytes?: number },
  ) {
    this.chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    const module = device.createShaderModule({ code: Q8_GEMM_WGSL });
    this.pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    this.layout = this.pipeline.getBindGroupLayout(0);
    this.actBuf = device.createBuffer({
      size: SCRATCH_BYTES,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.outBuf = device.createBuffer({
      size: SCRATCH_BYTES,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.readBuf = device.createBuffer({
      size: SCRATCH_BYTES,
      usage: GPU_BUFFER_USAGE.COPY_DST | GPU_MAP_READ,
    });
    const siluModule = device.createShaderModule({ code: SILU_MUL_WGSL });
    this.siluPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: siluModule, entryPoint: 'main' },
    });
    this.siluDimsBuf = device.createBuffer({
      size: 16,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
  }

  get uploaded(): number {
    return this.uploadedBytes;
  }

  get calls(): number {
    return this.matmuls;
  }

  private bytesAt(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.memory.buffer, ptr, len);
  }

  private f32At(ptr: number, len: number): Float32Array {
    return new Float32Array(this.memory.buffer, ptr, len);
  }

  private ensureTensor(
    key: string,
    wPtr: number,
    wBytes: number,
    rows: number,
    cols: number,
  ): TensorEntry | null {
    const hit = this.tensors.get(key);
    if (hit && hit.rows === rows && hit.cols === cols && hit.bytes === wBytes) return hit;
    if (this.uploadedBytes + wBytes > 1536 * 1024 * 1024) return null;
    const src = this.bytesAt(wPtr, wBytes);
    const blocks = cols / 32;
    const quads = cols / 4;
    const rowBytes = blocks * 34;
    const packedRowBytes = quads * 4 + blocks * 4;
    let rowsPerChunk = Math.floor(this.chunkBytes / Math.max(1, packedRowBytes));
    rowsPerChunk = Math.max(32, rowsPerChunk - (rowsPerChunk % 32));
    const chunks: Chunk[] = [];
    for (let base = 0; base < rows; base += rowsPerChunk) {
      const n = Math.min(rowsPerChunk, rows - base);
      const wq = new Uint32Array(n * quads);
      const ws = new Float32Array(n * blocks);
      const off = base * rowBytes;
      for (let r = 0; r < n; r += 1) {
        const rowOff = off + r * rowBytes;
        for (let b = 0; b < blocks; b += 1) {
          const p = rowOff + b * 34;
          ws[r * blocks + b] = f16ToF32(src[p] | (src[p + 1] << 8));
          const q = r * quads + b * 8;
          for (let j = 0; j < 8; j += 1) {
            const pj = p + 2 + j * 4;
            wq[q + j] =
              (src[pj] | (src[pj + 1] << 8) | (src[pj + 2] << 16) | (src[pj + 3] << 24)) >>> 0;
          }
        }
      }
      const wqBuf = this.device.createBuffer({
        size: Math.max(16, wq.byteLength),
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.device.queue.writeBuffer(wqBuf, 0, wq);
      const wsBuf = this.device.createBuffer({
        size: Math.max(16, ws.byteLength),
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.device.queue.writeBuffer(wsBuf, 0, ws);
      const dims = new Uint32Array([n, cols, 0, base, rows, 0, 0, 0]);
      const dimsBuf = this.device.createBuffer({
        size: 32,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      chunks.push({ n, base, wq: wqBuf, ws: wsBuf, dims, dimsBuf, bind: null, generation: -1 });
    }
    const entry = { rows, cols, bytes: wBytes, chunks };
    this.tensors.set(key, entry);
    this.uploadedBytes += wBytes;
    return entry;
  }

  /** GPU-resident scratch buffer, grown on demand and shared across calls. */
  private handle(id: number, bytes: number): any {
    let h = this.handles.get(id);
    if (!h) {
      h = { buffer: null, cap: 0 };
      this.handles.set(id, h);
    }
    if (!h.buffer || h.cap < bytes) {
      h.buffer?.destroy();
      h.buffer = this.device.createBuffer({
        size: Math.max(16, bytes),
        usage:
          GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
      });
      h.cap = bytes;
      for (const t of this.tensors.values()) {
        for (const c of t.chunks) {
          c.ffnBind = null;
          c.ffnSrc = undefined;
          c.ffnDst = undefined;
        }
      }
    }
    return h.buffer;
  }

  /**
   * One SwiGLU FFN block on the GPU: upload the activations once, dispatch
   * gate/up, apply silu(gate) * up in a WGSL kernel, dispatch down, and copy
   * back only the down result. `items` is
   * `[[key, wPtr, wBytes, rows, cols], ...]` for gate, up and down.
   */
  ffnChain = async (
    items: Array<[string, number, number, number, number]>,
    actPtr: number,
    tokens: number,
    outPtr: number,
    outBytes: number,
  ): Promise<boolean> => {
    if (this.disabled || items.length !== 3) return false;
    const cols = items[0][4];
    const actBytes = tokens * cols * 4;
    if (actBytes > SCRATCH_BYTES || outBytes > SCRATCH_BYTES) return false;
    try {
      const tensors: TensorEntry[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const [key, wPtr, wBytes, rows, c] = items[i];
        // `down` consumes the silu buffer, so its columns must match the
        // gate's rows rather than the block input width.
        if (i < 2 ? c !== cols : c !== items[0][3]) return false;
        const tensor = this.ensureTensor(key, wPtr, wBytes, rows, c);
        if (!tensor) return false;
        tensors.push(tensor);
      }
      const input = this.handle(1, actBytes);
      const gate = this.handle(2, tokens * tensors[0].rows * 4);
      const up = this.handle(3, tokens * tensors[1].rows * 4);
      const act = this.handle(4, tokens * tensors[0].rows * 4);
      const down = this.handle(5, tokens * tensors[2].rows * 4);
      this.device.queue.writeBuffer(input, 0, this.f32At(actPtr, tokens * cols));
      const encoder = this.device.createCommandEncoder();
      const dispatchMatmul = (t: TensorEntry, srcBuf: any, dstBuf: any) => {
        for (const chunk of t.chunks) {
          if (chunk.dims[2] !== tokens) {
            chunk.dims[2] = tokens;
            this.device.queue.writeBuffer(chunk.dimsBuf, 0, chunk.dims);
            chunk.bind = null;
            chunk.ffnBind = null;
          }
          if (!chunk.ffnBind || chunk.ffnSrc !== srcBuf || chunk.ffnDst !== dstBuf) {
            chunk.ffnBind = this.device.createBindGroup({
              layout: this.layout,
              entries: [
                { binding: 0, resource: { buffer: chunk.dimsBuf } },
                { binding: 1, resource: { buffer: chunk.wq } },
                { binding: 2, resource: { buffer: chunk.ws } },
                { binding: 3, resource: { buffer: srcBuf } },
                { binding: 4, resource: { buffer: dstBuf } },
              ],
            });
            chunk.ffnSrc = srcBuf;
            chunk.ffnDst = dstBuf;
          }
          const pass = encoder.beginComputePass();
          pass.setPipeline(this.pipeline);
          pass.setBindGroup(0, chunk.ffnBind);
          pass.dispatchWorkgroups(Math.ceil(chunk.n / 32), Math.ceil(tokens / 32), 1);
          pass.end();
        }
      };
      dispatchMatmul(tensors[0], input, gate);
      dispatchMatmul(tensors[1], input, up);
      const n = tokens * tensors[0].rows;
      this.siluDims[0] = n;
      this.device.queue.writeBuffer(this.siluDimsBuf, 0, this.siluDims);
      const siluBind = this.device.createBindGroup({
        layout: this.siluPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.siluDimsBuf } },
          { binding: 1, resource: { buffer: gate } },
          { binding: 2, resource: { buffer: up } },
          { binding: 3, resource: { buffer: act } },
        ],
      });
      const sp = encoder.beginComputePass();
      sp.setPipeline(this.siluPipeline);
      sp.setBindGroup(0, siluBind);
      sp.dispatchWorkgroups(Math.ceil(n / 256), 1, 1);
      sp.end();
      dispatchMatmul(tensors[2], act, down);
      encoder.copyBufferToBuffer(down, 0, this.readBuf, 0, outBytes);
      this.device.queue.submit([encoder.finish()]);
      await this.readBuf.mapAsync(GPU_MAP_READ, 0, outBytes);
      const view = new Float32Array(this.readBuf.getMappedRange(0, outBytes)).slice();
      this.readBuf.unmap();
      this.f32At(outPtr, outBytes / 4).set(view);
      this.matmuls += 1;
      return true;
    } catch {
      // A validation error in the chain must not disable the individual
      // matmuls: the caller already has a per-call wasm fallback.
      return false;
    }
  };

  /**
   * Several projections of one activation matrix in a single submit and one
   * readback. `items` is `[[key, wPtr, wBytes, rows, cols, outPtr], ...]`.
   * Returns false when the group cannot run, so the caller falls back per
   * tensor.
   */
  matmulGroup = async (
    items: Array<[string, number, number, number, number, number]>,
    actPtr: number,
    _actLen: number,
    tokens: number,
  ): Promise<boolean> => {
    if (this.disabled || items.length === 0) return false;
    const cols = items[0][4];
    if (tokens * cols * 4 > SCRATCH_BYTES) return false;
    try {
      let total = 0;
      const plan: Array<{ tensor: any; outPtr: number; rows: number; bytes: number; offset: number }> = [];
      for (const [key, wPtr, wBytes, rows, c, outPtr] of items) {
        if (c !== cols) return false;
        const tensor = this.ensureTensor(key, wPtr, wBytes, rows, c);
        if (!tensor) return false;
        const bytes = tokens * rows * 4;
        const entry = tensor as unknown as { outBuf?: any; outCap?: number };
        if (!entry.outBuf || (entry.outCap ?? 0) < bytes) {
          entry.outBuf = this.device.createBuffer({
            size: bytes,
            usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
          });
          entry.outCap = bytes;
          for (const chunk of tensor.chunks) chunk.bind = null;
        }
        plan.push({ tensor, outPtr, rows, bytes, offset: total });
        total += bytes;
      }
      if (total > SCRATCH_BYTES) return false;
      this.device.queue.writeBuffer(this.actBuf, 0, this.f32At(actPtr, tokens * cols));
      const encoder = this.device.createCommandEncoder();
      for (const item of plan) {
        for (const chunk of item.tensor.chunks) {
          if (chunk.dims[2] !== tokens) {
            chunk.dims[2] = tokens;
            this.device.queue.writeBuffer(chunk.dimsBuf, 0, chunk.dims);
            chunk.bind = null;
          }
          if (!chunk.bind) {
            chunk.generation = this.generation;
            chunk.bind = this.device.createBindGroup({
              layout: this.layout,
              entries: [
                { binding: 0, resource: { buffer: chunk.dimsBuf } },
                { binding: 1, resource: { buffer: chunk.wq } },
                { binding: 2, resource: { buffer: chunk.ws } },
                { binding: 3, resource: { buffer: this.actBuf } },
                { binding: 4, resource: { buffer: (item.tensor as any).outBuf } },
              ],
            });
          }
          const pass = encoder.beginComputePass();
          pass.setPipeline(this.pipeline);
          pass.setBindGroup(0, chunk.bind);
          pass.dispatchWorkgroups(Math.ceil(chunk.n / 32), Math.ceil(tokens / 32), 1);
          pass.end();
        }
      }
      for (const item of plan) {
        encoder.copyBufferToBuffer((item.tensor as any).outBuf, 0, this.readBuf, item.offset, item.bytes);
      }
      this.device.queue.submit([encoder.finish()]);
      await this.readBuf.mapAsync(GPU_MAP_READ, 0, total);
      const mapped = new Uint8Array(this.readBuf.getMappedRange(0, total));
      for (const item of plan) {
        const src = new Float32Array(mapped.buffer, mapped.byteOffset + item.offset, tokens * item.rows);
        this.f32At(item.outPtr, tokens * item.rows).set(src);
      }
      this.readBuf.unmap();
      this.matmuls += 1;
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  };

  /**
   * Called from the Rust forward pass. Resolves to true when the GPU produced
   * the result, false when the caller must use the wasm kernel.
   */
  matmul = async (
    key: string,
    wPtr: number,
    wBytes: number,
    rows: number,
    cols: number,
    actPtr: number,
    tokens: number,
    outPtr: number,
  ): Promise<boolean> => {
    if (this.disabled) return false;
    if (cols % 32 !== 0 || rows === 0 || tokens === 0) return false;
    const actBytes = tokens * cols * 4;
    const outBytes = tokens * rows * 4;
    if (actBytes > SCRATCH_BYTES || outBytes > SCRATCH_BYTES) return false;
    let tensor: TensorEntry | null;
    try {
      tensor = this.ensureTensor(key, wPtr, wBytes, rows, cols);
    } catch {
      return false;
    }
    if (!tensor) return false;
    try {
      this.device.queue.writeBuffer(this.actBuf, 0, this.f32At(actPtr, tokens * cols));
      const encoder = this.device.createCommandEncoder();
      for (const chunk of tensor.chunks) {
        if (chunk.dims[2] !== tokens) {
          chunk.dims[2] = tokens;
          this.device.queue.writeBuffer(chunk.dimsBuf, 0, chunk.dims);
          chunk.bind = null;
        }
        if (chunk.generation !== this.generation) chunk.bind = null;
        if (!chunk.bind) {
          chunk.generation = this.generation;
          chunk.bind = this.device.createBindGroup({
            layout: this.layout,
            entries: [
              { binding: 0, resource: { buffer: chunk.dimsBuf } },
              { binding: 1, resource: { buffer: chunk.wq } },
              { binding: 2, resource: { buffer: chunk.ws } },
              { binding: 3, resource: { buffer: this.actBuf } },
              { binding: 4, resource: { buffer: this.outBuf } },
            ],
          });
        }
        const pass = encoder.beginComputePass();
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, chunk.bind);
        pass.dispatchWorkgroups(Math.ceil(chunk.n / 32), Math.ceil(tokens / 32), 1);
        pass.end();
      }
      encoder.copyBufferToBuffer(this.outBuf, 0, this.readBuf, 0, outBytes);
      this.device.queue.submit([encoder.finish()]);
      await this.readBuf.mapAsync(GPU_MAP_READ, 0, outBytes);
      const view = new Float32Array(this.readBuf.getMappedRange(0, outBytes)).slice();
      this.readBuf.unmap();
      this.f32At(outPtr, tokens * rows).set(view);
      this.matmuls += 1;
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  };

  // ---------- T1: GPU-resident activations (no per-layer readback) ----------

  /** Create a GPU buffer handle of at least `bytes`; returns an id. */
  handleNew(bytes: number): number {
    const id = this.nextHandle++;
    const buffer = this.device.createBuffer({
      size: Math.max(16, bytes),
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.resident.set(id, { buffer, cap: bytes });
    return id;
  }

  handleRelease(id: number): void {
    const h = this.resident.get(id);
    h?.buffer.destroy();
    this.resident.delete(id);
  }

  /** Copy wasm memory into a GPU-resident handle (no wait). */
  uploadHandle(srcPtr: number, bytes: number, id: number): boolean {
    const h = this.resident.get(id);
    if (!h) return false;
    try {
      this.device.queue.writeBuffer(h.buffer, 0, this.bytesAt(srcPtr, bytes));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * `matmul` that writes into a GPU-resident handle instead of reading back.
   * No wait; the caller chains further dispatches and calls `readHandle` once.
   */
  matmulInto(
    key: string,
    wPtr: number,
    wBytes: number,
    rows: number,
    cols: number,
    srcId: number,
    tokens: number,
    dstId: number,
    totalRows?: number,
    rowBase?: number,
    dstOffsetBytes?: number,
  ): boolean {
    if (this.disabled || cols % 32 !== 0) return false;
    const src = this.resident.get(srcId);
    const dst = this.resident.get(dstId);
    if (!src || !dst) return false;
    try {
      const tensor = this.ensureTensor(key, wPtr, wBytes, rows, cols);
      if (!tensor) return false;
      const total = totalRows ?? rows;
      const base = rowBase ?? 0;
      const encoder = this.device.createCommandEncoder();
      for (const chunk of tensor.chunks) {
        if (chunk.dims[2] !== tokens) {
          chunk.dims[2] = tokens;
          this.device.queue.writeBuffer(chunk.dimsBuf, 0, chunk.dims);
          chunk.bind = null;
        }
        chunk.dims[3] = base + chunk.base;
        chunk.dims[4] = total;
        this.device.queue.writeBuffer(chunk.dimsBuf, 0, chunk.dims);
        chunk.bind = null;
        const pass = encoder.beginComputePass();
        pass.setPipeline(this.pipeline);
        const bind = this.device.createBindGroup({
          layout: this.layout,
          entries: [
            { binding: 0, resource: { buffer: chunk.dimsBuf } },
            { binding: 1, resource: { buffer: chunk.wq } },
            { binding: 2, resource: { buffer: chunk.ws } },
            { binding: 3, resource: { buffer: src.buffer } },
            { binding: 4, resource: { buffer: dst.buffer } },
          ],
        });
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(Math.ceil(chunk.n / 32), Math.ceil(tokens / 32), 1);
        pass.end();
      }
      // note: output writes are offset via `dims.row_base`; callers bind dstOffsetBytes
      this.device.queue.submit([encoder.finish()]);
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  /** Read a GPU-resident handle back into wasm memory (one wait). */
  async readHandle(id: number, bytes: number, dstPtr: number, offsetBytes = 0): Promise<boolean> {
    const h = this.resident.get(id);
    if (!h) return false;
    try {
      const enc = this.device.createCommandEncoder();
      enc.copyBufferToBuffer(h.buffer, offsetBytes, this.readBuf, 0, bytes);
      this.device.queue.submit([enc.finish()]);
      await this.readBuf.mapAsync(GPU_MAP_READ, 0, bytes);
      const view = new Float32Array(this.readBuf.getMappedRange(0, bytes)).slice();
      this.readBuf.unmap();
      this.f32At(dstPtr, bytes / 4).set(view);
      return true;
    } catch {
      return false;
    }
  }
}
