"""sceneId registration and body splicing (no Sionna import required)."""
from __future__ import annotations

import json
import unittest
from typing import List

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from backend import scene_registry
from backend.models import BuildingFootprint
from backend.scene_registry import (
    SCENE_NOT_REGISTERED,
    SceneRefMiddleware,
    register_scene,
    splice_buildings,
)


def _building(index: int) -> dict:
    return {
        "id": f"osm_{index}",
        "enuPoints": [{"x": 0.0, "y": 0.0, "z": 0.0}, {"x": 5.0, "y": 0.0, "z": 0.0}, {"x": 5.0, "y": 5.0, "z": 0.0}],
        "height": 10.0 + index,
        "category": "building",
    }


class _EchoRequest(BaseModel):
    buildings: List[BuildingFootprint]
    freqGhz: float = 28.0


def _app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(SceneRefMiddleware)

    @app.post("/api/echo")
    def echo(req: _EchoRequest) -> dict:
        return {"count": len(req.buildings), "firstHeight": req.buildings[0].height if req.buildings else None,
                "freqGhz": req.freqGhz}

    @app.post("/api/scenes")
    def scenes(payload: dict) -> dict:
        return register_scene(payload["buildings"])

    return app


class SpliceTests(unittest.TestCase):
    def setUp(self) -> None:
        scene_registry.clear_scenes()

    def test_register_is_content_addressed(self) -> None:
        a = register_scene([_building(1), _building(2)])
        b = register_scene([_building(1), _building(2)])
        c = register_scene([_building(3)])
        self.assertEqual(a["sceneId"], b["sceneId"])
        self.assertNotEqual(a["sceneId"], c["sceneId"])
        self.assertEqual(a["buildingCount"], 2)

    def test_splice_replaces_scene_id(self) -> None:
        scene_id = register_scene([_building(1)])["sceneId"]
        spliced = json.loads(splice_buildings(json.dumps({"sceneId": scene_id, "freqGhz": 3.5}).encode()))
        self.assertNotIn("sceneId", spliced)
        self.assertEqual(spliced["freqGhz"], 3.5)
        self.assertEqual(spliced["buildings"][0]["id"], "osm_1")

    def test_splice_with_only_scene_id(self) -> None:
        scene_id = register_scene([])["sceneId"]
        self.assertEqual(json.loads(splice_buildings(json.dumps({"sceneId": scene_id}).encode())), {"buildings": []})

    def test_bodies_without_scene_id_are_untouched(self) -> None:
        body = json.dumps({"buildings": [_building(1)], "sceneId": "ignored-because-buildings-present"}).encode()
        self.assertIs(splice_buildings(body), body)
        self.assertEqual(splice_buildings(b"not json"), b"not json")

    def test_unknown_scene_id(self) -> None:
        self.assertIsNone(splice_buildings(json.dumps({"sceneId": "missing"}).encode()))

    def test_eviction_keeps_item_limit(self) -> None:
        ids = [register_scene([_building(i)])["sceneId"] for i in range(scene_registry.SCENE_REGISTRY_MAX_ITEMS + 2)]
        self.assertIsNone(scene_registry.lookup_scene(ids[0]))
        self.assertIsNotNone(scene_registry.lookup_scene(ids[-1]))


class MiddlewareTests(unittest.TestCase):
    def setUp(self) -> None:
        scene_registry.clear_scenes()
        self.client = TestClient(_app())

    def test_scene_reference_reaches_endpoint_as_buildings(self) -> None:
        registered = self.client.post("/api/scenes", json={"buildings": [_building(4), _building(5)]}).json()
        response = self.client.post("/api/echo", json={"sceneId": registered["sceneId"], "freqGhz": 3.5})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"count": 2, "firstHeight": 14.0, "freqGhz": 3.5})

    def test_inline_buildings_still_work(self) -> None:
        response = self.client.post("/api/echo", json={"buildings": [_building(7)]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["firstHeight"], 17.0)

    def test_unknown_scene_returns_409_code(self) -> None:
        response = self.client.post("/api/echo", json={"sceneId": "deadbeef"})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], SCENE_NOT_REGISTERED)

    def test_non_json_and_get_requests_pass_through(self) -> None:
        self.assertEqual(self.client.get("/api/echo").status_code, 405)
        response = self.client.post("/api/echo", content=b"x", headers={"content-type": "text/plain"})
        self.assertEqual(response.status_code, 422)


if __name__ == "__main__":
    unittest.main()
