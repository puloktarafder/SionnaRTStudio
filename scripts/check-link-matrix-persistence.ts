import { createSolveContextKey, enuPositionChanged } from '../src/lib/solveContext';
import type { BuildingFootprint, MaterialConfig, Receiver, SolverOptions, Transmitter } from '../src/types';

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, received ${String(actual)}`);
}
function assertNotEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual === expected) throw new Error(`${message}: values unexpectedly match`);
}

const buildings = [] as BuildingFootprint[];
const txs = [{
  id: 'tx-1', name: 'TX 1', latitude: 45, longitude: 19, height: 25,
  enu: { x: 10, y: 20, z: 0 }, powerDbm: 30, antennaArraySize: [8, 8],
  beamsteeringAzimuth: 90, beamsteeringElevation: 0,
}] as Transmitter[];
const rxs = [{
  id: 'rx-1', name: 'RX 1', latitude: 45.001, longitude: 19.001, height: 1.5,
  enu: { x: 80, y: 90, z: 0 }, antennaArraySize: [1, 1],
}] as Receiver[];
const solverOptions = {} as SolverOptions;
const materialConfigs = {} as Record<string, MaterialConfig>;

const base = createSolveContextKey({ buildings, txs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs });

// Selecting another solved TX/RX pair changes active IDs only. Active IDs are
// intentionally not accepted by the solve-context key, so cached matrix data
// remains valid.
const afterPairSelection = createSolveContextKey({ buildings, txs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs });
assertEqual(afterPairSelection, base, 'pair selection must not invalidate solved matrix inputs');

const movedTxs = txs.map((tx) => ({ ...tx, enu: { ...tx.enu, x: tx.enu.x + 2 } }));
const afterGeometryEdit = createSolveContextKey({ buildings, txs: movedTxs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs });
assertNotEqual(afterGeometryEdit, base, 'a real TX movement must invalidate solved matrix inputs');

assertEqual(enuPositionChanged({ x: 1, y: 2, z: 3 }, { x: 1.0002, y: 2, z: 3 }), false, 'sub-mm conversion noise must not count as a geometry edit');
assertEqual(enuPositionChanged({ x: 1, y: 2, z: 3 }, { x: 1.01, y: 2, z: 3 }), true, 'a centimetre-scale movement must count as a geometry edit');

// The scene is keyed by array identity: same array -> same key, a replaced
// scene -> new key, and a city-scale list must not be serialised per edit.
const city = Array.from({ length: 50_000 }, (_, i) => ({
  id: `osm_${i}`, points: [], enuPoints: [{ x: i, y: 0, z: 0 }, { x: i + 1, y: 0, z: 0 }, { x: i, y: 1, z: 0 }],
  height: 10, category: 'building', type: 'yes', material: 'itu_concrete',
})) as unknown as BuildingFootprint[];
const cityKey = createSolveContextKey({ buildings: city, txs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs });
assertEqual(createSolveContextKey({ buildings: city, txs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs }), cityKey, 'the same scene array must keep its key');
assertNotEqual(createSolveContextKey({ buildings: [...city], txs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs }), cityKey, 'a replaced scene must invalidate solved inputs');
assertNotEqual(createSolveContextKey({ buildings: city, txs: movedTxs, rxs, freqGhz: 3.5, maxDepth: 5, solverOptions, materialConfigs }), cityKey, 'a TX edit must still invalidate solved inputs in a city scene');
const started = performance.now();
for (let i = 0; i < 100; i++) {
  createSolveContextKey({ buildings: city, txs: movedTxs, rxs, freqGhz: 3.5 + i, maxDepth: 5, solverOptions, materialConfigs });
}
const perKeyMs = (performance.now() - started) / 100;
if (perKeyMs > 5) throw new Error(`solve-context key for a 50k-feature scene took ${perKeyMs.toFixed(1)} ms; it must not serialise the building list`);

console.log('Link matrix persistence checks passed.');
