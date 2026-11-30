# SionnaRTStudio E1-E10 corrective release verification

> **Note (2026-11-30):** the Colab notebook launchers referenced below were removed because Colab deprecated the kernel port proxy they used. Run the project with `./studio.sh --colab` (or `./run.sh` with a local GPU); see [`GOOGLE_COLAB_LAUNCHER.md`](docs/GOOGLE_COLAB_LAUNCHER.md). The steps below are kept as the historical test record.


This archive contains the complete E1-E6 research export implementation and the integrated E7-E10 extensions, including the corrective updates to experiment comparison, provenance, sample-level dataset selection and export, backend API tests, and the Experiment panel integration.

## Implemented corrections

- **E8 experiment comparison:** compares common scalar values and structural summaries of persisted arrays, including shape/count, numeric summaries and categorical counts. It warns when experiment kinds or configuration fingerprints differ. Array summaries are descriptive and do not claim sample-by-sample alignment.
- **E9 provenance:** records the full persisted experiment snapshot and SHA-256 hashes for the configuration, parameters, results, replay payload and snapshot. Scene/measurement source identifiers are recorded. Original uploaded scene/CSV bytes are not stored by the experiment store, so their content hashes are explicitly marked unavailable rather than fabricated.
- **E10 dataset export:** supports saved row arrays including measurement validation rows, Mobility steps, Channel Analysis locations, PHY points, Radio Map cells and other retained sample arrays. Nested structures are flattened to feature fields. Group-aware splits require enough distinct groups and do not silently fall back to random row splits. Imputation, category vocabularies and normalization are fitted on training data only.
- **Experiment retention:** compact sample-level arrays are retained for supported experiment types to make later dataset export possible. Large path/CIR/CFR payloads remain available through the dedicated E1-E6 exports rather than being duplicated in this ML-oriented copy. Legacy experiments cannot recover sample rows that were never persisted.
- **API/UI:** research routes are isolated in `backend/research_api.py` for GPU-independent API tests, mounted in the production FastAPI app, and exposed through the Experiment panel.

## Verification performed for this archive

- Backend test suite: **311 passed, 12 subtests passed**.
- FastAPI research API tests: included in the backend suite and passing.
- Python source import/compilation: exercised by the test suite.
- TypeScript syntax transpilation: passed for `src/api.ts`, `src/components/ExperimentPanel.tsx`, `src/lib/experimentLogging.ts`, and `scripts/check-research-export.ts`.
- ZIP integrity and SHA-256: verified after archive creation.

## Verification not completed

- Full TypeScript type-check (`npm run lint`) and Vite production build were **not verified**. The available `node_modules` tree was incomplete and lacked standard type packages (including Node, Three.js and Leaflet definitions). An offline reinstall also could not complete because the npm cache did not contain `yallist@3.1.1`; the package registry was unavailable in this environment. Run `npm ci`, `npm run lint` and `npm run build` in an environment with npm registry access before publishing or pushing this release.

## Important scientific limitations

- E7 requires explicit user confirmation that measured and simulated fields represent the same physical quantity, reference plane, calibration and units. Sionna total received power must not be automatically treated as NR SS-RSRP.
- E8 array statistics do not prove spatial/sample alignment or physical equivalence.
- E9 hashes the persisted experiment snapshot; original source file bytes are hashed only when a trusted integration retains and supplies those bytes.
- E10 can export only sample-level records actually retained in an experiment. It reports unavailable/truncated sources rather than synthesizing missing records.

No new Sionna RT simulation is launched by E7-E10 exports; these features operate on persisted experiment data.


## Colab test dependency correction

The backend API integration tests use `fastapi.testclient.TestClient`. The installed Starlette version requires the `httpx2` package, so `backend/requirements-test.txt` now declares both `pytest` and `httpx2`. The Colab verification cell checks both imports and installs the test requirements before collecting `backend/tests`. These are test-only dependencies and are not added to the runtime requirements.


## Colab workflow and export-audit corrections

- Added the ZIP-only Colab launcher referenced by the README and `docs/GOOGLE_COLAB_LAUNCHER.md`. It accepts one complete source ZIP, does not clone or pull GitHub, preserves the project-local experiment database directory when replacing the source within the same runtime, and keeps Google Drive persistence opt-in (off by default).
- The verification cell now discovers and runs every `check:*` script declared in `package.json`, including `check:research-export`, in addition to backend pytest, TypeScript and the production build. It installs the test-only `pytest` + `httpx2` dependencies into the project `.venv` when needed.
- E1 and E6 now share one tested per-transmitter Mobility array builder. Legacy/single-transmitter waypoints with serving-TX scalar metrics but no `perTx` array retain a `[waypoint, 1]` per-TX column rather than becoming an empty `[waypoint, 0]` matrix in the unified bundle.
- E5/E6 figure export now collects backend-generated Sionna RT Matplotlib figures and Paths-derived channel plots; frontend SVG/DOM/canvas chart capture has been removed. The E6 manifest records figure provenance and export warnings.
- Added `docs/testing/colab/RESEARCH_EXPORTS_E1_E10_COLAB_TEST.md` with step-by-step functional acceptance tests for E1–E10, archive inspection and scientific interpretation constraints.
- Updated the indoor-placement source-contract assertion that still expected an obsolete “Phase 8” label; it now checks the actual indoor coordinate-frame and shared-mobility guidance rendered by the Trajectory panel. The corrected contract check passes against the current UI source.

The ZIP-only notebook and source changes have been syntax/structure checked in this packaging environment. A full runtime execution of the notebook, GPU-based Sionna RT solves, browser download flows and the end-to-end Colab acceptance checklist still require a Colab session. Do not treat those interactive checks as completed until they pass there.


## Native Sionna RT plot export correction

- The pinned Sionna RT 2.0.1 `PlanarRadioMap` API returns Matplotlib figures from `show(metric, tx)`, `show_association(metric)`, and `cdf(metric, tx, bins)`. The backend now calls those methods on the actual `RadioMapSolver` result and saves the returned Figure objects to opaque PNG files. Aggregate maps/CDFs and association maps are captured for path gain, RSS and SINR; per-transmitter maps and CDFs are included for up to eight transmitters.
- The E5 button downloads figures directly from the backend. E6 includes the same assets and a figure provenance manifest. Frontend SVG/DOM/canvas extraction helpers have been removed from the research export utility.
- Sionna RT 2.0.1 `Paths.cir()` and `Paths.cfr()` return numerical channel responses, not plotting figures. CIR/CFR PNGs are therefore rendered server-side from those native arrays and are explicitly labelled `sionna-rt-derived`, not falsely labelled as built-in Sionna plots. Multi-Rx-port phase is omitted when it has no unique scalar interpretation.
- Figure generation is bounded and optional. Failure/size limits on image generation do not modify or block the existing numeric CSV/JSON/NPZ exports.
- Local unit tests exercise figure serialization, source-method provenance, opaque PNG output, API bundle packaging and preservation of numeric map-cache data. Full GPU-backed Sionna RT plot generation and the browser download flows still require the user's Colab runtime verification.

### Local verification for the native-figure patch

- Backend tests excluding `backend/tests/test_research_api.py`: **311 passed, 12 subtests passed**. The omitted API module uses Starlette `TestClient`; this packaging runtime does not have its test-only `httpx2` dependency. The project Colab launcher still installs `backend/requirements-test.txt` before collecting the full suite.
- Five focused figure regressions passed: native RadioMap function invocation, non-transparent PNG serialization, Paths-derived CIR/CFR provenance, E5/E6 ZIP/manifest contents, numeric-cache preservation, and latest-analysis replacement behavior.
- `python -m compileall -q backend`: passed.
- TypeScript syntax transpilation for `src/api.ts`, `src/components/ExportPanel.tsx`, `src/utils/researchExport.ts`, and `scripts/check-research-export.ts`: passed. Full `tsc --noEmit` and Vite build were not run successfully in this packaging runtime because frontend dependencies/types are not installed; the global `tsc` reports missing React/Three/Node/Vite type packages.
- ZIP-only notebook: JSON and all Python code-cell syntax checks passed.
- The local runtime does not include Mitsuba, Dr.Jit or Sionna RT, so native GPU radio-map plot generation and the browser E5/E6 downloads remain to be accepted in Colab.

## Follow-up: Colab project-check corrections (2026-11-16)

The latest Colab run confirmed that the backend suite now collects and passes (**316 passed, 12 subtests passed**), and the frontend TypeScript check and Vite production build pass. Two independent `check:*` failures remained:

- `check:antenna-rf` exposed a real validation defect: `buildPlanarArrayPreview()` truncated dimensions before checking integrality, so a value such as `1.2` was silently accepted as `1`. The helper now validates the raw dimensions with `Number.isInteger()` before using them; the existing fractional-dimension regression assertion is retained.
- `check:research-export` used a stale, overly narrow regular expression that expected `radio_map.show(metric=metric)` without the actual explicit `tx`, `show_tx`, and `show_rx` arguments. The contract check now asserts the actual Sionna RT 2.0.1 calls and arguments for `show`, `show_association`, and `cdf`.

Local follow-up checks: antenna helper runtime validation rejected six invalid dimension cases and retained a valid 8x4 array; the antenna/RF integration source-contract check passed; all modified TypeScript files transpiled without syntax diagnostics; and the revised Sionna native-plot call patterns matched the production solver source. The complete npm check chain still needs to be rerun in Colab because this packaging container could not complete `npm ci` from the package registry.
