"""Offline OSM file import: synthetic data only (no real coordinates/datasets)."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from backend.osm_file_import import (
    Bounds,
    OsmFileImportError,
    detect_format,
    import_osm_file,
    way_matches,
)

# Synthetic grid around (10.0, 20.0). The selection box is 10.000-10.010 /
# 20.000-20.010; everything at 10.05+ lies outside it.
_SYNTHETIC_OSM_XML = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="synthetic-test">
  <node id="1" lat="10.001" lon="20.001" version="1"/>
  <node id="2" lat="10.001" lon="20.002" version="1"/>
  <node id="3" lat="10.002" lon="20.002" version="1"/>
  <node id="4" lat="10.002" lon="20.001" version="1"/>
  <node id="5" lat="10.050" lon="20.050" version="1"/>
  <node id="6" lat="10.050" lon="20.051" version="1"/>
  <node id="7" lat="10.051" lon="20.051" version="1"/>
  <node id="8" lat="10.005" lon="19.990" version="1"/>
  <node id="9" lat="10.005" lon="20.020" version="1"/>
  <node id="10" lat="10.003" lon="20.003" version="1"/>
  <node id="11" lat="10.003" lon="20.004" version="1"/>
  <node id="12" lat="10.004" lon="20.004" version="1"/>
  <node id="13" lat="10.004" lon="20.003" version="1"/>
  <node id="14" lat="10.006" lon="20.006" version="1"/>
  <node id="15" lat="10.006" lon="20.007" version="1"/>
  <node id="16" lat="10.007" lon="20.007" version="1"/>
  <!-- In-box building -->
  <way id="100" version="1">
    <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
    <tag k="building" v="yes"/><tag k="building:levels" v="3"/>
  </way>
  <!-- Building outside the box -->
  <way id="101" version="1">
    <nd ref="5"/><nd ref="6"/><nd ref="7"/><nd ref="5"/>
    <tag k="building" v="house"/>
  </way>
  <!-- Road crossing the box with no node inside it -->
  <way id="102" version="1">
    <nd ref="8"/><nd ref="9"/>
    <tag k="highway" v="residential"/>
  </way>
  <!-- Untagged outer ring of a building multipolygon -->
  <way id="103" version="1">
    <nd ref="10"/><nd ref="11"/><nd ref="12"/><nd ref="13"/><nd ref="10"/>
  </way>
  <!-- Out-of-scope tag: shop footprint without building tag -->
  <way id="104" version="1">
    <nd ref="14"/><nd ref="15"/><nd ref="16"/><nd ref="14"/>
    <tag k="shop" v="kiosk"/>
  </way>
  <!-- landuse regex (grass matches "grass") -->
  <way id="105" version="1">
    <nd ref="14"/><nd ref="15"/><nd ref="16"/><nd ref="14"/>
    <tag k="landuse" v="grass"/>
  </way>
  <relation id="200" version="1">
    <member type="way" ref="103" role="outer"/>
    <tag k="type" v="multipolygon"/><tag k="building" v="yes"/>
  </relation>
</osm>
"""

_BOX = Bounds(south=10.0, west=20.0, north=10.01, east=20.01)


def _write(tmp: Path, name: str, text: str) -> Path:
    path = tmp / name
    path.write_text(text, encoding="utf-8")
    return path


class WayScopeTests(unittest.TestCase):
    def test_scope_mirrors_overpass_query(self) -> None:
        self.assertTrue(way_matches({"building": "yes"}))
        self.assertTrue(way_matches({"highway": "primary"}))
        self.assertTrue(way_matches({"leisure": "park"}))
        self.assertTrue(way_matches({"landuse": "forest"}))
        self.assertTrue(way_matches({"natural": "water"}))
        self.assertFalse(way_matches({"leisure": "pitch"}))
        self.assertFalse(way_matches({"landuse": "residential"}))
        self.assertFalse(way_matches({"shop": "kiosk"}))

    def test_format_detection(self) -> None:
        self.assertEqual(detect_format("city.osm.pbf"), "osmium")
        self.assertEqual(detect_format("CITY.OSM"), "osmium")
        self.assertEqual(detect_format("area.osm.bz2"), "osmium")
        self.assertEqual(detect_format("overpass.json"), "json")
        with self.assertRaises(OsmFileImportError):
            detect_format("scene.zip")

    def test_bounds_validation(self) -> None:
        with self.assertRaises(OsmFileImportError):
            Bounds(south=10.0, west=20.0, north=9.0, east=21.0)


class OsmiumImportTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _import_xml(self):
        path = _write(self.tmp, "synthetic.osm", _SYNTHETIC_OSM_XML)
        return import_osm_file(path, "synthetic.osm", _BOX)

    def test_selects_like_overpass(self) -> None:
        result = self._import_xml()
        tagged = {e["id"]: e for e in result.elements if e["type"] == "way" and "tags" in e}
        skeleton = {e["id"] for e in result.elements if e["type"] == "way" and "tags" not in e}
        relations = {e["id"]: e for e in result.elements if e["type"] == "relation"}
        nodes = {e["id"]: e for e in result.elements if e["type"] == "node"}

        self.assertIn(100, tagged)          # in-box building
        self.assertNotIn(101, tagged)       # outside the box
        self.assertIn(102, tagged)          # road crossing the box
        self.assertNotIn(104, tagged)       # out-of-scope tags
        self.assertIn(105, tagged)          # landuse=grass
        self.assertIn(200, relations)       # building multipolygon
        self.assertIn(103, skeleton)        # its untagged outer ring
        self.assertEqual(tagged[100]["tags"]["building:levels"], "3")
        self.assertEqual(relations[200]["members"], [{"type": "way", "ref": 103, "role": "outer"}])
        # Every referenced node is present with coordinates; unrelated ones are not.
        for way_id in (100, 102, 103, 105):
            way = tagged.get(way_id) or next(e for e in result.elements if e["type"] == "way" and e["id"] == way_id)
            for node_id in way["nodes"]:
                self.assertIn(node_id, nodes)
        self.assertNotIn(5, nodes)
        self.assertAlmostEqual(nodes[1]["lat"], 10.001, places=6)
        self.assertAlmostEqual(nodes[1]["lon"], 20.001, places=6)

    def test_stats_and_extent(self) -> None:
        stats = self._import_xml().stats
        self.assertEqual(stats["buildingWays"], 1)
        self.assertEqual(stats["buildingRelations"], 1)
        south, west, north, east = stats["dataExtent"]
        self.assertLessEqual(south, 10.001)
        self.assertGreaterEqual(north, 10.051)  # includes the out-of-box building

    def test_selection_outside_file_is_empty(self) -> None:
        path = _write(self.tmp, "synthetic.osm", _SYNTHETIC_OSM_XML)
        result = import_osm_file(path, "synthetic.osm", Bounds(south=-5.0, west=-5.0, north=-4.9, east=-4.9))
        self.assertEqual(result.elements, [])
        self.assertIsNotNone(result.stats["dataExtent"])

    def test_corrupt_file_reports_import_error(self) -> None:
        path = self.tmp / "broken.osm.pbf"
        path.write_bytes(b"this is not a pbf file")
        with self.assertRaises(OsmFileImportError):
            import_osm_file(path, "broken.osm.pbf", _BOX)

    def test_overpass_json_round_trip_matches_xml(self) -> None:
        xml_result = self._import_xml()
        path = _write(self.tmp, "export.json", json.dumps({"elements": xml_result.elements}))
        json_result = import_osm_file(path, "export.json", _BOX)

        def key(elements):
            return sorted((e["type"], e["id"]) for e in elements)

        self.assertEqual(key(json_result.elements), key(xml_result.elements))

    def test_pbf_matches_xml(self) -> None:
        import osmium

        xml_path = _write(self.tmp, "synthetic.osm", _SYNTHETIC_OSM_XML)
        pbf_path = self.tmp / "synthetic.osm.pbf"
        writer = osmium.SimpleWriter(str(pbf_path))
        try:
            for obj in osmium.FileProcessor(str(xml_path)):
                writer.add(obj)
        finally:
            writer.close()

        xml_result = import_osm_file(xml_path, "synthetic.osm", _BOX)
        pbf_result = import_osm_file(pbf_path, "synthetic.osm.pbf", _BOX)

        def key(elements):
            return sorted((e["type"], e["id"]) for e in elements)

        self.assertEqual(key(pbf_result.elements), key(xml_result.elements))

    def test_json_without_elements_is_rejected(self) -> None:
        path = _write(self.tmp, "bad.json", json.dumps({"foo": 1}))
        with self.assertRaises(OsmFileImportError):
            import_osm_file(path, "bad.json", _BOX)


if __name__ == "__main__":
    unittest.main()
