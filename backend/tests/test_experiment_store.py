from __future__ import annotations

import pytest

from backend import experiment_store


def _isolated_store(monkeypatch, tmp_path):
    monkeypatch.setenv("SIONNA_RT_STUDIO_DATA_DIR", str(tmp_path))
    experiment_store.init_experiment_store()


def test_experiment_create_update_list_delete(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    created = experiment_store.create_experiment({
        "name": "Test link solve",
        "kind": "link_solve",
        "status": "running",
        "configuration": {"freqGhz": 3.4896, "maxDepth": 3},
        "parameters": {"tx": "tx_1"},
        "results": {},
        "seed": 42,
    })
    assert created["status"] == "running"
    assert len(created["configurationFingerprint"]) == 64
    assert created["seed"] == 42

    updated = experiment_store.update_experiment(created["id"], {
        "status": "done", "durationMs": 123.4,
        "results": {"numPaths": 7, "receivedPowerDbm": -81.2},
    })
    assert updated is not None
    assert updated["status"] == "done"
    assert updated["results"]["numPaths"] == 7
    updated = experiment_store.update_experiment(created["id"], {"configurationFingerprint": "a" * 64})
    assert updated is not None and updated["configurationFingerprint"] == "a" * 64
    assert experiment_store.list_experiments()[0]["id"] == created["id"]
    assert experiment_store.delete_experiment(created["id"]) is True
    assert experiment_store.list_experiments() == []


def test_presets_are_persistent_and_names_are_unique(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    preset = experiment_store.create_preset(
        "Campus n78", "Validated test configuration", {"freqGhz": 3.4896, "maxDepth": 5},
    )
    assert preset["configuration"]["maxDepth"] == 5
    assert preset["configurationFingerprint"]
    assert experiment_store.list_presets()[0]["id"] == preset["id"]
    with pytest.raises(ValueError, match="already exists"):
        experiment_store.create_preset("Campus n78", "duplicate", {"freqGhz": 3.5})
    assert experiment_store.delete_preset(preset["id"]) is True
    assert experiment_store.list_presets() == []


def test_json_payload_rejects_non_finite_values(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    with pytest.raises(ValueError, match="finite JSON"):
        experiment_store.create_experiment({
            "name": "bad", "kind": "bad", "configuration": {"value": float("nan")},
        })


def test_running_experiments_are_recovered_after_backend_restart(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    created = experiment_store.create_experiment({
        "name": "Interrupted run", "kind": "measurement_raytrace", "status": "running",
        "configuration": {"seed": 7}, "results": {"jobId": "mrt_test"},
    })
    experiment_store.init_experiment_store()  # simulate a new backend process opening the DB
    recovered = experiment_store.list_experiments()[0]
    assert recovered["id"] == created["id"]
    assert recovered["status"] == "error"
    assert "Backend restarted" in recovered["error"]


def test_oversized_replay_does_not_drop_experiment_record(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    created = experiment_store.create_experiment({
        "name": "Large scene solve", "kind": "link_solve", "status": "done",
        "configuration": {"freqGhz": 3.5}, "results": {"pathCount": 2},
        "replay": {"endpoint": "/api/solve", "body": {"buildings": "x" * (experiment_store.MAX_JSON_BYTES + 100)}},
    })
    assert created["replay"] is None
    assert "replayUnavailableReason" in created["results"]
    assert created["results"]["pathCount"] == 2


def _synthetic_radio_map_rows(count: int) -> list[dict]:
    # Same field set as RadioMapCell; synthetic values only.
    return [{
        "x": float(i), "y": float(-i), "z": 1.5, "powerDbm": -90.123456789 - i * 1e-4,
        "isLos": None, "sinr": 12.3456789, "servingTx": i % 8, "bestSinrTx": i % 8, "bestSinrDb": 10.987654321,
        "bestPathGainTx": i % 8, "pathGainDb": -120.123456789, "effectivePathLossDb": 120.123456789,
        "competingSectorCount": 7, "interferencePowerDbm": -95.123456789, "sirDb": 5.123456789,
        "inrDb": 4.123456789, "dominanceMarginDb": 3.123456789, "topInterfererTx": (i + 1) % 8,
        "topInterfererPowerDbm": -97.123456789, "topInterferenceSharePercent": 45.123456789, "metricValue": -90.1234,
    } for i in range(count)]


def test_oversized_radio_map_rows_are_trimmed_not_rejected(monkeypatch, tmp_path):
    # Regression: a 20k-cell radio-map summary (~11 MB) used to raise and the
    # whole experiment record was lost (HTTP 400, nothing in Experiments).
    _isolated_store(monkeypatch, tmp_path)
    rows = _synthetic_radio_map_rows(20_000)
    created = experiment_store.create_experiment({
        "name": "City radio map", "kind": "radio_map", "status": "done",
        "configuration": {"gridSize": 50}, "parameters": {"transmitterCount": 8},
        "results": {"mapId": "map-1", "cellCount": 42_000, "cells": rows, "stats": {"meanVal": -90.0}},
        "replay": {"endpoint": "/api/radiomap", "body": {"buildings": ["x" * 1024] * 9000}},
    })
    results = created["results"]
    assert results["mapId"] == "map-1"
    assert results["stats"] == {"meanVal": -90.0}
    trimmed = results["storageTrimmed"]["cells"]
    assert trimmed["original"] == 20_000
    assert 0 < trimmed["stored"] < 20_000
    assert len(results["cells"]) == trimmed["stored"]
    assert results["cells"][0] == rows[0]                      # leading prefix kept verbatim
    assert results["cells"][-1] == rows[trimmed["stored"] - 1]
    assert "replayUnavailableReason" in results
    assert experiment_store.list_experiments()[0]["id"] == created["id"]


def test_small_results_are_stored_unchanged(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    rows = _synthetic_radio_map_rows(100)
    created = experiment_store.create_experiment({
        "name": "Small map", "kind": "radio_map", "results": {"cells": rows},
    })
    assert created["results"]["cells"] == rows
    assert "storageTrimmed" not in created["results"]


def test_update_with_oversized_results_and_replay_keeps_the_run(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    created = experiment_store.create_experiment({"name": "Map", "kind": "radio_map", "status": "running"})
    updated = experiment_store.update_experiment(created["id"], {
        "status": "done",
        "results": {"cells": _synthetic_radio_map_rows(20_000)},
        "replay": {"body": {"buildings": ["x" * 1024] * 9000}},
    })
    assert updated is not None and updated["status"] == "done"
    assert updated["results"]["storageTrimmed"]["cells"]["original"] == 20_000
    assert "replayUnavailableReason" in updated["results"]


def test_non_finite_results_are_still_rejected(monkeypatch, tmp_path):
    _isolated_store(monkeypatch, tmp_path)
    with pytest.raises(ValueError):
        experiment_store.create_experiment({"name": "Bad", "kind": "x", "results": {"value": float("nan")}})
