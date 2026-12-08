export type PlacementReason =
  | 'only-eligible-candidate'
  | 'warm-model'
  | 'warm-base-model'
  | 'measured-gpu'
  | 'known-capacity'
  | 'reported-load'
  | 'assignment-count'
  | 'stable-order';

/** Coordinator-side summary used to explain why one eligible node was picked. */
export interface PlacementCandidate {
  nodeId: string;
  /** Base model AND (for expert tasks) the requested adapter are resident. */
  warmModel: boolean;
  /** Base model is resident but the requested expert adapter is not. */
  warmBase: boolean;
  /** Fresh measured probe latency, or null when unavailable/expired. */
  gpuCompletionMs: number | null;
  /** Known memory capacity hint, or null when unknown. */
  capacityBytes: number | null;
  /** Fresh reported load in [0, 1], or null when unavailable. */
  cpuLoad: number | null;
  assignedCount: number;
  connectedAt: number;
  /** Node has not answered its first pong; its cache snapshot is only a hint. */
  needsHeartbeat?: boolean;
  /** Registration-time low-memory claim without a resident model to prove otherwise. */
  lowMemoryPenalty?: boolean;
}

export interface RankedPlacement {
  candidate: PlacementCandidate;
  reason: PlacementReason;
}

/**
 * Total order over eligible candidates: negative when `a` must be preferred
 * over `b`. The node id is the final tie-break, so the order is deterministic.
 */
export function comparePlacementCandidates(a: PlacementCandidate, b: PlacementCandidate): number {
  return (
    warmthTier(b) - warmthTier(a) ||
    Number(a.needsHeartbeat === true) - Number(b.needsHeartbeat === true) ||
    Number(a.lowMemoryPenalty === true) - Number(b.lowMemoryPenalty === true) ||
    (a.gpuCompletionMs ?? Number.POSITIVE_INFINITY) - (b.gpuCompletionMs ?? Number.POSITIVE_INFINITY) ||
    (b.capacityBytes ?? -1) - (a.capacityBytes ?? -1) ||
    a.assignedCount - b.assignedCount ||
    (a.cpuLoad ?? Number.POSITIVE_INFINITY) - (b.cpuLoad ?? Number.POSITIVE_INFINITY) ||
    a.connectedAt - b.connectedAt ||
    a.nodeId.localeCompare(b.nodeId)
  );
}

/**
 * Rank only eligible nodes. Node reports remain advisory: this function never
 * treats a claimed value as authorization or a hard memory guarantee.
 */
export function rankPlacementCandidates(candidates: PlacementCandidate[]): RankedPlacement[] {
  const ranked = [...candidates].sort(comparePlacementCandidates);

  return ranked.map((candidate, index) => ({
    candidate,
    reason: placementReason(candidate, ranked[index + 1]),
  }));
}

/**
 * Pick the winning candidate (with the same explanation as
 * `rankPlacementCandidates(candidates)[0]`) in one pass instead of sorting
 * every candidate for every task. Keeps the best and the runner-up.
 */
export function selectBestPlacementCandidate(candidates: PlacementCandidate[]): RankedPlacement | undefined {
  let best: PlacementCandidate | undefined;
  let runnerUp: PlacementCandidate | undefined;
  for (const candidate of candidates) {
    if (best === undefined || comparePlacementCandidates(candidate, best) < 0) {
      runnerUp = best;
      best = candidate;
    } else if (runnerUp === undefined || comparePlacementCandidates(candidate, runnerUp) < 0) {
      runnerUp = candidate;
    }
  }
  return best === undefined ? undefined : { candidate: best, reason: placementReason(best, runnerUp) };
}

/** A fully warm cache beats a resident base, which beats a cold node. */
function warmthTier(candidate: PlacementCandidate): 0 | 1 | 2 {
  if (candidate.warmModel) return 2;
  if (candidate.warmBase) return 1;
  return 0;
}

function placementReason(selected: PlacementCandidate, runnerUp?: PlacementCandidate): PlacementReason {
  if (!runnerUp) return 'only-eligible-candidate';
  const selectedTier = warmthTier(selected);
  const runnerUpTier = warmthTier(runnerUp);
  if (selectedTier !== runnerUpTier) return selectedTier === 2 ? 'warm-model' : 'warm-base-model';
  if (selected.gpuCompletionMs !== null && selected.gpuCompletionMs !== runnerUp.gpuCompletionMs) return 'measured-gpu';
  if (selected.capacityBytes !== null && selected.capacityBytes !== runnerUp.capacityBytes) return 'known-capacity';
  if (selected.assignedCount !== runnerUp.assignedCount) return 'assignment-count';
  if (selected.cpuLoad !== null && selected.cpuLoad !== runnerUp.cpuLoad) return 'reported-load';
  return 'stable-order';
}

export interface NodeReservation {
  taskId: string;
  generation: string;
  expiresAt: number;
}

/** An expired reservation never blocks a new allocation. */
export function reservationBlocksAllocation(reservation: NodeReservation | undefined, now: number): boolean {
  return !!reservation && Number.isFinite(reservation.expiresAt) && reservation.expiresAt > now;
}

/** A stale cleanup may release only the reservation generation it observed. */
export function reservationMatches(
  reservation: NodeReservation | undefined,
  taskId: string,
  generation?: string,
): boolean {
  return !!reservation && reservation.taskId === taskId &&
    (generation === undefined || reservation.generation === generation);
}
