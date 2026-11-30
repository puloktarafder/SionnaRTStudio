/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useRef, useState } from 'react';
import { Transmitter, Receiver, BuildingFootprint, GeoAnchor, PropagationPath, RadioMapGrid, SolverOptions, MaterialConfig, ChannelGridConfig } from '../types';
import { exportGeoJSON, exportOBJ3D, exportPropagationCSV, exportCoverageChannelGrid } from '../utils';
import { exportCIR, CIRFormat, exportCIRBundle, exportChannelGrid, exportScene, MobilityStep, MobilityExecution, HandoverAnalysis, getRadioMapFigureAssets, downloadRadioMapFiguresZip } from '../api';
import { createProjectDocument, StudioProjectState } from '../project';
import { FileDown, FileSpreadsheet, Box, Compass, Database, AlertOctagon, Waves, Loader2, FileUp, Save, Package, RotateCcw, Fingerprint } from 'lucide-react';
import { NumberField } from './NumberField';
import { buildMobilityPerTxArrays, createNpz, createZip, downloadBlob, resolveMobilityLinks, toCsv } from '../utils/researchExport';

// Backend cap on ray-traced channel-grid cells (MAX_CHANNEL_GRID_CELLS in
// backend/solver.py) — keep in sync so the UI blocks over-cap exports up front.
const CHANNEL_GRID_MAX_CELLS = 16384;

interface ExportPanelProps {
  buildings: BuildingFootprint[];
  anchor: GeoAnchor;
  paths: PropagationPath[];
  txs: Transmitter[];
  rxs: Receiver[];
  tx: Transmitter;
  rx: Receiver;
  freqGhz: number;
  maxDepth: number;
  solverOptions: SolverOptions;
  radioMap: RadioMapGrid | null;
  mobilitySteps: MobilityStep[];
  mobilityExecution: MobilityExecution | null;
  mobilityHandover: HandoverAnalysis | null;
  latestPhyExport: unknown | null;
  latestChannelExport: unknown | null;
  latestSectorExport: unknown | null;
  latestInterferenceExport: unknown | null;
  materials: MaterialConfig[];
  projectState: StudioProjectState;
  autosaveStatus: 'saving' | 'saved' | 'error';
  onResetProject: () => void;
  onImportProject: (text: string) => void;
}

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
};

const sha256Hex = async (value: unknown): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalize(value)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

/**
 * Band that opens each group of exporter cards. Spans the full grid so the
 * cards below it read as belonging to the heading rather than to the card
 * that happens to precede them.
 */
function SectionHeading({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="md:col-span-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-[var(--line)] pb-1.5 mt-2 first:mt-0">
      <h4 className="eyebrow text-[var(--text-hi)] whitespace-nowrap">{title}</h4>
      <p className="text-[12px] text-[var(--text-lo)] leading-snug">{hint}</p>
    </div>
  );
}

export function ExportPanel({
  buildings, anchor, paths, txs, rxs, tx, rx, freqGhz, maxDepth, solverOptions,
  radioMap, mobilitySteps, mobilityExecution, mobilityHandover, latestPhyExport, latestChannelExport, latestSectorExport, latestInterferenceExport, materials, projectState, autosaveStatus, onImportProject, onResetProject,
}: ExportPanelProps) {
  // Channel impulse/frequency response (CIR/CFR) export configuration.
  const [numSubcarriers, setNumSubcarriers] = useState(1024);
  const [subcarrierSpacingKhz, setSubcarrierSpacingKhz] = useState(30); // 5G NR µ=1
  const [normalizeDelays, setNormalizeDelays] = useState(true);
  const [cirBusy, setCirBusy] = useState<CIRFormat | 'bundle' | null>(null);
  const [cirError, setCirError] = useState('');
  const [exportAllDevices, setExportAllDevices] = useState(false);
  // Standalone Mitsuba/Sionna scene export (scene.xml + meshes + load_scene.py).
  const [sceneBusy, setSceneBusy] = useState(false);
  const [sceneError, setSceneError] = useState('');
  // Coverage-proxy/channel-grid config — OFDM subcarriers + bandwidth.
  const [channelGridConfig, setChannelGridConfig] = useState<ChannelGridConfig>({
    numSubcarriers: 64,
    bandwidthMhz: 100,
  });
  // Export mode: OFF = synthetic in-browser JSON (default, instant);
  // ON = per-cell ray-traced MIMO CFR with Tx/Rx port axes (slow, .npz).
  const [rayTracedGrid, setRayTracedGrid] = useState(false);
  const [channelGridBusy, setChannelGridBusy] = useState(false);
  const [channelGridError, setChannelGridError] = useState('');
  const [manifestBusy, setManifestBusy] = useState(false);
  const [figureBusy, setFigureBusy] = useState(false);
  const [projectMessage, setProjectMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const projectFileRef = useRef<HTMLInputElement>(null);
  const figureMapId = radioMap
    ? (radioMap.mapId ?? null)
    : ((latestChannelExport as { mapId?: string } | null)?.mapId ?? null);
  // Local trigger downloads helper (string content or a ready-made Blob).
  const triggerDownload = (content: string | Blob, filename: string, mimeType?: string) => {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const csvCell = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const rowsToCsv = (headers: string[], rows: Record<string, unknown>[]) =>
    [headers.join(','), ...rows.map((row) => headers.map((key) => csvCell(row[key])).join(','))].join('\n');
  const handleExportMobilityJson = () => {
    const payload = {
      schema: 'sionna-rt-studio.mobility-export.v1',
      exportedAt: new Date().toISOString(),
      units: { position: 'm', receivedPower: 'dBm', rmsDelaySpread: 'ns', maxDoppler: 'Hz', pathDelay: 'ns', pathLoss: 'dB' },
      execution: mobilityExecution,
      steps: mobilitySteps,
      handover: mobilityHandover,
    };
    triggerDownload(JSON.stringify(payload, null, 2), 'sionna_mobility_results.json', 'application/json');
  };
  const handleExportMobilityCsv = () => {
    const rows = mobilitySteps.flatMap((step) => {
      const links = step.perTx?.length ? step.perTx : [{
        txId: step.servingTxId ?? '', txName: step.servingTxName ?? '',
        receivedPowerDbm: step.receivedPowerDbm, rmsDelaySpreadNs: step.rmsDelaySpreadNs,
        numPaths: step.numPaths, maxDopplerHz: step.maxDopplerHz, losStatus: step.losStatus,
      }];
      return links.map((link) => ({
        stepIndex: step.index, x_m: step.rxPosition.x, y_m: step.rxPosition.y, z_m: step.rxPosition.z,
        txId: link.txId, txName: link.txName, receivedPower_dBm: link.receivedPowerDbm,
        rmsDelaySpread_ns: link.rmsDelaySpreadNs, rmsDelaySpreadValid: step.rmsDelaySpreadValid ?? '',
        numPaths: link.numPaths, maxDoppler_Hz: link.maxDopplerHz, losStatus: link.losStatus,
        servingTxId: step.servingTxId ?? '', servingTxName: step.servingTxName ?? '',
      }));
    });
    const headers = ['stepIndex','x_m','y_m','z_m','txId','txName','receivedPower_dBm','rmsDelaySpread_ns','rmsDelaySpreadValid','numPaths','maxDoppler_Hz','losStatus','servingTxId','servingTxName'];
    triggerDownload(rowsToCsv(headers, rows), 'sionna_mobility_waypoint_links.csv', 'text/csv;charset=utf-8');
  };
  const handleExportMobilityPathsCsv = () => {
    const rows = mobilitySteps.flatMap((step) => (step.paths ?? []).map((path) => ({
      stepIndex: step.index, rxX_m: step.rxPosition.x, rxY_m: step.rxPosition.y, rxZ_m: step.rxPosition.z,
      txId: path.txId ?? '', pathId: path.id, pathType: path.type, interactionOrder: path.order,
      distance_m: path.distance, pathLoss_dB: path.pathLossDb, receivedPower_dBm: path.receivedPowerDbm,
      delay_ns: path.delayNs, aoaAzimuth_deg: path.aoaAzimuthDeg ?? '', aoaElevation_deg: path.aoaElevationDeg ?? '',
      aodAzimuth_deg: path.aodAzimuthDeg ?? '', aodElevation_deg: path.aodElevationDeg ?? '',
      materialsReached: path.materialsReached ?? [], interactionKinds: path.interactionKinds ?? [],
    })));
    const headers = ['stepIndex','rxX_m','rxY_m','rxZ_m','txId','pathId','pathType','interactionOrder','distance_m','pathLoss_dB','receivedPower_dBm','delay_ns','aoaAzimuth_deg','aoaElevation_deg','aodAzimuth_deg','aodElevation_deg','materialsReached','interactionKinds'];
    triggerDownload(rowsToCsv(headers, rows), 'sionna_mobility_paths.csv', 'text/csv;charset=utf-8');
  };
  const handleExportHandoverCsv = () => {
    const rows = (mobilityHandover?.events ?? []).map((event) => ({
      stepIndex: event.stepIndex, time_s: event.timeS, fromTxId: event.fromTxId,
      fromTxName: event.fromTxName, toTxId: event.toTxId, toTxName: event.toTxName, pingPong: event.pingPong,
    }));
    triggerDownload(rowsToCsv(['stepIndex','time_s','fromTxId','fromTxName','toTxId','toTxName','pingPong'], rows), 'sionna_mobility_handovers.csv', 'text/csv;charset=utf-8');
  };

  // Build a standards-compliant, uncompressed NPZ archive in the browser. Each
  // entry is a NumPy .npy v1.0 array; STORE compression keeps this dependency-free.
  const makeNpy = (values: number[], shape: number[], dtype: '<f8' | '<i4' | '|u1') => {
    const typeSize = dtype === '<f8' ? 8 : dtype === '<i4' ? 4 : 1;
    const data = new Uint8Array(values.length * typeSize);
    const view = new DataView(data.buffer);
    values.forEach((value, index) => {
      if (dtype === '<f8') view.setFloat64(index * 8, Number.isFinite(value) ? value : Number.NaN, true);
      else if (dtype === '<i4') view.setInt32(index * 4, Number.isFinite(value) ? Math.trunc(value) : -1, true);
      else view.setUint8(index, Number.isFinite(value) ? Math.max(0, Math.min(255, Math.trunc(value))) : 0);
    });
    const shapeText = shape.length === 1 ? `${shape[0]},` : shape.join(', ');
    const dict = `{ 'descr': '${dtype}', 'fortran_order': False, 'shape': (${shapeText}), }`;
    const prefixLength = 10;
    const padding = (16 - ((prefixLength + dict.length + 1) % 16)) % 16;
    const headerText = dict + ' '.repeat(padding) + '\n';
    const header = new TextEncoder().encode(headerText);
    const out = new Uint8Array(prefixLength + header.length + data.length);
    out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0], 0);
    new DataView(out.buffer).setUint16(8, header.length, true);
    out.set(header, prefixLength);
    out.set(data, prefixLength + header.length);
    return out;
  };
  const crc32 = (bytes: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const makeZip = (entries: { name: string; data: Uint8Array }[]) => {
    const encoder = new TextEncoder();
    const localParts: Uint8Array[] = [];
    const centralParts: Uint8Array[] = [];
    let offset = 0;
    const write16 = (view: DataView, at: number, value: number) => view.setUint16(at, value, true);
    const write32 = (view: DataView, at: number, value: number) => view.setUint32(at, value >>> 0, true);
    for (const entry of entries) {
      const name = encoder.encode(entry.name);
      const crc = crc32(entry.data);
      const local = new Uint8Array(30 + name.length);
      const lv = new DataView(local.buffer);
      write32(lv, 0, 0x04034b50); write16(lv, 4, 20); write16(lv, 6, 0x0800);
      write16(lv, 8, 0); write32(lv, 14, crc); write32(lv, 18, entry.data.length);
      write32(lv, 22, entry.data.length); write16(lv, 26, name.length); local.set(name, 30);
      localParts.push(local, entry.data);
      const central = new Uint8Array(46 + name.length);
      const cv = new DataView(central.buffer);
      write32(cv, 0, 0x02014b50); write16(cv, 4, 20); write16(cv, 6, 20); write16(cv, 8, 0x0800);
      write16(cv, 10, 0); write32(cv, 16, crc); write32(cv, 20, entry.data.length);
      write32(cv, 24, entry.data.length); write16(cv, 28, name.length); write32(cv, 42, offset);
      central.set(name, 46); centralParts.push(central);
      offset += local.length + entry.data.length;
    }
    const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
    const end = new Uint8Array(22); const ev = new DataView(end.buffer);
    write32(ev, 0, 0x06054b50); write16(ev, 8, entries.length); write16(ev, 10, entries.length);
    write32(ev, 12, centralSize); write32(ev, 16, offset);
    return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
  };
  const handleExportMobilityNpz = () => {
    const steps = mobilitySteps;
    const perTx = buildMobilityPerTxArrays(steps);
    const txIds = perTx.transmitterIds;
    const txIndex = new Map(txIds.map((id, index) => [id, index]));
    const n = steps.length; const t = txIds.length;
    const perTxArrays = {
      receivedPowerDbm: perTx.receivedPowerDbm,
      rmsDelaySpreadNs: perTx.rmsDelaySpreadNs,
      numPaths: perTx.numPaths,
      maxDopplerHz: perTx.maxDopplerHz,
    };
    const perTxLos = perTx.los;
    const servingIndices = steps.map((step) => step.servingTxId ? (txIndex.get(step.servingTxId) ?? -1) : -1);
    const handovers = mobilityHandover?.events ?? [];
    const paths = steps.flatMap((step) => (step.paths ?? []).map((path) => ({ step, path })));
    const metadata = {
      schema: 'sionna-rt-studio.mobility-npz.v1', exportedAt: new Date().toISOString(),
      axisOrder: { waypointPositions: '[waypoint, xyz]', perTxMetrics: '[waypoint, transmitter]', pathMetrics: '[path]' },
      units: { position: 'm', receivedPower: 'dBm', rmsDelaySpread: 'ns', maxDoppler: 'Hz', pathDistance: 'm', pathLoss: 'dB', pathDelay: 'ns', angles: 'degrees', handoverTime: 's' },
      transmitterIds: txIds, transmitterIndex: 'Column index in per-TX matrices; -1 means unavailable',
      losEncoding: { 0: 'NLOS', 1: 'LOS' }, servingTxIndexEncoding: '-1 means no serving TX',
      missingValues: 'NaN for floating-point metrics; -1 for integer indices/counts where applicable',
      execution: mobilityExecution, handover: mobilityHandover,
      pathCategories: paths.map(({ step, path }) => ({ waypointIndex: step.index, txId: path.txId ?? null, pathId: path.id, pathType: path.type, interactionKinds: path.interactionKinds ?? [], materialsReached: path.materialsReached ?? [] })),
    };
    const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata));
    const arrays: Record<string, { values: number[]; shape: number[]; dtype: '<f8' | '<i4' | '|u1' }> = {
      waypoint_index: { values: steps.map((step) => step.index), shape: [n], dtype: '<i4' },
      waypoint_positions_m: { values: steps.flatMap((step) => [step.rxPosition.x, step.rxPosition.y, step.rxPosition.z]), shape: [n, 3], dtype: '<f8' },
      serving_tx_index: { values: servingIndices, shape: [n], dtype: '<i4' },
      serving_received_power_dbm: { values: steps.map((step) => step.receivedPowerDbm), shape: [n], dtype: '<f8' },
      serving_rms_delay_spread_ns: { values: steps.map((step) => step.rmsDelaySpreadNs), shape: [n], dtype: '<f8' },
      serving_rms_delay_spread_valid: { values: steps.map((step) => step.rmsDelaySpreadValid === false ? 0 : 1), shape: [n], dtype: '|u1' },
      serving_num_paths: { values: steps.map((step) => step.numPaths), shape: [n], dtype: '<i4' },
      serving_max_doppler_hz: { values: steps.map((step) => step.maxDopplerHz), shape: [n], dtype: '<f8' },
      serving_los: { values: steps.map((step) => step.losStatus === 'LOS' ? 1 : 0), shape: [n], dtype: '|u1' },
      per_tx_received_power_dbm: { values: perTxArrays.receivedPowerDbm, shape: [n, t], dtype: '<f8' },
      per_tx_rms_delay_spread_ns: { values: perTxArrays.rmsDelaySpreadNs, shape: [n, t], dtype: '<f8' },
      per_tx_num_paths: { values: perTxArrays.numPaths, shape: [n, t], dtype: '<f8' },
      per_tx_max_doppler_hz: { values: perTxArrays.maxDopplerHz, shape: [n, t], dtype: '<f8' },
      per_tx_los: { values: perTxLos, shape: [n, t], dtype: '|u1' },
      handover_serving_tx_index: { values: (mobilityHandover?.servingTxIds ?? []).map((id) => id ? (txIndex.get(id) ?? -1) : -1), shape: [(mobilityHandover?.servingTxIds ?? []).length], dtype: '<i4' },
      handover_step_index: { values: handovers.map((event) => event.stepIndex), shape: [handovers.length], dtype: '<i4' },
      handover_time_s: { values: handovers.map((event) => event.timeS), shape: [handovers.length], dtype: '<f8' },
      handover_from_tx_index: { values: handovers.map((event) => txIndex.get(event.fromTxId) ?? -1), shape: [handovers.length], dtype: '<i4' },
      handover_to_tx_index: { values: handovers.map((event) => txIndex.get(event.toTxId) ?? -1), shape: [handovers.length], dtype: '<i4' },
      handover_ping_pong: { values: handovers.map((event) => event.pingPong ? 1 : 0), shape: [handovers.length], dtype: '|u1' },
      path_waypoint_index: { values: paths.map(({ step }) => step.index), shape: [paths.length], dtype: '<i4' },
      path_tx_index: { values: paths.map(({ path }) => path.txId ? (txIndex.get(path.txId) ?? -1) : -1), shape: [paths.length], dtype: '<i4' },
      path_id: { values: paths.map(({ path }) => Number(path.id) || -1), shape: [paths.length], dtype: '<i4' },
      path_interaction_order: { values: paths.map(({ path }) => path.order), shape: [paths.length], dtype: '<i4' },
      path_distance_m: { values: paths.map(({ path }) => path.distance), shape: [paths.length], dtype: '<f8' },
      path_loss_db: { values: paths.map(({ path }) => path.pathLossDb), shape: [paths.length], dtype: '<f8' },
      path_received_power_dbm: { values: paths.map(({ path }) => path.receivedPowerDbm), shape: [paths.length], dtype: '<f8' },
      path_delay_ns: { values: paths.map(({ path }) => path.delayNs), shape: [paths.length], dtype: '<f8' },
      path_aoa_azimuth_deg: { values: paths.map(({ path }) => path.aoaAzimuthDeg ?? Number.NaN), shape: [paths.length], dtype: '<f8' },
      path_aoa_elevation_deg: { values: paths.map(({ path }) => path.aoaElevationDeg ?? Number.NaN), shape: [paths.length], dtype: '<f8' },
      path_aod_azimuth_deg: { values: paths.map(({ path }) => path.aodAzimuthDeg ?? Number.NaN), shape: [paths.length], dtype: '<f8' },
      path_aod_elevation_deg: { values: paths.map(({ path }) => path.aodElevationDeg ?? Number.NaN), shape: [paths.length], dtype: '<f8' },
    };
    const entries = Object.entries(arrays).map(([name, array]) => ({ name: `${name}.npy`, data: makeNpy(array.values, array.shape, array.dtype) }));
    entries.push({ name: 'metadata_json_utf8.npy', data: makeNpy(Array.from(metadataBytes), [metadataBytes.length], '|u1') });
    triggerDownload(makeZip(entries), 'sionna_mobility_results.npz');
  };

  const handleExportSionnaFigures = async () => {
    if (!figureMapId) {
      setProjectMessage({ kind: 'error', text: 'Run a Sionna RT radio-map solve before exporting its native figures.' });
      return;
    }
    setFigureBusy(true);
    try {
      const result = await downloadRadioMapFiguresZip(figureMapId);
      downloadBlob(result.blob, result.filename);
      setProjectMessage({ kind: 'success', text: 'Exported backend-generated Sionna RT figures (PNG) with their provenance manifest. No frontend screenshots were used.' });
    } catch (error) {
      setProjectMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not export Sionna RT figures.' });
    } finally {
      setFigureBusy(false);
    }
  };

  const handleExportExperimentBundle = async () => {
    setManifestBusy(true);
    try {
      const entries: Array<{ name: string; data: Uint8Array | string }> = [];
      const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
      const addJson = (name: string, value: unknown) => entries.push({ name, data: json(value) });
      const project = createProjectDocument(projectState);
      let figures: Array<{ name: string; data: Uint8Array; source: string; apiMethod: string; arguments?: Record<string, unknown>; note?: string }> = [];
      let figureExportWarning: string | null = null;
      if (figureMapId) {
        try {
          const response = await getRadioMapFigureAssets(figureMapId);
          figures = response.figures.map((figure) => ({
            name: figure.name,
            data: Uint8Array.from(atob(figure.dataBase64), (character) => character.charCodeAt(0)),
            source: figure.source,
            apiMethod: figure.apiMethod,
            arguments: figure.arguments,
            note: figure.note,
          }));
        } catch (error) {
          // Do not let an image-export issue block or alter the existing
          // numerical CSV/JSON/NPZ experiment bundle.
          figureExportWarning = error instanceof Error ? error.message : 'Backend figure assets were unavailable.';
        }
      } else {
        figureExportWarning = 'No radio-map ID is available; native Sionna RT figures were not included.';
      }
      addJson('configuration/project.json', project);
      addJson('configuration/experiment_manifest.json', {
        schemaVersion: 2, generatedAtUtc: new Date().toISOString(), application: { name: 'SionnaRTStudio', version: '1.0.0', engine: 'NVIDIA Sionna RT' },
        coordinateFrame: { scene: 'local ENU metres; indoor maps use canonical scene-local metres (+Z up)' },
        solver: { carrierFrequencyGhz: freqGhz, maxDepth, options: solverOptions, materials },
        devices: { transmitters: txs, receivers: rxs },
        availability: { mobility: mobilitySteps.length > 0, coverage: !!radioMap, sectorAnalysis: !!latestSectorExport, interferenceMatrix: !!latestInterferenceExport, channelAnalysis: !!latestChannelExport, nrPhy: !!latestPhyExport, figures: figures.length > 0 },
        figureCount: figures.length,
        figureSources: { nativeRadioMap: figures.filter((figure) => figure.source === 'sionna-rt-native').length, pathsDerived: figures.filter((figure) => figure.source === 'sionna-rt-derived').length, policy: 'Backend-generated Matplotlib PNGs; frontend DOM/SVG/canvas screenshots are excluded.' },
        figureExportWarning,
        omissions: ['Unavailable analyses are explicitly omitted; this bundle does not rerun simulations.'],
      });
      entries.push({ name: 'scene/buildings.geojson', data: exportGeoJSON(buildings, anchor) });
      entries.push({ name: 'scene/propagation_paths.csv', data: exportPropagationCSV(paths) });
      if (radioMap) {
        addJson('coverage/radio_map.json', { schema: 'sionna-rt-studio.radio-map.v1', metric: radioMap.metric, unit: radioMap.unit, gridSizeM: radioMap.gridSize, heightOffsetM: radioMap.heightOffset, bounds: { minX: radioMap.minX, maxX: radioMap.maxX, minY: radioMap.minY, maxY: radioMap.maxY }, stats: radioMap.stats, txStats: radioMap.txStats, siteStats: radioMap.siteStats, associationStats: radioMap.associationStats, cells: radioMap.cells });
        if (radioMap.txStats?.length) entries.push({ name: 'coverage/sector_statistics.csv', data: toCsv(radioMap.txStats as unknown as Record<string, unknown>[]) });
        const cells = radioMap.cells; const numericFields = ['powerDbm','sinr','bestSinrDb','pathGainDb','effectivePathLossDb','interferencePowerDbm','sirDb','inrDb','dominanceMarginDb','topInterfererPowerDbm','topInterferenceSharePercent','metricValue'] as const;
        const cellArrays = Object.fromEntries(numericFields.map((field) => [field, { values: cells.map((cell) => cell[field] ?? Number.NaN), shape: [cells.length] }]));
        entries.push({ name: 'coverage/radio_map_arrays.npz', data: new Uint8Array(await createNpz({ cell_positions_m: { values: cells.flatMap((cell) => [cell.x, cell.y, cell.z]), shape: [cells.length, 3] }, serving_tx_index: { values: cells.map((cell) => cell.servingTx ?? -1), shape: [cells.length], dtype: '<i4' }, ...cellArrays }, { schema: 'sionna-rt-studio.coverage-bundle-npz.v1', coordinateFrame: radioMap.geoReference ? 'ENU' : 'canonical_scene_local_or_unknown', units: { positions: 'm', power: 'dBm', ratios: 'dB' }, stats: radioMap.stats, gridSizeM: radioMap.gridSize }).arrayBuffer()) });
      }
      if (latestSectorExport) addJson('coverage/latest_sector_analysis.json', latestSectorExport);
      if (latestInterferenceExport) {
        addJson('coverage/interference_matrix.json', latestInterferenceExport);
        const matrix = latestInterferenceExport as { pairs?: Array<Record<string, unknown>> };
        if (matrix.pairs) entries.push({ name: 'coverage/interference_pairs.csv', data: toCsv(matrix.pairs) });
      }
      if (mobilitySteps.length) {
        addJson('mobility/mobility_results.json', { execution: mobilityExecution, steps: mobilitySteps, handover: mobilityHandover, units: { position: 'm', receivedPower: 'dBm', rmsDelaySpread: 'ns', doppler: 'Hz', pathDelay: 'ns', pathLoss: 'dB' } });
        const rows = mobilitySteps.flatMap((step) => resolveMobilityLinks(step).map((link) => ({ stepIndex: step.index, xM: step.rxPosition.x, yM: step.rxPosition.y, zM: step.rxPosition.z, servingTxId: step.servingTxId ?? '', ...link })));
        entries.push({ name: 'mobility/waypoint_tx_metrics.csv', data: toCsv(rows) });
        const pathRows = mobilitySteps.flatMap((step) => step.paths.map((path) => ({ stepIndex: step.index, rxX_m: step.rxPosition.x, rxY_m: step.rxPosition.y, rxZ_m: step.rxPosition.z, txId: path.txId ?? '', pathId: path.id, type: path.type, interactionOrder: path.order, distance_m: path.distance, pathLoss_dB: path.pathLossDb, receivedPower_dBm: path.receivedPowerDbm, delay_ns: path.delayNs, aoaAzimuth_deg: path.aoaAzimuthDeg ?? null, aoaElevation_deg: path.aoaElevationDeg ?? null, aodAzimuth_deg: path.aodAzimuthDeg ?? null, aodElevation_deg: path.aodElevationDeg ?? null, materialsReached: path.materialsReached, interactionKinds: path.interactionKinds })));
        entries.push({ name: 'mobility/propagation_paths.csv', data: toCsv(pathRows) });
        const handovers = mobilityHandover?.events ?? [];
        entries.push({ name: 'mobility/handover_events.csv', data: toCsv(handovers as unknown as Record<string, unknown>[]) });
        const mobilityArrays = buildMobilityPerTxArrays(mobilitySteps);
        const txIds = mobilityArrays.transmitterIds;
        const index = new Map(txIds.map((id, i) => [id, i])); const n = mobilitySteps.length; const t = txIds.length;
        const rss = mobilityArrays.receivedPowerDbm; const los = mobilityArrays.los;
        const pathRowsAll = mobilitySteps.flatMap((step) => step.paths.map((path) => ({ step, path })));
        entries.push({ name: 'mobility/mobility_arrays.npz', data: new Uint8Array(await createNpz({ waypoint_positions_m: { values: mobilitySteps.flatMap((step) => [step.rxPosition.x, step.rxPosition.y, step.rxPosition.z]), shape: [n, 3] }, serving_tx_index: { values: mobilitySteps.map((step) => step.servingTxId ? (index.get(step.servingTxId) ?? -1) : -1), shape: [n], dtype: '<i4' }, serving_received_power_dbm: { values: mobilitySteps.map((step) => step.receivedPowerDbm), shape: [n] }, serving_rms_delay_spread_ns: { values: mobilitySteps.map((step) => step.rmsDelaySpreadNs), shape: [n] }, serving_num_paths: { values: mobilitySteps.map((step) => step.numPaths), shape: [n], dtype: '<i4' }, serving_max_doppler_hz: { values: mobilitySteps.map((step) => step.maxDopplerHz), shape: [n] }, per_tx_received_power_dbm: { values: rss, shape: [n, t] }, per_tx_rms_delay_spread_ns: { values: mobilityArrays.rmsDelaySpreadNs, shape: [n, t] }, per_tx_num_paths: { values: mobilityArrays.numPaths, shape: [n, t] }, per_tx_max_doppler_hz: { values: mobilityArrays.maxDopplerHz, shape: [n, t] }, per_tx_los: { values: los, shape: [n, t], dtype: '|u1' }, handover_step_index: { values: handovers.map((event) => event.stepIndex), shape: [handovers.length], dtype: '<i4' }, handover_time_s: { values: handovers.map((event) => event.timeS), shape: [handovers.length] }, handover_ping_pong: { values: handovers.map((event) => event.pingPong ? 1 : 0), shape: [handovers.length], dtype: '|u1' }, path_delay_ns: { values: pathRowsAll.map(({ path }) => path.delayNs), shape: [pathRowsAll.length] }, path_received_power_dbm: { values: pathRowsAll.map(({ path }) => path.receivedPowerDbm), shape: [pathRowsAll.length] }, path_loss_db: { values: pathRowsAll.map(({ path }) => path.pathLossDb), shape: [pathRowsAll.length] } }, { schema: 'sionna-rt-studio.mobility-bundle-npz.v2', transmitterIds: txIds, units: { position: 'm', receivedPower: 'dBm', delay: 'ns', pathLoss: 'dB', doppler: 'Hz' }, axisOrder: { waypointPositions: '[waypoint, xyz]', perTx: '[waypoint, transmitter]', pathMetrics: '[path]' }, execution: mobilityExecution, handover: mobilityHandover }).arrayBuffer()) });
      }
      if (latestChannelExport) {
        addJson('channel/channel_analysis.json', latestChannelExport);
        const channel = latestChannelExport as { locations?: Array<{ cellIndex: number; links: Array<{ txIndex: number; txId: string; txName: string; paths: Array<Record<string, unknown>> }> }> };
        const rows = (channel.locations ?? []).flatMap((location) => location.links.flatMap((link) => link.paths.map((path) => ({ cellIndex: location.cellIndex, txIndex: link.txIndex, txId: link.txId, txName: link.txName, ...path }))));
        entries.push({ name: 'channel/propagation_paths.csv', data: toCsv(rows) });
        const channelFull = latestChannelExport as { locations?: Array<{ cellIndex: number; links: Array<{ txIndex: number; txId: string; txName: string; cirTaps: Array<{ delayNs: number; receivedPowerDbm: number | null; phaseDeg: number | null; pathIndex: number }>; cfr: { frequencyOffsetHz: number[]; magnitudeDb: Array<number | null>; phaseDeg: number[] | null } }> }> };
        const channelLinks = (channelFull.locations ?? []).flatMap((location) => location.links.map((link) => ({ location, link })));
        const cfrFrequency = channelLinks.flatMap(({ link }) => link.cfr.frequencyOffsetHz); const cfrMagnitude = channelLinks.flatMap(({ link }) => link.cfr.magnitudeDb.map((v) => v ?? Number.NaN));
        const cfrPhase = channelLinks.flatMap(({ link }) => link.cfr.phaseDeg ?? Array(link.cfr.frequencyOffsetHz.length).fill(Number.NaN));
        const cirTaps = channelLinks.flatMap(({ link }) => link.cirTaps);
        entries.push({ name: 'channel/channel_arrays.npz', data: new Uint8Array(await createNpz({ cfr_frequency_offset_hz: { values: cfrFrequency, shape: [cfrFrequency.length] }, cfr_magnitude_db: { values: cfrMagnitude, shape: [cfrMagnitude.length] }, cfr_phase_deg: { values: cfrPhase, shape: [cfrPhase.length] }, cir_delay_ns: { values: cirTaps.map((tap) => tap.delayNs), shape: [cirTaps.length] }, cir_received_power_dbm: { values: cirTaps.map((tap) => tap.receivedPowerDbm ?? Number.NaN), shape: [cirTaps.length] }, cir_phase_deg: { values: cirTaps.map((tap) => tap.phaseDeg ?? Number.NaN), shape: [cirTaps.length] }, cir_path_index: { values: cirTaps.map((tap) => tap.pathIndex), shape: [cirTaps.length], dtype: '<i4' } }, { schema: 'sionna-rt-studio.channel-bundle-npz.v1', mapId: (latestChannelExport as { mapId?: string }).mapId, linkIndex: channelLinks.map(({ location, link }) => ({ cellIndex: location.cellIndex, txIndex: link.txIndex, txId: link.txId, txName: link.txName, cfrLength: link.cfr.frequencyOffsetHz.length })) }).arrayBuffer()) });
      }
      if (latestPhyExport) {
        addJson('phy/nr_phy_sweep.json', latestPhyExport);
        const phy = latestPhyExport as { points?: Array<Record<string, unknown>> };
        if (phy.points) {
          entries.push({ name: 'phy/nr_phy_sweep.csv', data: toCsv(phy.points) });
          const points = phy.points as Array<Record<string, number>>;
          const values = (key: string) => points.map((point) => point[key] ?? Number.NaN);
          entries.push({ name: 'phy/nr_phy_arrays.npz', data: new Uint8Array(await createNpz({ ebno_db: { values: values('ebNoDb'), shape: [points.length] }, link_budget_offset_db: { values: values('linkBudgetOffsetDb'), shape: [points.length] }, ber: { values: values('ber'), shape: [points.length] }, bler: { values: values('bler'), shape: [points.length] }, ber_ci95: { values: points.flatMap((point) => [point.berCi95Lower, point.berCi95Upper]), shape: [points.length, 2] }, bler_ci95: { values: points.flatMap((point) => [point.blerCi95Lower, point.blerCi95Upper]), shape: [points.length, 2] }, goodput_mbps: { values: values('goodputMbps'), shape: [points.length] }, bit_errors: { values: values('bitErrors'), shape: [points.length], dtype: '<i4' }, bits: { values: values('bits'), shape: [points.length], dtype: '<i4' }, block_errors: { values: values('blockErrors'), shape: [points.length], dtype: '<i4' }, blocks: { values: values('blocks'), shape: [points.length], dtype: '<i4' } }, { schema: 'sionna-rt-studio.phy-bundle-npz.v1', channelMode: (latestPhyExport as { channelMode?: string }).channelMode, sweepAxis: (latestPhyExport as { sweepAxis?: string }).sweepAxis, units: { ebno: 'dB', linkBudgetOffset: 'dB', goodput: 'Mbps' }, configuration: { ...(latestPhyExport as object), points: undefined } }).arrayBuffer()) });
        }
      }
      addJson('figures/figure_manifest.json', { schemaVersion: 1, mapId: figureMapId, figureCount: figures.length, imagePolicy: 'Backend-generated Sionna RT/Paths plots only; no frontend screenshots.', figures: figures.map(({ data: _data, ...metadata }) => metadata) });
      for (const figure of figures) entries.push({ name: `figures/${figure.name}`, data: figure.data });
      addJson('bundle_index.json', { schemaVersion: 1, generatedAtUtc: new Date().toISOString(), files: entries.map((entry) => entry.name), fileCount: entries.length, chartAssetCount: figures.length });
      const zip = createZip(entries);
      downloadBlob(zip, `sionna_rt_studio_experiment_bundle_${new Date().toISOString().replace(/[:.]/g, '-')}.zip`);
      setProjectMessage({ kind: 'success', text: `Experiment bundle created with ${entries.length} files (${figures.length} backend-generated plots).${figureExportWarning ? ` Figure note: ${figureExportWarning}` : ''}` });
    } catch (error) {
      setProjectMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Could not create experiment bundle.' });
    } finally { setManifestBusy(false); }
  };

  const handleExportGeoJSON = () => {
    const geoJsonStr = exportGeoJSON(buildings, anchor);
    triggerDownload(geoJsonStr, 'sionna_rt_studio_building_footprints.geojson', 'application/json');
  };

  const handleExportOBJ = () => {
    const objStr = exportOBJ3D(buildings);
    triggerDownload(objStr, 'sionna_rt_studio_twin_model.obj', 'text/plain');
  };

  const handleExportCSV = () => {
    const csvStr = exportPropagationCSV(paths);
    triggerDownload(csvStr, 'sionna_rt_studio_multipath_rays_report.csv', 'text/csv');
  };

  const handleExportProject = () => {
    const document = createProjectDocument(projectState);
    triggerDownload(
      `${JSON.stringify(document, null, 2)}\n`,
      'sionna_rt_studio_project.json',
      'application/json',
    );
    setProjectMessage({ kind: 'success', text: 'Project file exported.' });
  };

  const handleImportProjectFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      onImportProject(await file.text());
      setProjectMessage({ kind: 'success', text: `Loaded ${file.name}. Computed results were cleared.` });
    } catch (error) {
      setProjectMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : 'Could not import the project file.',
      });
    }
  };

  const handleExportManifest = async () => {
    setManifestBusy(true);
    try {
      const sceneInputSha256 = await sha256Hex(buildings);
      const featureCounts = buildings.reduce<Record<string, number>>((counts, feature) => {
        counts[feature.category] = (counts[feature.category] ?? 0) + 1;
        return counts;
      }, {});
      const manifest = {
        schemaVersion: 1,
        generatedAtUtc: new Date().toISOString(),
        application: {
          name: 'SionnaRTStudio',
          version: '1.0.0',
          engine: 'Sionna RT',
        },
        coordinateConvention: {
          api: 'local East-North-Up (metres)',
          renderer: '(X,Y,Z) = (East,Up,-North)',
        },
        scene: {
          anchor,
          featureCounts,
          featureCount: buildings.length,
          canonicalInputSha256: sceneInputSha256,
        },
        solver: {
          carrierFrequencyGhz: freqGhz,
          maxDepth,
          options: solverOptions,
          materials,
        },
        devices: { transmitters: txs, receivers: rxs },
        availableOutputs: {
          renderedPathCount: paths.length,
          radioMap: radioMap ? {
            cells: radioMap.cells.length,
            gridSizeM: radioMap.gridSize,
            heightOffsetM: radioMap.heightOffset,
            metric: radioMap.metric,
            samplesPerTx: radioMap.samplesPerTx,
            seed: radioMap.seed,
            stats: radioMap.stats,
          } : null,
        },
      };
      triggerDownload(
        `${JSON.stringify(manifest, null, 2)}\n`,
        'sionna_rt_studio_experiment_manifest.json',
        'application/json',
      );
    } finally {
      setManifestBusy(false);
    }
  };

  // Build the coverage-derived proxy from a received-power radio map.
  const handleExportCoverageGrid = () => {
    if (!radioMap) return;
    if (radioMap.metric && radioMap.metric !== 'power') {
      setChannelGridError('Coverage proxy requires a received-power map. Recompute Power coverage or select the ray-traced export.');
      return;
    }
    const datasetStr = exportCoverageChannelGrid(tx, radioMap, channelGridConfig, freqGhz);
    triggerDownload(datasetStr, `sionna_rt_studio_coverage_proxy_${freqGhz}Ghz.json`, 'application/json');
  };

  // Ray-traced path: re-trace every radio-map cell on the backend and download
  // the full per-Rx/per-Tx-port CFR (paths.cfr()) as a NumPy .npz.
  const handleExportRayTracedGrid = async () => {
    if (!radioMap) return;
    setChannelGridError('');
    setChannelGridBusy(true);
    try {
      const cells = radioMap.cells.map((c) => ({ x: c.x, y: c.y, z: c.z }));
      // Map the UI's (subcarriers, bandwidth) to an OFDM subcarrier spacing.
      const numSubcarriers = Math.max(1, Math.round(channelGridConfig.numSubcarriers));
      const subcarrierSpacing = Math.max(1, (channelGridConfig.bandwidthMhz * 1e6) / numSubcarriers);
      const { blob, filename } = await exportChannelGrid(
        tx,
        rx,
        buildings,
        cells,
        freqGhz,
        maxDepth,
        solverOptions,
        { numSubcarriers, subcarrierSpacing, normalizeDelays: true },
        materials,
      );
      triggerDownload(blob, filename);
    } catch (err) {
      setChannelGridError(err instanceof Error ? err.message : 'Ray-traced CFR export failed');
    } finally {
      setChannelGridBusy(false);
    }
  };

  // The export button branches on the toggle.
  const handleChannelGridClick = () => (rayTracedGrid ? handleExportRayTracedGrid() : handleExportCoverageGrid());
  // Over-cap grids are blocked up front (the backend would reject them anyway).
  const gridOverCap = rayTracedGrid && !!radioMap && radioMap.cells.length > CHANNEL_GRID_MAX_CELLS;
  const proxyNeedsPowerMap = !rayTracedGrid && !!radioMap && !!radioMap.metric && radioMap.metric !== 'power';

  // Re-runs the Sionna PathSolver on the backend and downloads the channel
  // impulse response (a, tau) / channel frequency response (h), like Python's
  // paths.cir() / paths.cfr().
  const handleExportCIR = async (format: CIRFormat) => {
    setCirError('');
    setCirBusy(format);
    try {
      const { blob, filename } = await exportCIR(
        tx,
        rx,
        buildings,
        freqGhz,
        maxDepth,
        solverOptions,
        format,
        {
          numSubcarriers: Math.max(1, Math.round(numSubcarriers)),
          subcarrierSpacing: Math.max(1, subcarrierSpacingKhz) * 1e3,
          normalizeDelays,
        },
        materials,
        exportAllDevices ? { txs, rxs } : undefined,
      );
      triggerDownload(blob, filename);
    } catch (err) {
      setCirError(err instanceof Error ? err.message : 'CIR/CFR export failed');
    } finally {
      setCirBusy(null);
    }
  };

  const handleExportCIRBundle = async () => {
    setCirError('');
    setCirBusy('bundle');
    try {
      const { blob, filename } = await exportCIRBundle(
        txs,
        rxs,
        buildings,
        freqGhz,
        maxDepth,
        solverOptions,
        normalizeDelays,
        materials,
      );
      triggerDownload(blob, filename);
    } catch (error) {
      setCirError(error instanceof Error ? error.message : 'All-pairs CIR bundle export failed');
    } finally {
      setCirBusy(null);
    }
  };

  // Downloads the Mitsuba scene the backend traces, plus a generated
  // load_scene.py replaying the Python-side setup Sionna keeps out of the XML.
  const handleExportScene = async () => {
    setSceneError('');
    setSceneBusy(true);
    try {
      const { blob, filename } = await exportScene(
        txs,
        rxs,
        buildings,
        freqGhz,
        maxDepth,
        solverOptions,
        {
          numSubcarriers: Math.max(1, Math.round(numSubcarriers)),
          subcarrierSpacing: Math.max(1, subcarrierSpacingKhz) * 1e3,
          normalizeDelays,
        },
        materials,
      );
      triggerDownload(blob, filename);
    } catch (error) {
      setSceneError(error instanceof Error ? error.message : 'Scene export failed');
    } finally {
      setSceneBusy(false);
    }
  };

  const txArraysMatch = txs.every(
    (candidate) =>
      candidate.antennaArraySize[0] === txs[0]?.antennaArraySize[0] &&
      candidate.antennaArraySize[1] === txs[0]?.antennaArraySize[1],
  );
  const rxArraysMatch = rxs.every(
    (candidate) =>
      candidate.antennaArraySize[0] === rxs[0]?.antennaArraySize[0] &&
      candidate.antennaArraySize[1] === rxs[0]?.antennaArraySize[1],
  );
  const multiDeviceArraysMatch = txArraysMatch && rxArraysMatch;
  const txPolarizationPorts = ['VH', 'cross'].includes(solverOptions.txPolarization) ? 2 : 1;
  const rxPolarizationPorts = ['VH', 'cross'].includes(solverOptions.rxPolarization) ? 2 : 1;
  const numTxPorts = txs[0]
    ? txs[0].antennaArraySize[0] * txs[0].antennaArraySize[1] * txPolarizationPorts
    : 0;
  const numRxPorts = rxs[0]
    ? rxs[0].antennaArraySize[0] * rxs[0].antennaArraySize[1] * rxPolarizationPorts
    : 0;
  const multiDeviceExportDisabled =
    exportAllDevices && (!multiDeviceArraysMatch || txs.length === 0 || rxs.length === 0);

  return (
    <div id="export-suite-panel" className="panel p-5 flex flex-col gap-6 h-full overflow-y-auto">
      {/* Title */}
      <div className="flex items-center gap-2 border-b border-[#e3e0d6] pb-3">
        <FileDown className="w-5 h-5 text-[#cc785c]" />
        <div>
          <h3 className="panel-title">Research Data &amp; Reproducibility Exports</h3>
          <p className="text-[12px] text-[#6b6862] font-semibold">Hash the scene inputs and export geometry, rays, and channel tensors</p>
        </div>
      </div>

      {/* Full mobility results — uses the last completed simulation; never reruns RT. */}
      <section className="rounded border border-[#e3e0d6] bg-[#f5f3ec] p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="panel-title">Full Mobility Results</h4>
            <p className="text-[12px] text-[#6b6862]">Export the complete last mobility result: trajectory, per-TX metrics, propagation paths, A3 handovers and NumPy arrays.</p>
          </div>
          <span className="text-[11px] font-mono font-bold px-2 py-1 rounded border border-[#d5d0c4] text-[#6b6862]">
            {mobilitySteps.length ? `${mobilitySteps.length} waypoints` : 'No mobility result'}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!mobilitySteps.length} onClick={handleExportMobilityJson} className="bg-[#cc785c] disabled:opacity-40 text-white text-[13px] font-bold px-3 py-2 rounded flex items-center gap-1.5"><FileDown className="w-4 h-4" />Complete JSON</button>
          <button type="button" disabled={!mobilitySteps.length} onClick={handleExportMobilityNpz} className="bg-white disabled:opacity-40 border border-[#d5d0c4] text-[#45413b] text-[13px] font-bold px-3 py-2 rounded flex items-center gap-1.5"><Database className="w-4 h-4" />Numerical NPZ</button>
          <button type="button" disabled={!mobilitySteps.length} onClick={handleExportMobilityCsv} className="bg-white disabled:opacity-40 border border-[#d5d0c4] text-[#45413b] text-[13px] font-bold px-3 py-2 rounded flex items-center gap-1.5"><FileSpreadsheet className="w-4 h-4" />Waypoint / TX CSV</button>
          <button type="button" disabled={!mobilitySteps.some((step) => step.paths?.length)} onClick={handleExportMobilityPathsCsv} className="bg-white disabled:opacity-40 border border-[#d5d0c4] text-[#45413b] text-[13px] font-bold px-3 py-2 rounded flex items-center gap-1.5"><Waves className="w-4 h-4" />Propagation paths CSV</button>
          <button type="button" disabled={!mobilityHandover?.events?.length} onClick={handleExportHandoverCsv} className="bg-white disabled:opacity-40 border border-[#d5d0c4] text-[#45413b] text-[13px] font-bold px-3 py-2 rounded flex items-center gap-1.5"><FileSpreadsheet className="w-4 h-4" />Handover events CSV</button>
        </div>
        {mobilityExecution && <p className="text-[11px] text-[#6b6862]">{mobilityExecution.transmitterCount} TX · {mobilityExecution.waypointCount} waypoints · {mobilityExecution.pairCount} TX×RX pairs · {mobilityExecution.solveTimeMs.toFixed(1)} ms solve time · {mobilityHandover?.handoverCount ?? 0} handovers</p>}
      </section>

      {/* Grid of exporter cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Project session. Studio state rather than a research artifact, so it
            reads as a control strip and stays above the exports — save, restore,
            and reset are what people reach for first. */}
        <div className="md:col-span-2 bg-[#f5f3ec] px-4 py-3 rounded border border-[#e3e0d6] flex flex-col gap-2 shadow-sm">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Save className="w-4 h-4 text-[#cc785c] shrink-0" />
            <h4 className="panel-title">Project Session</h4>
            <span className={`text-[11px] px-2 py-0.5 rounded font-mono font-bold border whitespace-nowrap ${
                  autosaveStatus === 'saved'
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : autosaveStatus === 'saving'
                    ? 'bg-amber-50 text-amber-700 border-amber-200'
                    : 'bg-red-50 text-red-700 border-red-200'
            }`}>
              {autosaveStatus === 'saved' ? 'Autosaved locally' : autosaveStatus === 'saving' ? 'Autosaving…' : 'Autosave failed'}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button
                id="btn-export-project"
                onClick={handleExportProject}
                className="bg-[#cc785c] hover:bg-[#b2624a] text-white text-[14px] font-bold py-1.5 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-transparent"
              >
                <FileDown className="w-4 h-4" />
                Export Project
              </button>
              <button type="button" onClick={() => void handleExportExperimentBundle()} disabled={manifestBusy} className="bg-[#344f58] hover:bg-[#263e46] disabled:opacity-50 text-white text-[14px] font-bold py-1.5 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-transparent">
                {manifestBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Package className="w-4 h-4" />} Export Full Experiment ZIP
              </button>
              <button type="button" onClick={() => void handleExportSionnaFigures()} disabled={figureBusy || !figureMapId} title="Downloads backend-generated Sionna RT and PathSolver figures, not frontend screenshots" className="bg-white hover:border-[#cc785c] disabled:opacity-50 text-slate-700 text-[14px] font-bold py-1.5 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#ddd9cb]">
                {figureBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />} Export Sionna RT plots (ZIP)
              </button>
              <button
                id="btn-import-project"
                onClick={() => projectFileRef.current?.click()}
                className="bg-white hover:border-[#cc785c] text-slate-700 text-[14px] font-bold py-1.5 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#ddd9cb]"
              >
                <FileUp className="w-4 h-4" />
                Import Project
              </button>
              <button
                id="btn-reset-project"
                onClick={onResetProject}
                title="Discard the autosaved project and return the studio to its defaults"
                className="bg-white hover:bg-red-50 hover:border-red-300 text-[#b4483c] text-[14px] font-bold py-1.5 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[var(--line)]"
              >
                <RotateCcw className="w-4 h-4" />
                Reset Studio
              </button>
              <input
                ref={projectFileRef}
                type="file"
                accept=".json,application/json"
                onChange={handleImportProjectFile}
                className="hidden"
                aria-label="Import SionnaRTStudio project JSON"
              />
            </div>
          </div>
          <p className="text-[12px] text-slate-600 leading-relaxed">
            Autosaves scene geometry, every Tx/Rx and antenna setting, solver and material controls,
            trajectory, coverage controls, and display choices. Ray paths, maps, matrices, and mobility
            results are recomputed after loading.
          </p>
          {projectMessage && (
            <div className={`text-[12px] rounded px-2.5 py-1.5 font-semibold border ${
              projectMessage.kind === 'success'
                ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                : 'text-red-700 bg-red-50 border-red-200'
            }`}>
              {projectMessage.text}
            </div>
          )}
        </div>

        <SectionHeading
          title="Channel data"
          hint="Sionna RT channel tensors — the primary research artifacts"
        />
        {/* Native Sionna channel tensors. The reason most people open this tab. */}
        <div className="md:col-span-2 bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded text-[#141413] shadow-inner">
              <Waves className="w-6 h-6 text-[#7b6b93]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">
               CHANNEL RESPONSE (.npz / .csv)
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">CIR &amp; CFR Export (paths.cir / paths.cfr)</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Re-runs the Sionna RT <code className="text-[12px] bg-slate-200 px-1 rounded">PathSolver</code> and exports the native channel tensors. Raw CIR returns exactly <code className="text-[12px] bg-slate-200 px-1 rounded">a, tau = paths.cir()</code>; the combined NPZ also evaluates <code className="text-[12px] bg-slate-200 px-1 rounded">paths.cfr()</code> over the OFDM grid.
            </p>
          </div>

          <label className="flex items-start gap-2.5 bg-white border border-[#ddd9cb] rounded p-3 cursor-pointer">
            <input
              id="chk-export-all-cir-devices"
              type="checkbox"
              checked={exportAllDevices}
              onChange={(event) => {
                setExportAllDevices(event.target.checked);
                setCirError('');
              }}
              className="mt-0.5 accent-[var(--accent)] cursor-pointer"
            />
            <span className="flex flex-col gap-1">
              <span className="text-[12px] font-bold text-slate-800">
                Export all Tx × Rx as one scene tensor
              </span>
              <span className="text-[11px] text-slate-600 leading-relaxed">
                {exportAllDevices
                  ? `Expected a: [${rxs.length}, ${numRxPorts}, ${txs.length}, ${numTxPorts}, paths, 1] · tau: [${rxs.length}, ${numRxPorts}, ${txs.length}, ${numTxPorts}, paths] · NPZ only`
                  : `Off: export active ${tx.name} → ${rx.name} only.`}
              </span>
            </span>
          </label>
          {exportAllDevices && !multiDeviceArraysMatch && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-[#f8f1ec] border border-[#dcb79a] rounded p-3">
              <div className="flex items-start gap-1.5 text-[#94503c] text-[12px] font-semibold flex-1">
                <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
                <span>
                  A single dense scene tensor requires uniform arrays. Keep your heterogeneous arrays and export an exact per-pair ZIP instead.
                </span>
              </div>
              <button
                id="btn-export-cir-bundle"
                onClick={handleExportCIRBundle}
                disabled={cirBusy !== null || txs.length === 0 || rxs.length === 0}
                className="shrink-0 bg-[#94503c] hover:bg-[#7a4232] disabled:bg-slate-200 disabled:text-slate-400 text-white text-[12px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border-0 disabled:cursor-not-allowed"
                title={`Retraces ${txs.length * rxs.length} links and downloads one manifest plus one raw-CIR NPZ per pair.`}
              >
                {cirBusy === 'bundle' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
                {cirBusy === 'bundle' ? `Tracing ${txs.length * rxs.length} pairs…` : 'Export all-pairs ZIP'}
              </button>
            </div>
          )}

          {/* OFDM grid configuration */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold text-slate-600">Subcarriers · CFR only</span>
              <NumberField
                integer
                min={1}
                max={8192}
                value={numSubcarriers}
                onChange={setNumSubcarriers}
                className="bg-white border border-[#e3e0d6] rounded px-2 py-1.5 text-[14px] text-slate-900 focus:border-[var(--accent)] focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold text-slate-600">Spacing · CFR only (kHz)</span>
              <NumberField
                min={1}
                max={3840}
                value={subcarrierSpacingKhz}
                onChange={setSubcarrierSpacingKhz}
                className="bg-white border border-[#e3e0d6] rounded px-2 py-1.5 text-[14px] text-slate-900 focus:border-[var(--accent)] focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1 justify-end">
              <span className="text-[11px] font-bold text-slate-600">Normalize delays</span>
              <button
                type="button"
                onClick={() => setNormalizeDelays((v) => !v)}
                className={`px-2 py-1.5 text-[14px] font-bold rounded border transition ${
                  normalizeDelays
                    ? 'bg-[var(--accent)] text-white border-transparent'
                    : 'bg-white text-slate-600 border-[#e3e0d6]'
                }`}
              >
                {normalizeDelays ? 'ON (τ₀ = 0)' : 'OFF (absolute τ)'}
              </button>
            </label>
          </div>

          {cirError && (
            <div className="flex items-center gap-1.5 bg-[#f9efec] border border-[#d9aaa2] text-[#b4483c] rounded py-1.5 px-3 text-[12px] font-semibold">
              <AlertOctagon className="w-3.5 h-3.5" />
              {cirError}
            </div>
          )}

          <div className="mt-auto grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <button
              id="btn-export-raw-cir-npz"
              onClick={() => handleExportCIR('cir_npz')}
              disabled={paths.length === 0 || cirBusy !== null || multiDeviceExportDisabled}
              className="bg-[var(--accent)] hover:bg-[var(--accent-deep)] disabled:bg-slate-100 disabled:text-slate-400 text-white text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-transparent disabled:cursor-not-allowed"
            >
              {cirBusy === 'cir_npz' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
              Raw a, tau (.npz)
            </button>
            <button
              id="btn-export-cir-npz"
              onClick={() => handleExportCIR('npz')}
              disabled={paths.length === 0 || cirBusy !== null || multiDeviceExportDisabled}
              className="bg-[#ebe7dc] hover:bg-[var(--accent)] hover:text-white disabled:bg-slate-100 disabled:text-slate-400 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent disabled:cursor-not-allowed"
            >
              {cirBusy === 'npz' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
              a, tau, h (.npz)
            </button>
            <button
              id="btn-export-cir-csv"
              onClick={() => handleExportCIR('cir_csv')}
              disabled={paths.length === 0 || cirBusy !== null || exportAllDevices}
              title={exportAllDevices ? 'CSV supports one Tx→Rx link; use NPZ for the multi-device tensor.' : undefined}
              className="bg-[#ebe7dc] hover:bg-[var(--accent)] hover:text-white disabled:bg-slate-100 disabled:text-slate-400 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent disabled:cursor-not-allowed"
            >
              {cirBusy === 'cir_csv' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
              CIR (.csv)
            </button>
            <button
              id="btn-export-cfr-csv"
              onClick={() => handleExportCIR('cfr_csv')}
              disabled={paths.length === 0 || cirBusy !== null || exportAllDevices}
              title={exportAllDevices ? 'CSV supports one Tx→Rx link; use NPZ for the multi-device tensor.' : undefined}
              className="bg-[#ebe7dc] hover:bg-[var(--accent)] hover:text-white disabled:bg-slate-100 disabled:text-slate-400 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent disabled:cursor-not-allowed"
            >
              {cirBusy === 'cfr_csv' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
              CFR (.csv)
            </button>
          </div>
          {paths.length === 0 && (
            <p className="text-[11px] text-slate-500 font-medium leading-normal -mt-1">
              Solve a Tx→Rx link first (Link mode) to enable CIR/CFR export.
            </p>
          )}
        </div>

        {/* Grid-sampled dataset: coverage proxy, or per-cell ray-traced MIMO CFR. */}
        <div className="md:col-span-2 bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded text-[#141413] shadow-inner">
              <Database className="w-6 h-6 text-[#4a727e]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">
               {rayTracedGrid ? 'RAY-TRACED (.npz)' : 'COVERAGE PROXY (.json)'}
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">Channel Grid Dataset</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Per-cell dataset over the computed radio map. <strong>Synthetic</strong> (default): each cell's <code className="text-[12px] bg-slate-200 px-1 rounded">H</code> magnitude comes from its coverage power with a deterministic phase — instant, in-browser JSON. <strong>Ray-traced</strong>: re-traces every cell and exports the genuine <code className="text-[12px] bg-slate-200 px-1 rounded">paths.cfr()</code> channel as <code className="text-[12px] bg-slate-200 px-1 rounded">.npz</code>, preserving the active Tx and Rx array-port axes.
            </p>
          </div>

          {/* Export-mode toggle: synthetic (default) vs per-cell ray tracing. */}
          <div className="flex items-center justify-between gap-3 bg-white border border-[#e3e0d6] rounded px-3 py-2">
            <div className="flex flex-col">
              <span className="text-[12px] font-bold text-slate-800">Ray-Traced Per-Element CFR</span>
              <span className="text-[11px] text-slate-500">{rayTracedGrid ? 'paths.cfr() per cell — backend, slow' : 'Coverage-derived proxy — instant'}</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={rayTracedGrid}
              onClick={() => setRayTracedGrid(!rayTracedGrid)}
              className={`relative w-10 h-5 rounded-full transition shrink-0 cursor-pointer ${rayTracedGrid ? 'bg-[var(--accent)]' : 'bg-slate-300'}`}
            >
              <span className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${rayTracedGrid ? 'translate-x-5' : ''}`} />
            </button>
          </div>

          {/* OFDM grid configuration */}
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold text-slate-600">Subcarriers</span>
              <NumberField
                integer
                min={1}
                max={8192}
                value={channelGridConfig.numSubcarriers}
                onChange={(numSubcarriers) => setChannelGridConfig({ ...channelGridConfig, numSubcarriers })}
                className="bg-white border border-[#e3e0d6] rounded px-2 py-1.5 text-[14px] text-slate-900 focus:border-[#4a727e] focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-bold text-slate-600">Bandwidth (MHz)</span>
              <NumberField
                integer
                min={1}
                max={2000}
                value={channelGridConfig.bandwidthMhz}
                onChange={(bandwidthMhz) => setChannelGridConfig({ ...channelGridConfig, bandwidthMhz })}
                className="bg-white border border-[#e3e0d6] rounded px-2 py-1.5 text-[14px] text-slate-900 focus:border-[#4a727e] focus:outline-none"
              />
            </label>
          </div>

          {!radioMap && (
            <div className="flex items-center gap-1.5 bg-[#f8f1ec] border border-[#dcb79a] text-[#cc785c] rounded py-1.5 px-3 text-[12px] font-semibold">
              <AlertOctagon className="w-3.5 h-3.5" />
              Compute a Radio Coverage grid first (Radio Coverage tab) to enable this export.
            </div>
          )}

          {proxyNeedsPowerMap && (
            <div className="flex items-start gap-1.5 bg-[#f8f1ec] border border-[#dcb79a] text-[#6f5624] rounded py-1.5 px-3 text-[12px] font-semibold">
              <AlertOctagon className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>The JSON proxy requires a received-power radio map; SINR is not a channel magnitude. Recompute Power coverage or enable ray-traced CFR.</span>
            </div>
          )}

          {rayTracedGrid && radioMap && (
            <div className="flex items-start gap-1.5 bg-[#f8f1ec] border border-[#dcb79a] text-[#6f5624] rounded py-1.5 px-3 text-[12px] font-semibold">
              <AlertOctagon className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>
                Ray-traces all {radioMap.cells.length} cells on the backend — this can take a while.
                {gridOverCap && ` Exceeds the ${CHANNEL_GRID_MAX_CELLS}-cell cap; recompute coverage with a coarser grid size.`}
              </span>
            </div>
          )}

          {channelGridError && (
            <div className="flex items-center gap-1.5 bg-red-50 border border-red-300 text-red-700 rounded py-1.5 px-3 text-[12px] font-semibold">
              <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
              {channelGridError}
            </div>
          )}

          <button
            id="btn-export-channel-grid"
            onClick={handleChannelGridClick}
            disabled={!radioMap || channelGridBusy || gridOverCap || proxyNeedsPowerMap}
            className="mt-auto w-full bg-[#ebe7dc] hover:bg-[var(--accent)] hover:text-white disabled:bg-slate-100 disabled:text-slate-400 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent disabled:cursor-not-allowed"
          >
            {channelGridBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
            {channelGridBusy ? 'Ray-Tracing Cells…' : rayTracedGrid ? 'Download Ray-Traced CFR (NPZ)' : 'Download Coverage Proxy (JSON)'}
          </button>
        </div>
        <SectionHeading
          title="Reproducibility"
          hint="Rerun this experiment elsewhere, or record exactly how it ran"
        />
        {/* The traced Mitsuba scene itself, runnable without the app. */}
        <div className="md:col-span-2 bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded text-[#141413] shadow-inner">
              <Package className="w-6 h-6 text-[#4a727e]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">
               STANDALONE SIONNA RT SCENE (.zip)
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">Sionna RT Scene Export (load_scene)</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Downloads the exact Mitsuba scene this backend ray-traces — <code className="text-[12px] bg-slate-200 px-1 rounded">scene.xml</code> with ITU radio-material BSDFs plus one <code className="text-[12px] bg-slate-200 px-1 rounded">.ply</code> per building — alongside a generated <code className="text-[12px] bg-slate-200 px-1 rounded">load_scene.py</code>. The script replays what Sionna keeps in Python rather than in the XML: carrier frequency, material overrides, the <code className="text-[12px] bg-slate-200 px-1 rounded">PlanarArray</code> config, every Tx/Rx, and the <code className="text-[12px] bg-slate-200 px-1 rounded">PathSolver</code> switches — ending in <code className="text-[12px] bg-slate-200 px-1 rounded">paths.cir()</code> / <code className="text-[12px] bg-slate-200 px-1 rounded">paths.cfr()</code>. Run it in a plain notebook with no app in the loop.
            </p>
          </div>

          <p className="text-[11px] text-slate-500 font-medium leading-normal">
            Uses the OFDM grid and delay-normalization settings above. Uniform arrays
            make the generated script write one dense <code className="text-[11px] bg-slate-200 px-1 rounded">cir.npz</code>.
            For mixed arrays, the script writes exact antenna-compatible tensors under
            <code className="text-[11px] bg-slate-200 px-1 rounded ml-1">channels/</code>,
            together covering every Tx × Rx pair.
          </p>

          {sceneError && (
            <div className="flex items-center gap-1.5 bg-[#f9efec] border border-[#d9aaa2] text-[#b4483c] rounded py-1.5 px-3 text-[12px] font-semibold">
              <AlertOctagon className="w-3.5 h-3.5" />
              {sceneError}
            </div>
          )}

          <button
            id="btn-export-sionna-scene"
            onClick={handleExportScene}
            disabled={sceneBusy || buildings.length === 0}
            className="mt-auto w-full bg-[var(--accent)] hover:bg-[var(--accent-deep)] disabled:bg-slate-100 disabled:text-slate-400 text-white text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-transparent disabled:cursor-not-allowed"
          >
            {sceneBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
            {sceneBusy ? 'Building scene…' : 'Scene + load_scene.py (.zip)'}
          </button>
          {buildings.length === 0 && (
            <p className="text-[11px] text-slate-500 font-medium leading-normal -mt-1">
              Load building footprints first to build a scene.
            </p>
          )}
        </div>

        {/* Reproduction manifest: concise inputs/provenance, not a result surrogate. */}
        <div className="bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded shadow-inner">
              <Fingerprint className="w-6 h-6 text-[#cc785c]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-[#ebe7dc] text-slate-600 border border-[#e3e0d6]">
               PROVENANCE (.json)
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">Experiment Reproduction Manifest</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Records every transmitter and receiver, solver flags, path-sampling seed and budget, material overrides, coordinate convention, radio-map controls, and a SHA-256 digest of the canonical scene input. Export the matching GeoJSON or OBJ beside it to preserve the geometry.
            </p>
          </div>
          <button
            id="btn-export-experiment-manifest"
            onClick={handleExportManifest}
            disabled={manifestBusy || buildings.length === 0}
            className="mt-auto w-full bg-[#ebe7dc] hover:bg-[#cc785c] hover:text-white disabled:bg-slate-100 disabled:text-slate-400 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent disabled:cursor-not-allowed"
          >
            {manifestBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
            Download Manifest (.json)
          </button>
        </div>

        {/* Per-path record of the current solve, readable in a spreadsheet. */}
        <div className="bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded text-[#141413] shadow-inner">
              <FileSpreadsheet className="w-6 h-6 text-[#5f7f5a]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">
               SPREADSHEET SPREAD (.csv)
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">Propagation Path Rays Report</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Export computed propagation reflection parameters. Mapped values include specific path identifier names, order indices (LOS/Reflection orders), total distance metric, power levels (dBm), delays (ns), and coordinates.
            </p>
          </div>

          <button
            id="btn-export-rays-csv"
            onClick={handleExportCSV}
            disabled={paths.length === 0}
            className="mt-auto w-full bg-[#ebe7dc] hover:bg-[#cc785c] hover:text-white disabled:bg-slate-100 disabled:text-slate-700 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent"
          >
            <FileDown className="w-4 h-4" />
            Download Propagation CSV
          </button>
        </div>

        <SectionHeading
          title="Scene geometry"
          hint="The 3D twin and its footprints, for other tools"
        />
        {/* Extruded 3D twin for Blender / Unity / CAD. */}
        <div className="bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded text-[#141413] shadow-inner">
              <Box className="w-6 h-6 text-[#cc785c]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">
               3D MESH MODEL (.obj)
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">Wavefront 3D OBJ Export</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Export the procedurally extruded 3D twin (including building shapes, heights, streets, vegetation, and waterways) as standard Wavefront OBJ vertices and face indices, fully compatible with Blender, Unity, and CAD.
            </p>
          </div>

          <button
            id="btn-export-mesh-obj"
            onClick={handleExportOBJ}
            disabled={buildings.length === 0}
            className="mt-auto w-full bg-[#ebe7dc] hover:bg-[#cc785c] hover:text-white disabled:bg-slate-100 disabled:text-slate-700 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent"
          >
            <FileDown className="w-4 h-4" />
            Download 3D OBJ Model
          </button>
        </div>

        {/* Footprint polygons and tags for GIS tools. */}
        <div className="bg-[#f5f3ec] p-5 rounded border border-[#e3e0d6] flex flex-col gap-4 shadow-md hover:border-[#cc785c]/40 transition duration-240">
          <div className="flex items-start justify-between">
            <div className="p-3 bg-[#ebe7dc] border border-[#e3e0d6] rounded text-[#141413] shadow-inner">
              <Compass className="w-6 h-6 text-[#4a727e]" />
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200">
               GEOGRAPHIC VECTOR (.geojson)
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <h4 className="panel-title">GeoJSON Footprint Features</h4>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              Compile active coordinate anchor boundaries, physical building footprint polygons, material property metadata tags, structures levels, and highway vector coordinates as standard vector GeoJSON coordinates.
            </p>
          </div>

          <button
            id="btn-export-gis-geojson"
            onClick={handleExportGeoJSON}
            disabled={buildings.length === 0}
            className="mt-auto w-full bg-[#ebe7dc] hover:bg-[#cc785c] hover:text-white disabled:bg-slate-100 disabled:text-slate-700 text-slate-700 text-[14px] font-bold py-2 px-3 rounded flex items-center justify-center gap-1.5 transition cursor-pointer border border-[#e3e0d6] hover:border-transparent"
          >
            <FileDown className="w-4 h-4" />
            Download GeoJSON Footprints
          </button>
        </div>

      </div>
    </div>
  );
}
