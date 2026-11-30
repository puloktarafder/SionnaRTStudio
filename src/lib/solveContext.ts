import type { BuildingFootprint, MaterialConfig, Receiver, SolverOptions, Transmitter } from '../types';

/**
 * Inputs that determine whether cached ray-tracing results are still valid.
 * Active TX/RX selection is intentionally excluded: selecting a solved pair
 * must not invalidate the all-pairs matrix.
 */
export interface SolveContextInputs {
  buildings: BuildingFootprint[];
  txs: Transmitter[];
  rxs: Receiver[];
  freqGhz: number;
  maxDepth: number;
  solverOptions: SolverOptions;
  materialConfigs: Record<string, MaterialConfig>;
}

// The building list is identified by array identity, not serialised content.
// App replaces the array only when the scene really changes (OSM fetch/import,
// project import, reset), and serialising a city-scale list (tens of MB) on
// every TX/RX/solver edit froze the UI for hundreds of milliseconds per slider
// step. Everything else stays content-compared, as before.
const sceneTokens = new WeakMap<BuildingFootprint[], number>();
let nextSceneToken = 1;

function sceneToken(buildings: BuildingFootprint[]): number {
  let token = sceneTokens.get(buildings);
  if (token === undefined) {
    token = nextSceneToken++;
    sceneTokens.set(buildings, token);
  }
  return token;
}

export function createSolveContextKey(input: SolveContextInputs): string {
  return JSON.stringify({
    scene: sceneToken(input.buildings),
    txs: input.txs,
    rxs: input.rxs,
    freqGhz: input.freqGhz,
    maxDepth: input.maxDepth,
    solverOptions: input.solverOptions,
    materialConfigs: input.materialConfigs,
  });
}

/** Prevent sub-millimetre WGS84/ENU round-trip noise from creating a new solve context. */
export function enuPositionChanged(
  current: { x: number; y: number; z: number },
  next: { x: number; y: number; z: number },
  toleranceM = 0.001,
): boolean {
  return (
    Math.abs(current.x - next.x) > toleranceM ||
    Math.abs(current.y - next.y) > toleranceM ||
    Math.abs(current.z - next.z) > toleranceM
  );
}
