import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildMobilityPerTxArrays, createNpz, createZip } from '../src/utils/researchExport';

const run = async () => {
  const npz = createNpz({
    positions_m: { values: [1, 2, 3, 4, 5, 6], shape: [2, 3] },
    los: { values: [1, 0], shape: [2], dtype: '|u1' },
    ids: { values: [4, -1], shape: [2], dtype: '<i4' },
  }, { schema: 'research-export-test.v1', units: { positions: 'm' } });
  const bytes = new Uint8Array(await npz.arrayBuffer());
  assert.equal(bytes[0], 0x50, 'NPZ is a ZIP container');
  assert.equal(bytes[1], 0x4b);
  const raw = new TextDecoder().decode(bytes);
  assert.ok(raw.includes('positions_m.npy'));
  assert.ok(raw.includes('metadata_json_utf8.npy'));
  assert.ok(raw.includes('research-export-test.v1'));
  const legacyMobility = buildMobilityPerTxArrays([
    {
      servingTxId: 'legacy-tx', servingTxName: 'Legacy serving TX',
      receivedPowerDbm: -82, rmsDelaySpreadNs: 24, numPaths: 3,
      maxDopplerHz: 12, losStatus: 'LOS',
    },
    {
      servingTxId: 'legacy-tx', receivedPowerDbm: -85, rmsDelaySpreadNs: 28,
      numPaths: 2, maxDopplerHz: 10, losStatus: 'NLOS',
      perTx: [
        { txId: 'legacy-tx', receivedPowerDbm: -85, rmsDelaySpreadNs: 28, numPaths: 2, maxDopplerHz: 10, losStatus: 'NLOS' },
        { txId: 'second-tx', receivedPowerDbm: -91, rmsDelaySpreadNs: 35, numPaths: 1, maxDopplerHz: 8, losStatus: 'LOS' },
      ],
    },
  ]);
  assert.deepEqual(legacyMobility.transmitterIds, ['legacy-tx', 'second-tx']);
  assert.deepEqual(legacyMobility.shape, [2, 2]);
  assert.deepEqual(legacyMobility.receivedPowerDbm, [-82, Number.NaN, -85, -91]);
  assert.deepEqual(legacyMobility.rmsDelaySpreadNs, [24, Number.NaN, 28, 35]);
  assert.deepEqual(legacyMobility.los, [1, 0, 0, 1]);

  const exportPanel = await readFile(new URL('../src/components/ExportPanel.tsx', import.meta.url), 'utf8');
  const apiSource = await readFile(new URL('../src/api.ts', import.meta.url), 'utf8');
  const backendMain = await readFile(new URL('../backend/main.py', import.meta.url), 'utf8');
  const backendSolver = await readFile(new URL('../backend/solver.py', import.meta.url), 'utf8');
  assert.match(exportPanel, /getRadioMapFigureAssets/);
  assert.match(exportPanel, /downloadRadioMapFiguresZip/);
  assert.doesNotMatch(exportPanel, /collectVisibleChartAssets|downloadVisibleCharts/);
  assert.match(apiSource, /\/api\/radiomap\/\$\{encodeURIComponent\(mapId\)\}\/figures/);
  assert.match(apiSource, /figures\.zip/);
  assert.match(backendMain, /@app\.get\(\"\/api\/radiomap\/{map_id}\/figures\"\)/);
  assert.match(backendMain, /@app\.get\(\"\/api\/radiomap\/{map_id}\/figures\.zip\"\)/);
  // Assert the actual Sionna RT call arguments. These native methods receive
  // explicit TX/overlay/bin arguments; a bare metric-only call is not the
  // implementation contract and caused a false negative in the earlier check.
  assert.match(backendSolver, /radio_map\.show\(\s*metric=metric,\s*tx=None,\s*show_tx=True,\s*show_rx=False\s*\)/);
  assert.match(backendSolver, /radio_map\.show_association\(\s*metric=metric,\s*show_tx=True,\s*show_rx=False\s*\)/);
  assert.match(backendSolver, /radio_map\.cdf\(\s*metric=metric,\s*tx=None,\s*bins=200\s*\)/);
  assert.match(backendSolver, /source=\"sionna-rt-native\"/);
  assert.match(backendSolver, /source=\"sionna-rt-derived\"/);

  const zip = createZip([{ name: 'manifest.json', data: '{"ok":true}' }, { name: 'nested/results.csv', data: 'x,y\n1,2\n' }]);
  const zipBytes = new Uint8Array(await zip.arrayBuffer());
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);
  assert.ok(new TextDecoder().decode(zipBytes).includes('nested/results.csv'));
  console.log('Research export + backend-native Sionna figure wiring checks passed.');
};

void run();
