"""RSRP-equivalent model and model-vs-measurement error statistics (synthetic data)."""
import math
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from pydantic import ValidationError

from backend.models import ENUVector, MeasurementRayTraceRequest, RsrpEquivalentModel, SolverOptions, Transmitter
from backend.research_extensions import error_statistics, validation_report
from backend.rsrp_model import resolve_rsrp_model, rsrp_equivalent_dbm


class ResolveRsrpModelTests(unittest.TestCase):
    def test_nr_fr1_100mhz_30khz_uses_273_prb(self):
        resolved = resolve_rsrp_model(RsrpEquivalentModel(channelBandwidthMhz=100, subcarrierSpacingKhz=30))
        self.assertEqual(resolved["numPrb"], 273)
        self.assertEqual(resolved["numResourceElements"], 3276)
        self.assertAlmostEqual(resolved["perResourceElementOffsetDb"], -10 * math.log10(3276), places=9)
        self.assertEqual(resolved["numPrbSource"], "TS 38.104 Table 5.3.2-1")
        self.assertAlmostEqual(rsrp_equivalent_dbm(-80.0, resolved), -80.0 - 35.1534, places=3)

    def test_lte_20mhz_uses_100_prb(self):
        resolved = resolve_rsrp_model(RsrpEquivalentModel(resourceGrid="lte", channelBandwidthMhz=20, subcarrierSpacingKhz=15))
        self.assertEqual(resolved["numPrb"], 100)
        self.assertAlmostEqual(resolved["perResourceElementOffsetDb"], -10 * math.log10(1200), places=9)

    def test_epre_reference_has_no_bandwidth_term(self):
        resolved = resolve_rsrp_model(RsrpEquivalentModel(txPowerReference="per_resource_element", ueAntennaGainDbi=-2, ueLossDb=3))
        self.assertIsNone(resolved["numResourceElements"])
        self.assertAlmostEqual(resolved["totalOffsetDb"], -5.0)

    def test_explicit_prb_and_ue_terms(self):
        resolved = resolve_rsrp_model(RsrpEquivalentModel(numPrb=51, ueAntennaGainDbi=1.5, ueLossDb=4.0))
        self.assertEqual(resolved["numPrbSource"], "explicit numPrb")
        self.assertAlmostEqual(resolved["totalOffsetDb"], -10 * math.log10(612) + 1.5 - 4.0, places=9)

    def test_invalid_configurations_are_rejected(self):
        with self.assertRaises(ValidationError):
            RsrpEquivalentModel()  # total power needs bandwidth or N_PRB
        with self.assertRaises(ValueError):
            resolve_rsrp_model(RsrpEquivalentModel(resourceGrid="lte", channelBandwidthMhz=7))
        with self.assertRaises(ValueError):
            resolve_rsrp_model(RsrpEquivalentModel(channelBandwidthMhz=33, subcarrierSpacingKhz=30))

    def test_no_path_has_no_equivalent(self):
        resolved = resolve_rsrp_model(RsrpEquivalentModel(numPrb=10))
        self.assertIsNone(rsrp_equivalent_dbm(None, resolved))


class ErrorStatisticsTests(unittest.TestCase):
    def test_known_values(self):
        measured = [-90.0, -95.0, -100.0, -105.0]
        simulated = [-88.0, -96.0, -97.0, -104.0]  # residuals +2, -1, +3, +1
        stats = error_statistics(measured, simulated)
        self.assertEqual(stats["count"], 4)
        self.assertAlmostEqual(stats["bias"], 1.25)
        self.assertAlmostEqual(stats["stdError"], math.sqrt(((0.75) ** 2 + (2.25) ** 2 + (1.75) ** 2 + (0.25) ** 2) / 3))
        self.assertAlmostEqual(stats["rmse"], math.sqrt((4 + 1 + 9 + 1) / 4))
        self.assertAlmostEqual(stats["mae"], 1.75)
        # rmse² = bias² + population variance
        population_var = stats["stdError"] ** 2 * 3 / 4
        self.assertAlmostEqual(stats["rmse"] ** 2, stats["bias"] ** 2 + population_var)
        self.assertGreater(stats["pearsonR"], 0.9)

    def test_small_samples(self):
        self.assertIsNone(error_statistics([], [])["bias"])
        one = error_statistics([-90.0], [-91.0])
        self.assertEqual(one["bias"], -1.0)
        self.assertIsNone(one["stdError"])
        self.assertIsNone(one["pearsonR"])

    def test_validation_report_uses_shared_statistics(self):
        rows = [{"m": -90, "s": -88}, {"m": -95, "s": -96}, {"m": -100, "s": None}]
        report = validation_report(rows, "m", "s", "dBm", comparability_confirmed=True)
        self.assertEqual(report["metrics"]["count"], 2)
        self.assertIn("stdError", report["metrics"])
        self.assertIn("pearsonR", report["metrics"])
        self.assertEqual(len(report["excludedRows"]), 1)


class MeasurementRayTraceRsrpTests(unittest.TestCase):
    """Needs the full backend environment (Sionna/Mitsuba import chain)."""

    def setUp(self):
        from backend.measurement_matching import build_radio_identity_profiles
        from backend.measurement_validation import parse_measurement_csv, store_measurement_dataset
        csv_text = (
            "timestamp_utc,rat,pci,band,arfcn,cell_id,anchor_pci,earfcn,rsrp_dbm,rsrq_db,sinr_db,lat,lon,position_source\n"
            "2025-01-01T13:00:00Z,NR5G-NSA,17,78,640000,AB12CD,23,1300,-83,-10,13,12.345000,-45.678000,synthetic_test_fixture\n"
            "2025-01-01T13:00:04Z,NR5G-NSA,17,78,640000,AB12CD,23,1300,-86,-11,10,12.345100,-45.678100,synthetic_test_fixture\n"
            "2025-01-01T13:00:08Z,NR5G-NSA,17,78,640000,AB12CD,23,1300,-91,-13,5,12.345300,-45.678300,synthetic_test_fixture\n"
        )
        self.dataset = parse_measurement_csv("sample.csv", csv_text)
        store_measurement_dataset(self.dataset)
        self.profile = next(p for p in build_radio_identity_profiles(self.dataset) if p["pci"] == 17)

    def tearDown(self):
        from backend.measurement_validation import clear_measurement_store
        clear_measurement_store()

    def _run(self, rsrp_model=None, rx_array=(1, 1)):
        from backend.measurement_simulation import run_measurement_location_raytrace
        tx = Transmitter(id="tx_test", name="Test TX", enu=ENUVector(x=0, y=0, z=25), height=25,
                         heightReference="scene_z", powerDbm=46, antennaArraySize=(1, 1), frequencyBand="n78")
        req = MeasurementRayTraceRequest(
            anchorLatitude=12.345, anchorLongitude=-45.678,
            sceneBounds={"xMin": -1000, "xMax": 1000, "yMin": -1000, "yMax": 1000},
            profileId=self.profile["profileId"], tx=tx, buildings=[], freqGhz=3.5, maxDepth=3,
            options=SolverOptions(), materials=[], rxHeightM=1.5, sampleCount=3, rxArraySize=rx_array,
            rsrpModel=rsrp_model,
        )
        metrics = SimpleNamespace(totalRxPowerDbm=-81.5, losStatus="LOS", numPaths=3, rmsDelaySpreadNs=45.0,
                                  strongestPathPowerDbm=-84.0, strongestPathType="LOS")
        with patch("backend.measurement_simulation.build_scene", return_value=object()), \
             patch("backend.measurement_simulation._device_z", return_value=25.0), \
             patch("backend.measurement_simulation._set_tx_array", return_value=1), \
             patch("backend.measurement_simulation._set_rx_array", return_value=1), \
             patch("backend.measurement_simulation._beam_target", return_value=[0, 100, 25]), \
             patch("backend.measurement_simulation._solve_batched", return_value=[[([object()], 0.0)] for _ in range(3)]), \
             patch("backend.measurement_simulation._channel_metrics", return_value=metrics):
            return run_measurement_location_raytrace(self.dataset["datasetId"], req)

    def test_without_model_behaviour_is_unchanged(self):
        result = self._run()
        self.assertIsNone(result["rsrpEquivalentErrorStatistics"])
        self.assertNotIn("rsrpEquivalentModel", result["rfConfiguration"])
        self.assertNotIn("rsrpEquivalentDbm", result["results"][0])
        self.assertTrue(any("no residual/RMSE is computed" in w for w in result["warnings"]))

    def test_model_adds_per_row_equivalent_residual_and_statistics(self):
        model = RsrpEquivalentModel(channelBandwidthMhz=100, subcarrierSpacingKhz=30, ueLossDb=3.0)
        result = self._run(model)
        offset = -10 * math.log10(3276) - 3.0
        for row in result["results"]:
            self.assertAlmostEqual(row["rsrpEquivalentDbm"], -81.5 + offset, places=9)
            self.assertAlmostEqual(row["rsrpEquivalentErrorDb"], row["rsrpEquivalentDbm"] - row["measuredRsrpMedianDbm"], places=9)
        stats = result["rsrpEquivalentErrorStatistics"]
        errors = [row["rsrpEquivalentErrorDb"] for row in result["results"]]
        self.assertEqual(stats["count"], 3)
        self.assertAlmostEqual(stats["bias"], sum(errors) / 3, places=9)
        self.assertEqual(result["rfConfiguration"]["rsrpEquivalentModel"]["numPrb"], 273)
        self.assertNotEqual(result["configurationFingerprint"], self._run()["configurationFingerprint"])
        self.assertFalse(any("no residual/RMSE is computed" in w for w in result["warnings"]))

    def test_multi_port_rx_warns_about_mrc_bias(self):
        result = self._run(RsrpEquivalentModel(numPrb=273), rx_array=(2, 1))
        self.assertTrue(any("ideal MRC" in w for w in result["warnings"]))


if __name__ == "__main__":
    unittest.main()
