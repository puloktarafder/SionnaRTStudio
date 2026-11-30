"""Upload the building list once, then reference it by ``sceneId``.

Every outdoor solve endpoint takes the full ``buildings`` list in its JSON
body. For a whole-city scene that is tens of MB per click, which dominates the
round trip when the backend runs on a remote GPU behind a tunnel.

The frontend now registers the list once (``POST /api/scenes``) and sends
``{"sceneId": ...}`` instead of ``{"buildings": [...]}``. ``SceneRefMiddleware``
splices the registered bytes back into the request body before FastAPI parses
it, so every existing endpoint and request model keeps working unchanged and
bodies that still carry ``buildings`` (e.g. experiment replays) are untouched.

An unknown ``sceneId`` (backend restarted, VM recycled, entry evicted) yields
HTTP 409 with ``code="scene_not_registered"``; the client re-registers and
retries once.
"""

from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict
from typing import Any, Awaitable, Callable

SCENE_REGISTRY_MAX_BYTES = 1024 ** 3      # total registered building JSON
SCENE_REGISTRY_MAX_ITEMS = 8
SCENE_REF_MAX_BODY_BYTES = 4 * 1024 ** 2  # bodies larger than this are passed through
SCENE_NOT_REGISTERED = "scene_not_registered"

_lock = threading.Lock()
_scenes: "OrderedDict[str, bytes]" = OrderedDict()
_total_bytes = 0


def canonical_buildings_bytes(buildings: list[Any]) -> bytes:
    return json.dumps(buildings, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def register_scene(buildings: list[Any]) -> dict[str, Any]:
    """Store a building list and return its content-addressed id."""
    global _total_bytes
    if not isinstance(buildings, list):
        raise ValueError("'buildings' must be a list")
    data = canonical_buildings_bytes(buildings)
    if len(data) > SCENE_REGISTRY_MAX_BYTES:
        raise ValueError("The building list is larger than the scene registry limit")
    scene_id = hashlib.sha256(data).hexdigest()[:32]
    with _lock:
        if scene_id in _scenes:
            _scenes.move_to_end(scene_id)
        else:
            _scenes[scene_id] = data
            _total_bytes += len(data)
            while len(_scenes) > SCENE_REGISTRY_MAX_ITEMS or _total_bytes > SCENE_REGISTRY_MAX_BYTES:
                _, evicted = _scenes.popitem(last=False)
                _total_bytes -= len(evicted)
    return {"sceneId": scene_id, "buildingCount": len(buildings), "bytes": len(data)}


def lookup_scene(scene_id: str) -> bytes | None:
    with _lock:
        data = _scenes.get(scene_id)
        if data is not None:
            _scenes.move_to_end(scene_id)
        return data


def clear_scenes() -> None:
    global _total_bytes
    with _lock:
        _scenes.clear()
        _total_bytes = 0


def splice_buildings(body: bytes) -> bytes | None:
    """Return ``body`` with ``sceneId`` replaced by the registered buildings.

    Returns ``body`` unchanged when it carries no top-level ``sceneId`` (or
    already carries ``buildings``), and ``None`` when the id is unknown.
    """
    try:
        payload = json.loads(body)
    except ValueError:
        return body
    if not isinstance(payload, dict) or "sceneId" not in payload or "buildings" in payload:
        return body
    scene_id = payload.pop("sceneId")
    data = lookup_scene(scene_id) if isinstance(scene_id, str) else None
    if data is None:
        return None
    rest = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    # rest is "{}" or "{...}": splice the stored array in as the first member.
    tail = rest[1:] if rest == b"{}" else b"," + rest[1:]
    return b'{"buildings":' + data + tail


ASGIApp = Callable[[dict, Callable[[], Awaitable[dict]], Callable[[dict], Awaitable[None]]], Awaitable[None]]


class SceneRefMiddleware:
    """Pure ASGI middleware: resolve ``sceneId`` in JSON POST bodies under /api/."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive, send) -> None:
        if (
            scope.get("type") != "http"
            or scope.get("method") not in ("POST", "PUT", "PATCH")
            or not str(scope.get("path", "")).startswith("/api/")
            or scope.get("path") == "/api/scenes"
        ):
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers") or [])
        content_type = headers.get(b"content-type", b"").split(b";")[0].strip().lower()
        length = headers.get(b"content-length", b"")
        if content_type != b"application/json" or (length.isdigit() and int(length) > SCENE_REF_MAX_BODY_BYTES):
            await self.app(scope, receive, send)
            return

        chunks: list[bytes] = []
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        body = b"".join(chunks)

        if b'"sceneId"' in body:
            resolved = splice_buildings(body)
            if resolved is None:
                detail = json.dumps({
                    "detail": "The scene referenced by sceneId is not registered on this backend; re-register it.",
                    "code": SCENE_NOT_REGISTERED,
                }).encode("utf-8")
                await send({
                    "type": "http.response.start",
                    "status": 409,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(detail)).encode())],
                })
                await send({"type": "http.response.body", "body": detail})
                return
            body = resolved

        new_headers = [(k, v) for k, v in (scope.get("headers") or []) if k != b"content-length"]
        new_headers.append((b"content-length", str(len(body)).encode()))
        scope = {**scope, "headers": new_headers}
        sent = False

        async def replay_receive() -> dict:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay_receive, send)
