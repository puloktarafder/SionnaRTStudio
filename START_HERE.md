# SionnaRTStudio — 3D Wireless Digital Twin and Research Platform

SionnaRTStudio is a browser-based research environment built around NVIDIA Sionna RT. It combines an interactive 3D scene, GPU ray tracing, radio coverage and channel analysis, NR PHY link-level experiments, field-measurement processing, and experiment management.

This is the public fork [alexandarM/SionnaRTStudio](https://github.com/alexandarM/SionnaRTStudio), derived from [SionnaRTStudio by Pulok Tarafder](https://github.com/puloktarafder/SionnaRTStudio). The upstream project and its original author remain credited. See [`FORK_AND_ATTRIBUTION.md`](FORK_AND_ATTRIBUTION.md) for attribution and citation guidance.

## Recommended: local frontend + Google Colab GPU

```bash
./setup.sh                       # once (frontend dependencies; a local GPU is not required)
uv tool install google-colab-cli # once; sign in on first use
./studio.sh --colab              # Ctrl+C stops everything, including the Colab VM
```

The 3D workspace runs locally, and Sionna RT runs on a Colab GPU over SSH. Data stays in
`./data`. With a local NVIDIA GPU, `./run.sh` runs everything locally instead.

The former Colab notebook launchers were removed because Colab deprecated the kernel
port proxy they used to open the UI. See
[`docs/GOOGLE_COLAB_LAUNCHER.md`](docs/GOOGLE_COLAB_LAUNCHER.md).


## Documentation

- [`README.md`](README.md) — full overview, installation, usage, architecture, tests, and troubleshooting.
- [`docs/GOOGLE_COLAB_LAUNCHER.md`](docs/GOOGLE_COLAB_LAUNCHER.md) — Colab GPU via `studio.sh --colab`, and why the notebooks were removed.
- [`FORK_AND_ATTRIBUTION.md`](FORK_AND_ATTRIBUTION.md) — upstream origin, fork-specific additions, and citation guidance.
- [`docs/`](docs/) — detailed guides for radio coverage, channel analysis, field measurements, geospatial alignment, NR PHY, ray tracing, reproducibility, overlays, and experiment management.


## Testing

See [`docs/testing/README.md`](docs/testing/README.md) for automated checks, Colab acceptance procedures, and guidance for using anonymized test data.
