"""Regression coverage for backend-native Sionna RT plot exports.

These tests use Matplotlib stand-ins for Sionna's returned Figure objects so
that the export pipeline is testable without a GPU or a Sionna RT installation.
The production capture calls the pinned Sionna RT RadioMap methods directly.
"""

from __future__ import annotations

import io
import json
import zipfile

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from PIL import Image

import backend.solver as solver


class _FakeRadioMap:
    num_tx = 2

    def __init__(self):
        self.calls = []

    @staticmethod
    def _figure(title: str):
        figure, axis = plt.subplots(figsize=(4, 3))
        axis.plot([0, 1, 2], [1, 2, 1])
        axis.set_title(title)
        axis.set_xlabel("Cell index")
        axis.set_ylabel("Metric")
        return figure

    def show(self, metric="path_gain", tx=None, show_tx=True, show_rx=False):
        self.calls.append(("show", metric, tx))
        return self._figure(f"Sionna radio map {metric} TX={tx}")

    def show_association(self, metric="path_gain", show_tx=True, show_rx=False):
        self.calls.append(("show_association", metric, None))
        return self._figure(f"Sionna TX association {metric}")

    def cdf(self, metric="path_gain", tx=None, bins=200):
        self.calls.append(("cdf", metric, tx))
        return self._figure(f"Sionna CDF {metric}"), np.array([0.0, 1.0]), np.array([0.5, 1.0])


def _assert_opaque_png(payload: bytes):
    assert payload.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(io.BytesIO(payload)) as image:
        assert image.format == "PNG"
        assert image.width > 100 and image.height > 100
        if image.mode == "RGBA":
            alpha = np.asarray(image.getchannel("A"))
            assert int(alpha.min()) == 255


def test_native_radio_map_capture_uses_sionna_figure_methods_and_exports_full_pngs():
    radio_map = _FakeRadioMap()
    assets = solver._native_radio_map_figure_assets(radio_map)

    # 3 metrics x (native heatmap + association + CDF), plus per-TX native
    # heatmaps and CDFs. There must be no frontend SVG/DOM dependency.
    assert len(assets) == 21
    assert sum(method == "show" and tx is None for method, _, tx in radio_map.calls) == 3
    assert sum(method == "show_association" for method, _, _ in radio_map.calls) == 3
    assert sum(method == "cdf" and tx is None for method, _, tx in radio_map.calls) == 3
    assert sum(method == "show" and tx is not None for method, _, tx in radio_map.calls) == 6
    assert sum(method == "cdf" and tx is not None for method, _, tx in radio_map.calls) == 6

    by_name = {asset["name"]: asset for asset in assets}
    assert "radio_map_rss_all_tx_max.png" in by_name
    assert "tx_association_sinr.png" in by_name
    assert "radio_map_cdf_path_gain_all_tx_max.png" in by_name
    assert "radio_map_path_gain_tx_01.png" in by_name
    assert "radio_map_cdf_sinr_tx_01.png" in by_name
    assert all(asset["source"] == "sionna-rt-native" for asset in assets)
    assert all(asset["apiMethod"] in {"RadioMap.show", "RadioMap.show_association", "RadioMap.cdf"} for asset in assets)
    for asset in assets:
        _assert_opaque_png(asset["data"])


def test_channel_figures_are_generated_from_sionna_paths_cir_and_cfr_values():
    taps = [
        {"pathIndex": 1, "delayNs": 25.0, "receivedPowerDbm": -92.0, "phaseDeg": 12.0},
        {"pathIndex": 0, "delayNs": 5.0, "receivedPowerDbm": -70.0, "phaseDeg": -20.0},
    ]
    cfr = {
        "frequencyOffsetHz": [-30e6, -15e6, 0.0, 15e6, 30e6],
        "magnitudeDb": [-8.0, -4.0, -1.0, -4.5, -9.0],
        "phaseDeg": [-100.0, -50.0, 0.0, 55.0, 110.0],
    }
    assets = solver._channel_figure_assets(
        taps, cfr, cell_index=12, tx_index=1, tx_name="TX-N78", tx_power_dbm=30.0, role="serving"
    )
    assert {asset["apiMethod"] for asset in assets} == {"Paths.cir", "Paths.cfr"}
    assert len(assets) == 2
    assert all(asset["source"] == "sionna-rt-derived" for asset in assets)
    assert any("not a Sionna RT built-in plotting method" in asset.get("note", "") for asset in assets)
    for asset in assets:
        _assert_opaque_png(asset["data"])


def test_radio_map_figure_assets_are_available_to_e5_and_e6_zip_exports():
    original_cache = solver._RADIO_MAP_CACHE.copy()
    original_bytes = solver._RADIO_MAP_CACHE_BYTES
    key = None
    try:
        assets = solver._native_radio_map_figure_assets(_FakeRadioMap())
        key = solver._cache_radio_map(
            np.array([[0.0, 0.0, 1.5]], dtype=np.float32),
            np.array([[1e-8]], dtype=np.float32),
            np.array([[1e-9]], dtype=np.float32),
            np.array([[2.0]], dtype=np.float32),
            [{"id": "tx-test", "name": "Test TX"}],
            5.0,
            map_id="figure-export-test",
            figure_assets=assets,
        )
        payload = solver.get_radio_map_figure_assets(key)
        assert payload["figureCount"] == len(assets)
        assert payload["figures"][0]["dataBase64"]

        archive_bytes = solver.export_radio_map_figures_zip(key)
        with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
            assert archive.testzip() is None
            names = archive.namelist()
            assert "figure_manifest.json" in names
            assert any(name.endswith("radio_map_rss_all_tx_max.png") for name in names)
            manifest = json.loads(archive.read("figure_manifest.json"))
            assert manifest["mapId"] == key
            assert manifest["imagePolicy"].startswith("Backend Matplotlib PNGs only")
            first_png = next(name for name in names if name.endswith(".png"))
            _assert_opaque_png(archive.read(first_png))
    finally:
        solver._RADIO_MAP_CACHE.clear()
        solver._RADIO_MAP_CACHE.update(original_cache)
        solver._RADIO_MAP_CACHE_BYTES = original_bytes


def test_numeric_radio_map_cache_is_preserved_when_figure_budget_is_exceeded(monkeypatch):
    monkeypatch.setattr(solver, "_RADIO_MAP_FIGURE_ASSET_LIMIT", 8)
    original_cache = solver._RADIO_MAP_CACHE.copy()
    original_bytes = solver._RADIO_MAP_CACHE_BYTES
    try:
        key = solver._cache_radio_map(
            np.array([[0.0, 0.0, 1.5]], dtype=np.float32),
            np.array([[1e-8]], dtype=np.float32),
            np.array([[1e-9]], dtype=np.float32),
            np.array([[2.0]], dtype=np.float32),
            [{"id": "tx-test", "name": "Test TX"}],
            5.0,
            map_id="figure-budget-test",
            figure_assets=[{"name": "too_big.png", "data": b"x" * 9}],
        )
        assert key == "figure-budget-test"
        data = solver.get_radio_map_tx_data(key, 0)
        assert np.allclose(data["pathGain"], [1e-8])
        assert solver.get_radio_map_figure_assets(key)["figureCount"] == 0
    finally:
        solver._RADIO_MAP_CACHE.clear()
        solver._RADIO_MAP_CACHE.update(original_cache)
        solver._RADIO_MAP_CACHE_BYTES = original_bytes


def test_latest_channel_analysis_replaces_old_derived_figures_without_removing_native_radio_maps():
    original_cache = solver._RADIO_MAP_CACHE.copy()
    original_bytes = solver._RADIO_MAP_CACHE_BYTES
    try:
        native = {
            "name": "radio_map_rss_all_tx_max.png",
            "source": "sionna-rt-native",
            "data": b"native-png",
        }
        solver._cache_radio_map(
            np.array([[0.0, 0.0, 1.5]], dtype=np.float32),
            np.array([[1e-8]], dtype=np.float32),
            np.array([[1e-9]], dtype=np.float32),
            np.array([[2.0]], dtype=np.float32),
            [{"id": "tx-test", "name": "Test TX"}],
            5.0,
            map_id="figure-replace-test",
            figure_assets=[native],
        )
        solver._append_radio_map_figure_assets("figure-replace-test", [
            {"name": "channel_cir_old.png", "source": "sionna-rt-derived", "data": b"old"},
        ])
        solver._append_radio_map_figure_assets("figure-replace-test", [
            {"name": "channel_cir_latest.png", "source": "sionna-rt-derived", "data": b"latest"},
        ])
        assets = solver._get_cached_radio_map("figure-replace-test")["figureAssets"]
        names = {asset["name"] for asset in assets}
        assert "radio_map_rss_all_tx_max.png" in names
        assert "channel_cir_latest.png" in names
        assert "channel_cir_old.png" not in names
        # A successful latest analysis with no renderable paths must also clear
        # channel plots from an earlier analysis while preserving native maps.
        solver._append_radio_map_figure_assets("figure-replace-test", [])
        assets = solver._get_cached_radio_map("figure-replace-test")["figureAssets"]
        assert {asset["name"] for asset in assets} == {"radio_map_rss_all_tx_max.png"}
    finally:
        solver._RADIO_MAP_CACHE.clear()
        solver._RADIO_MAP_CACHE.update(original_cache)
        solver._RADIO_MAP_CACHE_BYTES = original_bytes
