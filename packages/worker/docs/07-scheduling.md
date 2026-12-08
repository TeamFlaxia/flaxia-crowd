# Inference scheduling and reservation leases

The Coordinator filters candidates by live connection, workload capability, task routing constraints, and device requirements before ranking them. The current ranking order is:

1. A ready executable cache entry or warm model range matching the requested model id.
2. Fresh measured GPU probe completion time (lower is better); missing or expired measurements stay unknown.
3. Known measured WASM memory capacity (higher is better). No WebGPU buffer limit is used as a capacity signal.
4. Prior assignment count, then a fresh CPU load hint, connection age, and node id for stable ties.

`TaskRecord.placementReason` exposes the first ranking signal that separated the selected node from its runner-up. It is a compact operator/debugging hint and intentionally omits raw node telemetry. All resource and cache reports are self-reported hints; they do not prove identity, memory availability, model correctness, or tenant authorization. A task remains queued until an eligible node appears or the existing queue TTL expires.

Each assigned node now holds a reservation lease containing the task id, the delivery attempt generation, and the task deadline. The same Durable Object serializes allocation; a live lease also prevents a stale idle index entry from allocating that node twice. Completion, retry, and cancellation/failure release only the matching task and generation. Expired leases are reconciled by the alarm and active attempts from a superseded generation cannot settle the task.

The scheduler reserves one task per node today. It does not claim a hard byte-level memory reservation because browsers do not expose free VRAM; low-memory filtering, probe hints, and runtime retry remain the safeguards until a backend reports a dependable allocation budget.

## Scheduling pass cost

One pass loads the pending queue and the idle node pool with batched storage
reads (task bodies in bounded batches, so peak memory stays flat) and keeps
only a small projection per task. Idle nodes are grouped by workload
capability, their task-independent snapshot (live socket, cache freshness,
measured GPU/CPU hints) is computed once per node, and the winner is selected
with a linear scan that uses the same total order as the full ranking. The cost
is `O(tasks + nodes + tasks × eligible-nodes)` instead of
`O(tasks × nodes log nodes)` with one storage round-trip per node and two per
task.
