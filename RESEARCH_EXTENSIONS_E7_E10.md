# Research Extensions E7–E10

This release adds saved-result validation, experiment comparison, provenance and ML dataset exports on top of E1–E6. All operations consume persisted experiment records and retained result arrays; they do not rerun Sionna RT.

## E7 — Measurement vs Simulation validation

`POST /api/research/validation/{experiment_id}` accepts `measuredField`, `simulatedField`, `units` and `comparabilityConfirmed`. It calculates residuals (`simulated - measured`), bias, MAE, RMSE, median absolute error, P90/P95 absolute error, and records excluded rows. The bundle includes JSON, CSV pairs and an SVG residual plot.

The user must explicitly confirm physical comparability. The exporter does not silently equate Sionna total received power with NR SS-RSRP. Matching units alone do not establish a matching physical quantity, reference plane or calibration.

## E8 — Experiment comparison

`POST /api/research/comparison` accepts 2–50 unique experiment IDs. The report compares common numeric scalars across configuration, parameters and results. For saved arrays it also compares array length/shape and aggregate statistics (count, mean, min, max, median, P90 and standard deviation) for numeric values, including numeric fields inside arrays of records. Categorical array fields expose category counts.

The report flags differing experiment kinds, missing/different configuration fingerprints and the absence of common numeric fields. Aggregated array summaries are not element-by-element scientific equivalence: align sample coordinates, units, RF settings and solver conditions before interpreting results.

## E9 — Reproducibility and provenance

`GET /api/research/provenance/{experiment_id}` exports the complete experiment snapshot persisted by the application: identity, status, timestamps, duration, seed, configuration, parameters, results and replay request. It includes SHA-256 hashes for the configuration, parameters, results, replay payload and complete embedded snapshot, plus Python/platform/package information.

The unified bundle now includes a separate provenance JSON for every selected experiment. Measurement dataset IDs/filenames and scene archive/session identifiers are recorded as source-artifact metadata. The current experiment store does not retain original uploaded CSV or scene archive bytes, so their byte-level SHA-256 values are explicitly marked unavailable rather than inferred from identifiers or derived results. GPU model, CUDA driver/runtime and active Mitsuba variant are not inferred by this portable exporter. A deployment may set `SIONNA_RT_STUDIO_GIT_COMMIT` to embed the exact source revision.

## E10 — ML dataset export

`GET /api/research/ml-dataset-schema/{experiment_id}` lists available saved row sources and flattened fields. `POST /api/research/ml-dataset/{experiment_id}` and the unified bundle accept a `rowSource` path and support all sample-level arrays retained in saved experiments, including:

- Measurement validation rows (`validationRows`)
- Mobility waypoints (`steps`)
- Channel Analysis sample locations (`locations`)
- NR PHY sweep points (`points`)
- Radio Map sample cells (`cells`)
- Link-matrix pairs (`solvedPairs`) and supported generic rows/samples/observations/paths

Nested objects are flattened to dotted feature names. Small numeric vectors are expanded to indexed fields. The app now retains compact, sample-level Mobility, Radio Map, Channel Analysis and PHY arrays in new experiment records while omitting large path/CIR/CFR payloads from this separate dataset-oriented copy; E1–E6's dedicated full-fidelity exports remain unchanged. Very large Mobility/Channel/PHY arrays are capped at 10,000 rows and Radio Map cells at 20,000 rows in experiment history, with original/stored/truncated counts retained. The exporter reports truncation. Older experiments whose original sample arrays were not saved cannot have those rows reconstructed after the fact.

The ML builder supports numeric and categorical features, one-hot encoding, `drop`/`impute` missing-value policies, and `none`/`standard`/`minmax` normalization. Imputation values, category vocabularies and normalization parameters are fitted from training rows only. Categorical values first seen outside training use an explicit `__UNKNOWN__` column. Group-aware splitting keeps each group in only one split and requires enough distinct groups to populate every positive-fraction split; it never falls back to a leaky random split or fits preprocessing on all data when training is empty. The export includes CSV, NPZ and JSON metadata, split/group counts and excluded source-row indices.

## Unified E7–E10 bundle

`POST /api/research/bundle` accepts selected experiment IDs and optional `validation` and `mlDataset` settings. It includes comparison for two or more selected experiments, per-experiment provenance for all selected experiments, and requested validation/ML outputs in one ZIP with a manifest.

## API testability

Research endpoints live in `backend/research_api.py`, isolated from Sionna/Mitsuba imports. This allows FastAPI route tests to exercise the actual HTTP contract without requiring a GPU runtime. The application mounts the same router in the production backend.

## Important compatibility notes

- The exporter reuses saved data only. It will explain when a legacy run contains summary values but no sample rows.
- A saved result array can be deliberately compacted for experiment history; use the dedicated E1–E6 exports when the complete detailed channel/path/mobility payload is required.
- Array-summary comparison is descriptive. It does not establish equivalent sample alignment or physical comparability.
- Provenance hashes identify the exact stored experiment snapshot and result JSON; they are not hashes of original upload bytes unless those bytes are explicitly retained and supplied by a trusted backend integration.
