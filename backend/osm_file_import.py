"""Offline OSM import: turn a downloaded OSM file into an Overpass-shaped payload.

The live workflow queries public Overpass servers through ``osm_proxy`` in
tiles of at most ~3 km. That is slow and rate-limited for whole-city scenes.
This module reads an OSM file the user already downloaded (``.osm.pbf`` from
Geofabrik/BBBike, ``.osm``/``.osm.bz2``/``.osm.gz`` XML, or a saved Overpass
``.json``) and returns exactly what the production Overpass query would have
returned for the same bounding box:

    way["building"], relation["building"], way["highway"], way["leisure"="park"],
    way["landuse"~"grass|forest|meadow|orchard"], way["natural"~"wood|scrub|water"]
    out body; >; out skel qt;

i.e. the matching ways/relations with tags, the member ways of building
relations, and every referenced node with its coordinates. The frontend then
runs the unchanged shared parser (``src/utils.ts::parseOsmElements``), so the
resulting BuildingFootprints are identical in kind to a live fetch.

Selection semantics: a way is selected when its bounding box intersects the
requested box. This is a superset of Overpass' segment test; the frontend parser
already clamps visual layers to the box and keeps building footprints whole.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

# Same physical feature scope as osm_proxy.build_overpass_query. Overpass "~"
# is an unanchored regular-expression match, mirrored with re.search.
_LANDUSE_RE = re.compile(r"grass|forest|meadow|orchard")
_NATURAL_RE = re.compile(r"wood|scrub|water")

SUPPORTED_SUFFIXES = (".osm.pbf", ".pbf", ".osm", ".osm.xml", ".xml", ".osm.bz2", ".osm.gz", ".json")


class OsmFileImportError(ValueError):
    """The uploaded file cannot be read or the request is invalid."""


@dataclass(frozen=True)
class Bounds:
    south: float
    west: float
    north: float
    east: float

    def __post_init__(self) -> None:
        if not (-90.0 <= self.south < self.north <= 90.0):
            raise OsmFileImportError("Invalid latitude bounds: south must be below north within [-90, 90].")
        if not (-180.0 <= self.west < self.east <= 180.0):
            raise OsmFileImportError("Invalid longitude bounds: west must be below east within [-180, 180].")

    def intersects(self, s: float, w: float, n: float, e: float) -> bool:
        return not (n < self.south or s > self.north or e < self.west or w > self.east)


@dataclass
class _Way:
    node_ids: list[int]
    coords: list[tuple[float, float] | None]  # (lat, lon) per node; None if missing in the file
    tags: dict[str, str] | None
    envelope: tuple[float, float, float, float] | None  # south, west, north, east


@dataclass
class ImportResult:
    elements: list[dict[str, Any]]
    stats: dict[str, Any] = field(default_factory=dict)


def way_matches(tags: dict[str, str]) -> bool:
    """True when a tagged way is in the production Overpass feature scope."""
    if "building" in tags or "highway" in tags:
        return True
    if tags.get("leisure") == "park":
        return True
    landuse = tags.get("landuse")
    if landuse is not None and _LANDUSE_RE.search(landuse):
        return True
    natural = tags.get("natural")
    return natural is not None and bool(_NATURAL_RE.search(natural))


def detect_format(filename: str) -> str:
    """Return 'json' or 'osmium' for a supported filename, else raise."""
    name = filename.lower()
    if name.endswith(".json"):
        return "json"
    if any(name.endswith(suffix) for suffix in SUPPORTED_SUFFIXES):
        return "osmium"
    raise OsmFileImportError(
        "Unsupported OSM file type. Use .osm.pbf, .osm (XML), .osm.bz2, .osm.gz or an Overpass .json export."
    )


def _envelope(coords: Iterable[tuple[float, float] | None]) -> tuple[float, float, float, float] | None:
    lats: list[float] = []
    lons: list[float] = []
    for c in coords:
        if c is not None:
            lats.append(c[0])
            lons.append(c[1])
    if not lats:
        return None
    return min(lats), min(lons), max(lats), max(lons)


def _assemble(
    tagged_ways: dict[int, _Way],
    member_ways: dict[int, _Way],
    relations: dict[int, dict[str, Any]],
    bounds: Bounds,
    data_extent: list[float] | None,
    started: float,
    source_format: str,
) -> ImportResult:
    """Select by bounds and emit Overpass-shaped elements (body + skeleton)."""
    selected_ways = {
        way_id: way for way_id, way in tagged_ways.items()
        if way.envelope is not None and bounds.intersects(*way.envelope)
    }

    selected_relations: dict[int, dict[str, Any]] = {}
    for rel_id, rel in relations.items():
        for member in rel["members"]:
            if member["type"] != "way":
                continue
            way = member_ways.get(member["ref"]) or tagged_ways.get(member["ref"])
            if way is not None and way.envelope is not None and bounds.intersects(*way.envelope):
                selected_relations[rel_id] = rel
                break

    # Recursion ">": member ways of selected relations, emitted as skeletons.
    skeleton_ways: dict[int, _Way] = {}
    for rel in selected_relations.values():
        for member in rel["members"]:
            if member["type"] != "way" or member["ref"] in selected_ways:
                continue
            way = member_ways.get(member["ref"]) or tagged_ways.get(member["ref"])
            if way is not None:
                skeleton_ways[member["ref"]] = way

    nodes: dict[int, tuple[float, float]] = {}
    for way in (*selected_ways.values(), *skeleton_ways.values()):
        for node_id, coord in zip(way.node_ids, way.coords):
            if coord is not None:
                nodes[node_id] = coord

    elements: list[dict[str, Any]] = []
    for way_id, way in selected_ways.items():
        elements.append({"type": "way", "id": way_id, "nodes": way.node_ids, "tags": way.tags or {}})
    for rel_id, rel in selected_relations.items():
        elements.append({"type": "relation", "id": rel_id, "members": rel["members"], "tags": rel["tags"]})
    for way_id, way in skeleton_ways.items():
        elements.append({"type": "way", "id": way_id, "nodes": way.node_ids})
    for node_id, (lat, lon) in nodes.items():
        elements.append({"type": "node", "id": node_id, "lat": lat, "lon": lon})

    building_ways = sum(1 for w in selected_ways.values() if w.tags and "building" in w.tags)
    return ImportResult(
        elements=elements,
        stats={
            "format": source_format,
            "selectedWays": len(selected_ways),
            "buildingWays": building_ways,
            "buildingRelations": len(selected_relations),
            "nodes": len(nodes),
            "elements": len(elements),
            # Extent of in-scope features found anywhere in the file, so the UI
            # can explain an empty result ("your selection is outside the file").
            "dataExtent": data_extent,
            "seconds": round(time.perf_counter() - started, 3),
        },
    )


def _merge_extent(extent: list[float] | None, env: tuple[float, float, float, float] | None) -> list[float] | None:
    if env is None:
        return extent
    if extent is None:
        return [env[0], env[1], env[2], env[3]]
    return [min(extent[0], env[0]), min(extent[1], env[1]), max(extent[2], env[2]), max(extent[3], env[3])]


def import_osmium_file(path: str | Path, bounds: Bounds) -> ImportResult:
    """Read a PBF/XML OSM file with pyosmium (two passes, node locations cached)."""
    try:
        import osmium
    except ImportError as exc:  # pragma: no cover - dependency is in requirements.txt
        raise OsmFileImportError("The 'osmium' package is not installed in the backend environment.") from exc

    started = time.perf_counter()
    path = str(path)

    # Pass 1: building relations. Relations follow ways in OSM files, so their
    # member way ids must be known before the way pass.
    relations: dict[int, dict[str, Any]] = {}
    member_way_ids: set[int] = set()
    try:
        for rel in osmium.FileProcessor(path, osmium.osm.RELATION).with_filter(osmium.filter.KeyFilter("building")):
            members = [{"type": {"n": "node", "w": "way", "r": "relation"}[m.type], "ref": m.ref, "role": m.role}
                       for m in rel.members]
            relations[rel.id] = {"members": members, "tags": {t.k: t.v for t in rel.tags}}
            member_way_ids.update(m["ref"] for m in members if m["type"] == "way")

        # Pass 2: ways with node coordinates. Tagged in-scope ways and untagged
        # relation members (outer rings are often untagged) are both needed.
        tagged_ways: dict[int, _Way] = {}
        member_ways: dict[int, _Way] = {}
        data_extent: list[float] | None = None
        processor = osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY).with_locations()
        for obj in processor:
            if not obj.is_way():
                continue
            tags = {t.k: t.v for t in obj.tags} if len(obj.tags) else {}
            in_scope = bool(tags) and way_matches(tags)
            if not in_scope and obj.id not in member_way_ids:
                continue
            node_ids: list[int] = []
            coords: list[tuple[float, float] | None] = []
            for node in obj.nodes:
                node_ids.append(node.ref)
                loc = node.location
                coords.append((loc.lat, loc.lon) if loc.valid() else None)
            way = _Way(node_ids=node_ids, coords=coords, tags=tags or None, envelope=_envelope(coords))
            if in_scope:
                tagged_ways[obj.id] = way
                data_extent = _merge_extent(data_extent, way.envelope)
            if obj.id in member_way_ids:
                member_ways[obj.id] = way
    except OsmFileImportError:
        raise
    except Exception as exc:  # osmium raises RuntimeError and friends on bad input
        raise OsmFileImportError(f"Could not read the OSM file: {exc}") from exc

    return _assemble(tagged_ways, member_ways, relations, bounds, data_extent, started, "osmium")


def import_overpass_json(path: str | Path, bounds: Bounds) -> ImportResult:
    """Re-select a saved Overpass JSON payload with the same bounds semantics."""
    started = time.perf_counter()
    try:
        with open(path, "rb") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        raise OsmFileImportError(f"Could not read the JSON file: {exc}") from exc
    elements = data.get("elements") if isinstance(data, dict) else None
    if not isinstance(elements, list):
        raise OsmFileImportError("The JSON file is not an Overpass export (missing an 'elements' list).")

    node_coords: dict[int, tuple[float, float]] = {}
    raw_ways: dict[int, dict[str, Any]] = {}
    relations: dict[int, dict[str, Any]] = {}
    for elem in elements:
        if not isinstance(elem, dict):
            continue
        kind = elem.get("type")
        if kind == "node" and "lat" in elem and "lon" in elem:
            node_coords[int(elem["id"])] = (float(elem["lat"]), float(elem["lon"]))
        elif kind == "way" and isinstance(elem.get("nodes"), list):
            # A way can appear twice (tagged body + skeleton); keep the tagged copy.
            previous = raw_ways.get(int(elem["id"]))
            if previous is None or (not previous.get("tags") and elem.get("tags")):
                raw_ways[int(elem["id"])] = elem
        elif kind == "relation" and isinstance(elem.get("tags"), dict) and "building" in elem["tags"]:
            members = [m for m in elem.get("members", []) if isinstance(m, dict)]
            relations[int(elem["id"])] = {"members": members, "tags": elem["tags"]}

    member_way_ids = {m.get("ref") for rel in relations.values() for m in rel["members"] if m.get("type") == "way"}
    tagged_ways: dict[int, _Way] = {}
    member_ways: dict[int, _Way] = {}
    data_extent: list[float] | None = None
    for way_id, elem in raw_ways.items():
        tags = elem.get("tags") or {}
        in_scope = bool(tags) and way_matches(tags)
        if not in_scope and way_id not in member_way_ids:
            continue
        node_ids = [int(n) for n in elem["nodes"]]
        coords = [node_coords.get(n) for n in node_ids]
        way = _Way(node_ids=node_ids, coords=coords, tags=tags or None, envelope=_envelope(coords))
        if in_scope:
            tagged_ways[way_id] = way
            data_extent = _merge_extent(data_extent, way.envelope)
        if way_id in member_way_ids:
            member_ways[way_id] = way

    return _assemble(tagged_ways, member_ways, relations, bounds, data_extent, started, "overpass_json")


def import_osm_file(path: str | Path, filename: str, bounds: Bounds) -> ImportResult:
    """Dispatch on the original filename (the temp path keeps its suffix)."""
    if detect_format(filename) == "json":
        return import_overpass_json(path, bounds)
    return import_osmium_file(path, bounds)
