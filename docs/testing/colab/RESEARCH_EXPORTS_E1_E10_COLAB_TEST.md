# Research Exports E1–E10 — Google Colab Functional Acceptance Test

> **Note (2026-11-30):** the Colab notebook launchers referenced below were removed because Colab deprecated the kernel port proxy they used. Run the project with `./studio.sh --colab` (or `./run.sh` with a local GPU); see [`GOOGLE_COLAB_LAUNCHER.md`](../../GOOGLE_COLAB_LAUNCHER.md). The steps below are kept as the historical test record.


Use synthetic or anonymized data only. Do not export private routes, precise GPS tracks, real network identifiers, or unredacted screenshots in public artifacts.

## Test setup

1. Start SionnaRTStudio using `SionnaRTStudio_Colab_Launcher_ZIP_ONLY.ipynb` and upload the complete source ZIP.
2. Confirm the launcher reports the discovered `check:research-export` script and all backend/frontend checks pass.
3. In the UI, create a small reusable scene and add one or more TX/RX devices. Keep the first runs small so export checks do not depend on long GPU solves.
4. Open **Experiments → Run History** and confirm the backend is connected.

## E1 — Full Mobility Export

1. Run a short Mobility trajectory with at least 3 waypoints. Prefer two transmitters when possible so the per-TX matrix has more than one column.
2. Open **Export → Research Data & Reproducibility Exports → Full Mobility Results**.
3. Download Complete JSON, Numerical NPZ and Waypoint/TX CSV. When path data exists, download Propagation Paths CSV; when A3 events exist, download Handover Events CSV.
4. Confirm the JSON includes waypoint positions, execution strategy, per-TX metrics, propagation paths and handover metadata. Confirm NPZ metadata names the transmitter columns, units and array axes. Confirm numeric arrays have `[waypoint, transmitter]` dimensions.
5. Compatibility edge case: when a result has only serving-TX scalar metrics and no `perTx` list, the NPZ must still contain a serving-TX column instead of an empty `[waypoint, 0]` matrix.

## E2 — Advanced Coverage Analytics Export

1. Run a Radio Coverage calculation.
2. Download the Full Experiment ZIP.
3. Confirm it contains `coverage/radio_map.json` and `coverage/radio_map_arrays.npz`; when computed, also confirm sector statistics, sector analysis and interference matrix outputs are present.
4. Confirm coordinates are identified as ENU or canonical scene-local metres; verify the per-cell count and NPZ shapes agree with the JSON cell count.

## E3 — Channel Analysis Export

1. Run Channel Analysis on a small selection of radio-map cells.
2. Export the Full Experiment ZIP.
3. Confirm `channel/channel_analysis.json`, `channel/propagation_paths.csv` and `channel/channel_arrays.npz` are included when channel analysis exists.
4. Check that each link's CIR/CFR lengths match its link-index metadata. Missing numeric samples should remain NaN rather than being silently replaced with zero.

## E4 — NR PHY Sweep Export

1. Enable the optional NR PHY dependency installation only when you intend to test this feature.
2. Run a short PUSCH BER/BLER sweep with a small number of points.
3. Export the Full Experiment ZIP and confirm `phy/nr_phy_sweep.json`, `phy/nr_phy_sweep.csv` and `phy/nr_phy_arrays.npz` are present.
4. Check that the sweep axis, channel mode, confidence intervals, bit/block counts and goodput units are represented in the metadata/results.

## E5 — Sionna RT Figure Export

1. Run a Radio Coverage calculation. The backend calls the pinned Sionna RT `RadioMap.show()`, `RadioMap.show_association()` and `RadioMap.cdf()` methods and retains the Matplotlib Figures returned by those native methods.
2. Use **Export Sionna RT plots (ZIP)**. Confirm the ZIP contains opaque-background PNG files for path gain, RSS, SINR, TX association and CDF. For up to eight TXs, confirm per-TX radio maps and CDFs are included too.
3. Open the `figure_manifest.json`. Native plots must identify their original Sionna method, metric and TX selector. These images must not be screenshots or SVGs copied from the browser frontend.
4. Run Channel Analysis on a small selection of map cells, then export the plots again. Confirm that CIR/CFR plots appear for the selected links, with cell/TX identifiers. The manifest must label these as **Sionna-derived**, because Sionna RT 2.0.1 exposes `Paths.cir()` and `Paths.cfr()` as numeric outputs but does not provide built-in `plot_cir`/`plot_cfr` functions.
5. Confirm that multi-Rx-port CIR plots show magnitude but omit a single scalar phase when no unique phase exists. CFR phase is included only when the backend has a scalar single-Rx-port phase.

## E6 — Unified Experiment Bundle

1. With at least one calculation of each available type completed, click **Export Full Experiment ZIP**.
2. Inspect `configuration/project.json`, `configuration/experiment_manifest.json`, `scene/`, and the available `coverage/`, `mobility/`, `channel/`, `phy/` and `figures/` folders. The `figures/` folder must contain backend-generated PNG files and `figure_manifest.json`, not frontend SVG captures.
3. Confirm unavailable calculations are explicitly omitted and listed as unavailable; no new simulation should start during export.
4. Confirm `bundle_index.json` lists every entry in the ZIP except the index itself and the file count is consistent.

## E7 — Measurement vs Simulation Validation

1. Run a sampled Measurement Ray Trace with synthetic or anonymized measurement data so its experiment history stores `validationRows`.
2. Open **Experiments → Reports** and generate the HTML report. Confirm measured modem SS-RSRP and simulated total received power remain separately labelled and the report does not present them as calibrated equivalents.
3. In the per-run validation-metrics action, only select fields that represent the same physical quantity, reference plane, calibration and units. The exporter requires an explicit comparability confirmation.
4. Do **not** compare modem NR SS-RSRP with Sionna RT total received power as if they were equivalent. For this project, the report should retain the warning until a reference-signal/receiver measurement model has been implemented.

## E8 — Experiment Comparison

1. Create at least two completed experiments of the same calculation kind; keep one configuration identical and deliberately change one parameter in another run.
2. Select both in Run History and open **Compare**.
3. Confirm common numeric scalar/array summaries, structural metadata and warnings about differing fingerprints/kinds are included in the exported comparison ZIP.
4. Treat array summaries as descriptive only. They do not prove that spatial samples are aligned or scientifically equivalent.

## E9 — Reproducibility and Provenance

1. In Run History, use the provenance action on a completed run.
2. Confirm the JSON includes the saved configuration, parameters, results, replay request, timestamps, seed, package/platform data and SHA-256 hashes.
3. Verify that original uploaded source bytes are marked unavailable when the experiment store retained only identifiers/derived rows. Do not interpret a snapshot hash as a hash of the original CSV or scene archive.

## E10 — ML Dataset Export

1. Use a completed Mobility, Channel Analysis, PHY, Radio Map or Measurement experiment with saved sample-level rows.
2. Trigger **Export ML dataset** and choose a row source, input features, numeric target, missing-value policy and normalization.
3. When samples share a route, site, trajectory or other spatial grouping, select the corresponding group field. Confirm no group appears in more than one train/validation/test split.
4. Confirm the ZIP includes CSV, NPZ and JSON metadata with split counts, feature names/types, category encoding, missing-value decisions and preprocessing parameters.
5. Confirm imputation/scaling values are derived from training rows only. Truncation and unavailable legacy sample sources must be reported, not silently reconstructed.

## Local archive inspection in Colab

After downloading one or more bundles, the following cell can inspect the ZIP inventory and validate every embedded NPZ using NumPy:

```python
from pathlib import Path
from zipfile import ZipFile
import io
import numpy as np

for archive_path in Path('/content').glob('*.zip'):
    print(f'\\n{archive_path.name}')
    with ZipFile(archive_path) as archive:
        bad_member = archive.testzip()
        assert bad_member is None, f'Corrupt ZIP member: {bad_member}'
        names = archive.namelist()
        print(f'{len(names)} files')
        for name in names:
            if name.lower().endswith('.npz'):
                with np.load(io.BytesIO(archive.read(name)), allow_pickle=False) as data:
                    print(' ', name, {key: data[key].shape for key in data.files})
```

## Acceptance criteria

- Export buttons are enabled only when the required result exists, and each download completes without a browser error.
- ZIP and NPZ files open successfully; JSON metadata and numeric array dimensions are internally consistent.
- Missing results are omitted with explicit availability metadata, not fabricated.
- E7 scientific comparability warnings remain enforced; E8 comparisons carry interpretation warnings; E9 hash semantics are explicit; E10 group splits and training-only preprocessing show no leakage.
