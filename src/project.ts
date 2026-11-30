// Modified in the alexandarM/SionnaRTStudio fork of puloktarafder/SionnaRTStudio.
// Upstream: https://github.com/puloktarafder/SionnaRTStudio

import { HandoverConfig } from './api';
import { ColormapName } from './lib/colormaps';
import {
  BuildingFootprint,
  CoverageMetric,
  GeoAnchor,
  MaterialConfig,
  MobilityCombineMode,
  Receiver,
  SolverOptions,
  TrajectoryPoint,
  Transmitter,
} from './types';

export const PROJECT_SCHEMA_VERSION = 1;
export const PROJECT_STORAGE_KEY = 'sionna-rt-studio.project.v1';

export type StudioNavTab = '3d_scene' | 'scene_import' | 'geography' | 'analysis' | 'field_validation' | 'experiments' | 'export';
export type StudioMode = 'link' | 'heatmap' | 'playback';

export interface StudioProjectState {
  scene: {
    anchor: GeoAnchor;
    buildings: BuildingFootprint[];
    /** Optional (older projects lack it): factor applied to estimated building heights. */
    estimatedHeightScale?: number;
  };
  devices: {
    transmitters: Transmitter[];
    receivers: Receiver[];
    activeTxId: string;
    activeRxId: string;
  };
  solver: {
    carrierFrequencyGhz: number;
    maxDepth: number;
    options: SolverOptions;
    materialConfigs: Record<string, MaterialConfig>;
  };
  coverage: {
    metric: CoverageMetric;
    bandwidthMhz: number;
    noiseFigureDb: number;
    heightM: number;
    gridStepM: number;
    samplesPerTx: number;
    /** Optional (older projects lack it): outdoor-only coverage statistics. */
    excludeBuildingInteriors?: boolean;
    seed: number;
  };
  mobility: {
    trajectoryPoints: TrajectoryPoint[];
    combineMode: MobilityCombineMode;
    handover: HandoverConfig;
    speedKmh: number;
    intervalMs: number;
  };
  display: {
    activeNavTab: StudioNavTab;
    activeMode: StudioMode;
    showOutlines: boolean;
    showRaysOnHeatmap: boolean;
    radioMapColormap: ColormapName;
    radioMapAutoRange: boolean;
    radioMapVmin: number;
    radioMapVmax: number;
  };
}

export interface StudioProjectDocument {
  format: 'SionnaRTStudio Project';
  schemaVersion: typeof PROJECT_SCHEMA_VERSION;
  savedAtUtc: string;
  state: StudioProjectState;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isVector = (value: unknown): boolean =>
  isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y) && isFiniteNumber(value.z);

const isAnchor = (value: unknown): value is GeoAnchor =>
  isRecord(value) && isFiniteNumber(value.latitude) && isFiniteNumber(value.longitude);

const isArraySize = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((entry) => Number.isInteger(entry) && (entry as number) > 0);

const isTransmitter = (value: unknown): value is Transmitter =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  isFiniteNumber(value.latitude) &&
  isFiniteNumber(value.longitude) &&
  isFiniteNumber(value.height) &&
  isVector(value.enu) &&
  isFiniteNumber(value.powerDbm) &&
  isArraySize(value.antennaArraySize) &&
  isFiniteNumber(value.beamsteeringAzimuth) &&
  isFiniteNumber(value.beamsteeringElevation);

const isReceiver = (value: unknown): value is Receiver =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  isFiniteNumber(value.latitude) &&
  isFiniteNumber(value.longitude) &&
  isFiniteNumber(value.height) &&
  isVector(value.enu) &&
  isArraySize(value.antennaArraySize);

const isBuilding = (value: unknown): value is BuildingFootprint =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  (value.name === undefined || typeof value.name === 'string') &&
  Array.isArray(value.points) &&
  value.points.every((point) =>
    isRecord(point) && isFiniteNumber(point.lat) && isFiniteNumber(point.lon),
  ) &&
  Array.isArray(value.enuPoints) &&
  value.enuPoints.every(isVector) &&
  isFiniteNumber(value.height) &&
  ['building', 'infrastructure', 'terrain', 'water'].includes(String(value.category)) &&
  typeof value.type === 'string' &&
  typeof value.material === 'string';

const isTrajectoryPoint = (value: unknown): value is TrajectoryPoint =>
  isRecord(value) &&
  isFiniteNumber(value.lat) &&
  isFiniteNumber(value.lon) &&
  isVector(value.enu) &&
  (value.coordinateFrame === undefined || value.coordinateFrame === 'outdoor_enu' || value.coordinateFrame === 'indoor_scene_local');

const isSolverOptions = (value: unknown): value is SolverOptions => {
  if (!isRecord(value)) return false;
  const booleanKeys = [
    'los',
    'specularReflection',
    'diffuseReflection',
    'refraction',
    'diffraction',
    'edgeDiffraction',
  ];
  return booleanKeys.every((key) => typeof value[key] === 'boolean') &&
    ['iso', 'dipole', 'hw_dipole', 'tr38901'].includes(String(value.txPattern)) &&
    ['iso', 'dipole', 'hw_dipole', 'tr38901'].includes(String(value.rxPattern)) &&
    ['V', 'H', 'VH', 'cross'].includes(String(value.txPolarization)) &&
    ['V', 'H', 'VH', 'cross'].includes(String(value.rxPolarization)) &&
    isFiniteNumber(value.pathSamplesPerSource) &&
    isFiniteNumber(value.pathSeed);
};

const isMaterialConfig = (value: unknown): value is MaterialConfig =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  isFiniteNumber(value.scatteringCoefficient) &&
  isFiniteNumber(value.xpdCoefficient) &&
  ['none', 'lambertian', 'directive', 'backscattering'].includes(String(value.scatteringPattern)) &&
  (value.relativePermittivity == null || isFiniteNumber(value.relativePermittivity)) &&
  (value.conductivity == null || isFiniteNumber(value.conductivity)) &&
  (value.thickness == null || isFiniteNumber(value.thickness));

const isProjectState = (value: unknown): value is StudioProjectState => {
  if (!isRecord(value)) return false;
  const { scene, devices, solver, coverage, mobility, display } = value;
  if (
    !isRecord(scene) ||
    !isRecord(devices) ||
    !isRecord(solver) ||
    !isRecord(coverage) ||
    !isRecord(mobility) ||
    !isRecord(display)
  ) return false;

  const transmitters = devices.transmitters;
  const receivers = devices.receivers;
  const materialConfigs = solver.materialConfigs;

  return isAnchor(scene.anchor) &&
    Array.isArray(scene.buildings) &&
    scene.buildings.every(isBuilding) &&
    Array.isArray(transmitters) &&
    transmitters.length > 0 &&
    transmitters.every(isTransmitter) &&
    Array.isArray(receivers) &&
    receivers.length > 0 &&
    receivers.every(isReceiver) &&
    typeof devices.activeTxId === 'string' &&
    transmitters.some((tx) => tx.id === devices.activeTxId) &&
    typeof devices.activeRxId === 'string' &&
    receivers.some((rx) => rx.id === devices.activeRxId) &&
    isFiniteNumber(solver.carrierFrequencyGhz) &&
    isFiniteNumber(solver.maxDepth) &&
    isSolverOptions(solver.options) &&
    isRecord(materialConfigs) &&
    Object.values(materialConfigs).every(isMaterialConfig) &&
    ['power', 'sinr'].includes(String(coverage.metric)) &&
    isFiniteNumber(coverage.bandwidthMhz) &&
    isFiniteNumber(coverage.noiseFigureDb) &&
    isFiniteNumber(coverage.heightM) &&
    isFiniteNumber(coverage.gridStepM) &&
    isFiniteNumber(coverage.samplesPerTx) &&
    isFiniteNumber(coverage.seed) &&
    Array.isArray(mobility.trajectoryPoints) &&
    mobility.trajectoryPoints.every(isTrajectoryPoint) &&
    ['best_server', 'sum'].includes(String(mobility.combineMode)) &&
    isRecord(mobility.handover) &&
    isFiniteNumber(mobility.handover.hysteresisDb) &&
    isFiniteNumber(mobility.handover.timeToTriggerMs) &&
    isFiniteNumber(mobility.speedKmh) &&
    isFiniteNumber(mobility.intervalMs) &&
    ['3d_scene', 'scene_import', 'geography', 'analysis', 'field_validation', 'experiments', 'export'].includes(String(display.activeNavTab)) &&
    ['link', 'heatmap', 'playback'].includes(String(display.activeMode)) &&
    typeof display.showOutlines === 'boolean' &&
    typeof display.showRaysOnHeatmap === 'boolean' &&
    ['viridis', 'plasma', 'inferno', 'turbo'].includes(String(display.radioMapColormap)) &&
    typeof display.radioMapAutoRange === 'boolean' &&
    isFiniteNumber(display.radioMapVmin) &&
    isFiniteNumber(display.radioMapVmax);
};

export function createProjectDocument(state: StudioProjectState): StudioProjectDocument {
  return {
    format: 'SionnaRTStudio Project',
    schemaVersion: PROJECT_SCHEMA_VERSION,
    savedAtUtc: new Date().toISOString(),
    state,
  };
}

export function parseProjectDocument(value: string | unknown): StudioProjectDocument {
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  if (!isRecord(parsed) || parsed.format !== 'SionnaRTStudio Project') {
    throw new Error('This is not a SionnaRTStudio project file.');
  }
  if (parsed.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw new Error(`Unsupported project schema version: ${String(parsed.schemaVersion)}.`);
  }
  if (typeof parsed.savedAtUtc !== 'string' || !isProjectState(parsed.state)) {
    throw new Error('The project file is incomplete or contains invalid settings.');
  }
  return parsed as unknown as StudioProjectDocument;
}

// ── Autosave storage ────────────────────────────────────────────────────────
// localStorage holds ~5–10 MB per origin, which a city-scale building list
// exceeds on its own. The autosave therefore lives in IndexedDB as two
// records: the small settings document (rewritten on every change) and the
// building list (rewritten only when the scene itself changes, so moving a
// transmitter does not re-serialise tens of MB). Both are written in one
// transaction. localStorage stays as a fallback when IndexedDB is unavailable,
// and a legacy localStorage autosave is migrated on first load.
//
// IndexedDB is asynchronous while App seeds its state synchronously, so
// main.tsx awaits preloadAutosavedProject() before App is imported.

const AUTOSAVE_DB_NAME = 'sionna-rt-studio';
const AUTOSAVE_DB_VERSION = 1;
const AUTOSAVE_STORE = 'autosave';
const SETTINGS_KEY = 'project-settings';
const BUILDINGS_KEY = 'project-buildings';
const PRELOAD_TIMEOUT_MS = 5_000;

let preloadDone = false;
let preloadedDocument: StudioProjectDocument | null = null;
let indexedDbUsable = typeof indexedDB !== 'undefined';
/** Building array reference last persisted, to skip unchanged scene writes. */
let lastSavedBuildings: BuildingFootprint[] | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

function openAutosaveDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(AUTOSAVE_DB_NAME, AUTOSAVE_DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(AUTOSAVE_STORE)) {
          request.result.createObjectStore(AUTOSAVE_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Could not open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

function readLegacyAutosave(): StudioProjectDocument | null {
  try {
    const saved = window.localStorage.getItem(PROJECT_STORAGE_KEY);
    return saved ? parseProjectDocument(saved) : null;
  } catch (error) {
    console.warn('Could not restore the autosaved SionnaRTStudio project.', error);
    return null;
  }
}

async function readIndexedDbAutosave(db: IDBDatabase): Promise<StudioProjectDocument | null> {
  const tx = db.transaction(AUTOSAVE_STORE, 'readonly');
  const store = tx.objectStore(AUTOSAVE_STORE);
  const [settingsText, buildingsText] = await Promise.all([
    requestResult(store.get(SETTINGS_KEY) as IDBRequest<string | undefined>),
    requestResult(store.get(BUILDINGS_KEY) as IDBRequest<string | undefined>),
  ]);
  if (typeof settingsText !== 'string' || typeof buildingsText !== 'string') return null;
  const settings = JSON.parse(settingsText);
  if (isRecord(settings) && isRecord(settings.state) && isRecord(settings.state.scene)) {
    settings.state.scene.buildings = JSON.parse(buildingsText);
  }
  return parseProjectDocument(settings);
}

/**
 * Load the autosave before App mounts. Never rejects: on any IndexedDB problem
 * (unsupported, blocked, corrupt record, timeout) it falls back to the legacy
 * localStorage copy.
 */
export async function preloadAutosavedProject(): Promise<void> {
  if (preloadDone) return;
  let document: StudioProjectDocument | null = null;
  let fromIndexedDb = false;
  if (indexedDbUsable) {
    try {
      // Only opening is time-limited (a blocked upgrade can hang forever).
      // Reading is not: a city-scale record can take seconds to parse, and
      // abandoning it would let the first save overwrite the saved city.
      const db = await Promise.race([
        openAutosaveDb(),
        new Promise<never>((_, reject) => window.setTimeout(
          () => reject(new Error('Opening IndexedDB timed out')), PRELOAD_TIMEOUT_MS,
        )),
      ]);
      document = await readIndexedDbAutosave(db);
      fromIndexedDb = document !== null;
    } catch (error) {
      // Saving is disabled for IndexedDB too, so a record that failed to load
      // is never overwritten by a default project.
      console.warn('IndexedDB autosave unavailable; using localStorage.', error);
      indexedDbUsable = false;
      document = null;
    }
  }
  // First run after the switch to IndexedDB: migrate the localStorage copy.
  document ??= readLegacyAutosave();
  // The restored array is App's initial scene, so an unchanged scene is not
  // rewritten by the first save. A migrated legacy copy is written in full.
  lastSavedBuildings = fromIndexedDb && document ? document.state.scene.buildings : null;
  preloadedDocument = document;
  preloadDone = true;
}

/** Synchronous read for App's state seeding (after preloadAutosavedProject). */
export function loadAutosavedProject(): StudioProjectDocument | null {
  return preloadDone ? preloadedDocument : readLegacyAutosave();
}

export async function saveAutosavedProject(state: StudioProjectState): Promise<void> {
  if (!indexedDbUsable) {
    window.localStorage.setItem(PROJECT_STORAGE_KEY, JSON.stringify(createProjectDocument(state)));
    return;
  }
  const buildings = state.scene.buildings;
  const sceneChanged = buildings !== lastSavedBuildings;
  // Settings are stored without the building list; it has its own record.
  const settingsText = JSON.stringify(createProjectDocument({ ...state, scene: { ...state.scene, buildings: [] } }));
  const buildingsText = sceneChanged ? JSON.stringify(buildings) : null;

  const db = await openAutosaveDb();
  const tx = db.transaction(AUTOSAVE_STORE, 'readwrite');
  const store = tx.objectStore(AUTOSAVE_STORE);
  store.put(settingsText, SETTINGS_KEY);
  if (buildingsText !== null) store.put(buildingsText, BUILDINGS_KEY);
  await transactionDone(tx);
  lastSavedBuildings = buildings;
  // The IndexedDB copy is authoritative now; free the old localStorage quota.
  try {
    window.localStorage.removeItem(PROJECT_STORAGE_KEY);
  } catch {
    // Storage access can be denied (privacy mode); nothing to clean up then.
  }
}

export async function clearAutosavedProject(): Promise<void> {
  try {
    window.localStorage.removeItem(PROJECT_STORAGE_KEY);
  } catch {
    // ignore
  }
  lastSavedBuildings = null;
  // Clear IndexedDB even if it was marked unusable at load: a corrupt record
  // disables IndexedDB saving, and Reset is how the user recovers from it.
  if (typeof indexedDB === 'undefined') return;
  const db = await openAutosaveDb();
  const tx = db.transaction(AUTOSAVE_STORE, 'readwrite');
  tx.objectStore(AUTOSAVE_STORE).clear();
  await transactionDone(tx);
}
