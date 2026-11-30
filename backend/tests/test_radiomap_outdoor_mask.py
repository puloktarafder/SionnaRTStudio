"""Outdoor-only radio-map statistics (cells inside building footprints excluded). Synthetic data."""
from __future__ import annotations

import numpy as np
import pytest

from backend.radio_analysis import building_interior_mask

SQUARE = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)]


def test_interior_mask_classifies_inside_outside_and_edge():
    cells = np.array([[5.0, 5.0], [15.0, 5.0], [10.0, 5.0], [-1.0, -1.0]])
    mask = building_interior_mask(cells, [SQUARE])
    assert mask.tolist() == [True, False, True, False]  # an edge counts as inside


def test_interior_mask_handles_invalid_and_degenerate_footprints():
    bowtie = [(20.0, 0.0), (30.0, 10.0), (30.0, 0.0), (20.0, 10.0)]  # self-intersecting
    cells = np.array([[22.0, 5.0], [5.0, 5.0], [50.0, 50.0]])
    mask = building_interior_mask(cells, [bowtie, [(0.0, 0.0), (1.0, 1.0)], SQUARE])
    assert mask.tolist() == [True, True, False]
    assert building_interior_mask(np.zeros((0, 2)), [SQUARE]).shape == (0,)
    assert not building_interior_mask(cells, []).any()


def test_outdoor_only_statistics_exclude_indoor_cells(monkeypatch):
    """Integration through solve_radiomap with a fake RadioMapSolver."""
    import sys
    from types import ModuleType, SimpleNamespace

    import backend.solver as solver_module
    from backend.models import BuildingFootprint, ENUVector, RadioMapRequest, Transmitter
    from backend.tests.test_indoor_radiomap import FakeArray, FakeScene, FakeTx

    scene = FakeScene()
    scene.tx_array = FakeArray(num_rows=1, num_cols=1)
    scene.transmitters["app_tx_1"] = FakeTx(name="app_tx_1", position=(-50.0, -50.0, 30.0), orientation=(0, 0, 0), power_dbm=30.0)
    building = BuildingFootprint(
        id="b1", enuPoints=[ENUVector(x=x, y=y, z=0.0) for x, y in SQUARE], height=12.0, category="building",
    )
    tx = Transmitter(id="tx-1", name="TX 1", enu=ENUVector(x=-50.0, y=-50.0, z=30.0), height=30.0,
                     heightReference="scene_z", powerDbm=30.0, antennaArraySize=(1, 1))

    # Four cells: two inside the footprint (no rays -> zero power), two outside.
    centers = np.array([[2.0, 2.0, 1.5], [8.0, 8.0, 1.5], [20.0, 20.0, 1.5], [-20.0, -20.0, 1.5]], dtype=np.float32)
    rss_w = np.array([[0.0, 0.0, 1e-12, 1e-11]], dtype=np.float32)  # -90 dBm, -80 dBm outside

    class FakeRadioMapSolver:
        def __call__(self, active_scene, **kwargs):
            return SimpleNamespace(cell_centers=centers, path_gain=rss_w / 1.0, rss=rss_w, sinr=rss_w * 1e12)

    fake_sionna = ModuleType("sionna")
    fake_rt = ModuleType("sionna.rt")
    fake_rt.RadioMapSolver = FakeRadioMapSolver
    fake_sionna.rt = fake_rt
    monkeypatch.setitem(sys.modules, "sionna", fake_sionna)
    monkeypatch.setitem(sys.modules, "sionna.rt", fake_rt)

    def run(exclude: bool):
        request = RadioMapRequest(txs=[tx], buildings=[building], freqGhz=3.5, gridSize=10.0, gridHeight=1.5,
                                  coverageThresholdDb=-100.0, excludeBuildingInteriors=exclude)
        return solver_module.solve_radiomap(
            request, scene_override=scene, device_positions={"tx-1": [-50.0, -50.0, 30.0]},
            devices_prepared=True, prepared_tx_names=["app_tx_1"],
        )

    full = run(False)
    outdoor = run(True)

    assert full.stats.areaScope == "full_grid"
    assert full.stats.servedPercent == pytest.approx(50.0)      # 2 of 4 cells
    assert all(cell.insideBuilding is None for cell in full.cells)

    assert outdoor.stats.areaScope == "outdoor_only"
    assert outdoor.stats.excludedIndoorCells == 2
    assert outdoor.stats.totalGridCells == 4
    assert outdoor.stats.count == 2
    assert outdoor.stats.servedPercent == pytest.approx(100.0)  # 2 of 2 outdoor cells
    assert [cell.insideBuilding for cell in outdoor.cells] == [True, True, False, False]
    assert len(outdoor.cells) == 4                               # per-cell data stays complete
    assert outdoor.associationStats["rss"][0]["percentOfAllCells"] == pytest.approx(100.0)
