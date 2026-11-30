# Research exports

SionnaRTStudio provides exports for the latest results held by the active UI session. Export actions do not launch new Sionna RT solves; they serialize already-computed data. If an analysis has not been run in the current session, its files are omitted from the unified experiment bundle and listed as unavailable in the manifest.

## Formats

- **Mobility:** complete JSON, waypoint/TX CSV, propagation-path CSV, A3 handover CSV, and NPZ numeric arrays. NPZ arrays use `[waypoint, xyz]`, `[waypoint, transmitter]`, or `[path]` axes as documented in embedded metadata. Floating-point missing values are `NaN`; integer index missing values are `-1`; LOS flags use `1=LOS`, `0=NLOS`.
- **Coverage:** complete radio-map JSON, per-cell CSV and NPZ numeric layers; sector report JSON and radial-profile CSV; dominant-interference matrix JSON and pair CSV. Coordinates are identified as ENU or canonical indoor scene-local metres.
- **Channel analysis:** full response JSON, per-path CSV and NPZ arrays for CIR taps, CFR frequency offsets/magnitude/phase, and path delay/power/loss. Link offsets and lengths are retained in metadata.
- **NR PHY:** complete result/configuration JSON, sweep CSV, and NPZ arrays for Eb/N0 or link-budget offset, BER/BLER, confidence intervals, goodput and error/block counts.
- **Figures:** visible SVG plots and browser-rendered PNG copies. SVG is the vector source; PNG generation depends on browser SVG rasterization support.
- **Unified bundle:** ZIP with configuration, manifest, available mobility/coverage/channel/PHY results, scene/path data, figures, and an index. It never fabricates missing results or reruns simulations.

## Reproducibility and interpretation

Every export includes schema identifiers and relevant units/configuration where available. Indoor coordinates are not mislabeled as geographic coordinates. The NR PHY export preserves normalized versus absolute channel mode and the sweep-axis meaning. Sionna RT received-power values are not relabeled as NR RSRP.

## Validation

Run `npm run check:research-export` to validate ZIP/NPZ container signatures and metadata encoding. Run the backend suite with `pytest -q backend/tests`. Run `npm run lint` and `npm run build` after installing the project's locked npm dependencies.
