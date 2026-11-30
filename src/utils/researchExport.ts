/** Dependency-free research export helpers (CSV, JSON, NumPy NPZ, ZIP). */
export type NumericArray = { values: number[]; shape: number[]; dtype?: '<f8' | '<f4' | '<i4' | '|u1' };


export interface MobilityExportLink {
  txId: string;
  txName?: string;
  receivedPowerDbm?: number;
  rmsDelaySpreadNs?: number;
  numPaths?: number;
  maxDopplerHz?: number;
  losStatus?: string;
}

export interface MobilityExportStep {
  servingTxId?: string | null;
  servingTxName?: string | null;
  receivedPowerDbm: number;
  rmsDelaySpreadNs: number;
  numPaths: number;
  maxDopplerHz: number;
  losStatus?: string;
  perTx?: MobilityExportLink[];
}

/**
 * Resolve per-transmitter metrics for a waypoint. Older/single-TX mobility
 * results may only contain serving-TX scalar metrics; retain those values as
 * a one-column per-TX row instead of exporting an empty [waypoint, 0] matrix.
 */
export function resolveMobilityLinks(step: MobilityExportStep): MobilityExportLink[] {
  if (step.perTx?.length) return step.perTx.filter((link) => typeof link.txId === 'string' && link.txId.length > 0);
  if (!step.servingTxId) return [];
  return [{
    txId: step.servingTxId,
    txName: step.servingTxName ?? undefined,
    receivedPowerDbm: step.receivedPowerDbm,
    rmsDelaySpreadNs: step.rmsDelaySpreadNs,
    numPaths: step.numPaths,
    maxDopplerHz: step.maxDopplerHz,
    losStatus: step.losStatus,
  }];
}

export function buildMobilityPerTxArrays(steps: readonly MobilityExportStep[]) {
  const linksByStep = steps.map(resolveMobilityLinks);
  const transmitterIds = Array.from(new Set(linksByStep.flat().map((link) => link.txId)));
  const transmitterIndex = new Map(transmitterIds.map((id, index) => [id, index]));
  const rows = steps.length;
  const columns = transmitterIds.length;
  const size = rows * columns;
  const receivedPowerDbm = Array<number>(size).fill(Number.NaN);
  const rmsDelaySpreadNs = Array<number>(size).fill(Number.NaN);
  const numPaths = Array<number>(size).fill(Number.NaN);
  const maxDopplerHz = Array<number>(size).fill(Number.NaN);
  const los = Array<number>(size).fill(0);
  const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;

  linksByStep.forEach((links, rowIndex) => {
    links.forEach((link) => {
      const columnIndex = transmitterIndex.get(link.txId);
      if (columnIndex === undefined) return;
      const offset = rowIndex * columns + columnIndex;
      receivedPowerDbm[offset] = numeric(link.receivedPowerDbm);
      rmsDelaySpreadNs[offset] = numeric(link.rmsDelaySpreadNs);
      numPaths[offset] = numeric(link.numPaths);
      maxDopplerHz[offset] = numeric(link.maxDopplerHz);
      los[offset] = link.losStatus === 'LOS' ? 1 : 0;
    });
  });

  return {
    transmitterIds,
    shape: [rows, columns] as [number, number],
    receivedPowerDbm,
    rmsDelaySpreadNs,
    numPaths,
    maxDopplerHz,
    los,
  };
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename;
  document.body.appendChild(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadJson(value: unknown, filename: string): void {
  downloadBlob(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json;charset=utf-8' }), filename);
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  const keys = columns ?? Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  const cell = (value: unknown): string => {
    if (value == null) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [keys.map(cell).join(','), ...rows.map((row) => keys.map((key) => cell(row[key])).join(','))].join('\n') + '\n';
}

export function downloadCsv(rows: Record<string, unknown>[], filename: string, columns?: string[]): void {
  downloadBlob(new Blob([`\uFEFF${toCsv(rows, columns)}`], { type: 'text/csv;charset=utf-8' }), filename);
}

function npy(array: NumericArray): Uint8Array {
  const dtype = array.dtype ?? '<f8';
  const width = dtype === '<f8' ? 8 : dtype === '<f4' || dtype === '<i4' ? 4 : 1;
  if (array.shape.reduce((a, b) => a * b, 1) !== array.values.length) throw new Error(`NPY shape mismatch for ${array.shape}`);
  const data = new Uint8Array(array.values.length * width); const view = new DataView(data.buffer);
  array.values.forEach((v, i) => {
    const at = i * width;
    if (dtype === '<f8') view.setFloat64(at, Number.isFinite(v) ? v : Number.NaN, true);
    else if (dtype === '<f4') view.setFloat32(at, Number.isFinite(v) ? v : Number.NaN, true);
    else if (dtype === '<i4') view.setInt32(at, Number.isFinite(v) ? Math.trunc(v) : -1, true);
    else view.setUint8(at, Number.isFinite(v) ? Math.max(0, Math.min(255, Math.trunc(v))) : 0);
  });
  const shape = array.shape.length === 1 ? `${array.shape[0]},` : array.shape.join(', ');
  const dict = `{ 'descr': '${dtype}', 'fortran_order': False, 'shape': (${shape}), }`;
  const pad = (16 - ((10 + dict.length + 1) % 16)) % 16;
  const header = new TextEncoder().encode(`${dict}${' '.repeat(pad)}\n`);
  const out = new Uint8Array(10 + header.length + data.length);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  new DataView(out.buffer).setUint16(8, header.length, true);
  out.set(header, 10); out.set(data, 10 + header.length); return out;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZip(entries: Array<{ name: string; data: Uint8Array | string }>): Blob {
  const encoder = new TextEncoder(); const local: Uint8Array[] = []; const central: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: DataView, p: number, n: number) => v.setUint16(p, n, true);
  const u32 = (v: DataView, p: number, n: number) => v.setUint32(p, n >>> 0, true);
  for (const entry of entries) {
    const name = encoder.encode(entry.name); const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    const crc = crc32(data); const l = new Uint8Array(30 + name.length); const lv = new DataView(l.buffer);
    u32(lv,0,0x04034b50); u16(lv,4,20); u16(lv,6,0x0800); u32(lv,14,crc); u32(lv,18,data.length); u32(lv,22,data.length); u16(lv,26,name.length); l.set(name,30);
    local.push(l,data);
    const c = new Uint8Array(46 + name.length); const cv = new DataView(c.buffer);
    u32(cv,0,0x02014b50); u16(cv,4,20); u16(cv,6,20); u16(cv,8,0x0800); u32(cv,16,crc); u32(cv,20,data.length); u32(cv,24,data.length); u16(cv,28,name.length); u32(cv,42,offset); c.set(name,46); central.push(c);
    offset += l.length + data.length;
  }
  const centralSize = central.reduce((s, x) => s + x.length, 0); const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  u32(ev,0,0x06054b50); u16(ev,8,entries.length); u16(ev,10,entries.length); u32(ev,12,centralSize); u32(ev,16,offset);
  return new Blob([...local,...central,end], { type: 'application/zip' });
}

export function createNpz(arrays: Record<string, NumericArray>, metadata: unknown): Blob {
  const encoder = new TextEncoder();
  const entries = Object.entries(arrays).map(([name, value]) => ({ name: `${name}.npy`, data: npy(value) }));
  const meta = encoder.encode(JSON.stringify(metadata));
  entries.push({ name: 'metadata_json_utf8.npy', data: npy({ values: Array.from(meta), shape: [meta.length], dtype: '|u1' }) });
  return createZip(entries);
}
