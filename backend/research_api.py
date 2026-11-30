"""Isolated FastAPI router for saved experiment research exports.

Keeping this router free of Sionna/Mitsuba imports makes the REST contract
independently testable without a GPU simulation runtime.
"""
from __future__ import annotations

import io
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from .experiment_store import list_experiments
from .research_extensions import (
    compare_experiments,
    dataset_rows,
    dataset_sources,
    extension_bundle,
    ml_dataset,
    provenance_experiment,
    validation_report,
)

research_router = APIRouter(prefix="/api/research", tags=["research-exports"])


async def _json_object(request: Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Request body must contain valid JSON") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Request body must be a JSON object")
    return payload


def _all_runs() -> dict[str, dict[str, Any]]:
    return {item["id"]: item for item in list_experiments(1000)}


def _get_run(experiment_id: str) -> dict[str, Any]:
    run = _all_runs().get(experiment_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Unknown experiment")
    return run


def _build_dataset(run: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="mlDataset settings must be a JSON object")
    try:
        rows, source_metadata = dataset_rows(run, str(body.get("rowSource", "auto")))
        dataset = ml_dataset(
            rows=rows,
            features=body.get("features") or [],
            target=str(body.get("target", "")),
            split=body.get("split"),
            group_field=body.get("groupField"),
            seed=int(body.get("seed", 42)),
            feature_types=body.get("featureTypes"),
            missing_policy=body.get("missingPolicy", "drop"),
            normalization=body.get("normalization", "none"),
        )
        dataset["sourceMetadata"] = source_metadata
        dataset["experiment"] = {"id": run["id"], "name": run.get("name"), "kind": run.get("kind")}
        if source_metadata.get("truncated"):
            dataset["warnings"].append(
                f"Source contained {source_metadata['availableRows']} rows; exported the first {source_metadata['exportedRows']} rows due to the configured safety limit."
            )
        return dataset
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@research_router.post("/validation/{experiment_id}")
async def api_research_validation(experiment_id: str, request: Request):
    run = _get_run(experiment_id)
    rows = (run.get("results") or {}).get("validationRows")
    if not isinstance(rows, list):
        raise HTTPException(status_code=400, detail="Experiment has no saved measurement validation rows")
    body = await _json_object(request)
    try:
        return validation_report(
            rows,
            str(body.get("measuredField", "")),
            str(body.get("simulatedField", "")),
            str(body.get("units", "")),
            body.get("comparabilityConfirmed") is True,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@research_router.post("/comparison")
async def api_research_comparison(request: Request):
    body = await _json_object(request)
    ids = body.get("experimentIds") or []
    if not isinstance(ids, list) or not 2 <= len(ids) <= 50 or any(not isinstance(item, str) for item in ids):
        raise HTTPException(status_code=400, detail="Select between 2 and 50 experiment IDs")
    runs = _all_runs()
    missing = [item for item in ids if item not in runs]
    if missing:
        raise HTTPException(status_code=404, detail={"unknownExperimentIds": missing})
    try:
        return compare_experiments([runs[item] for item in ids])
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@research_router.get("/provenance/{experiment_id}")
def api_research_provenance(experiment_id: str):
    return provenance_experiment(_get_run(experiment_id))


@research_router.get("/ml-dataset-schema/{experiment_id}")
def api_research_ml_dataset_schema(experiment_id: str):
    return dataset_sources(_get_run(experiment_id))


@research_router.post("/ml-dataset/{experiment_id}")
async def api_research_ml_dataset(experiment_id: str, request: Request):
    return _build_dataset(_get_run(experiment_id), await _json_object(request))


@research_router.post("/bundle")
async def api_research_bundle(request: Request):
    body = await _json_object(request)
    ids = body.get("experimentIds") or []
    if not isinstance(ids, list) or len(ids) > 50 or any(not isinstance(item, str) for item in ids):
        raise HTTPException(status_code=400, detail="experimentIds must contain at most 50 string IDs")
    runs_by_id = _all_runs()
    missing = [item for item in ids if item not in runs_by_id]
    if missing:
        raise HTTPException(status_code=404, detail={"unknownExperimentIds": missing})
    selected = [runs_by_id[item] for item in ids]
    validation = comparison = dataset = None
    provenance_data = [provenance_experiment(run) for run in selected] or None

    if body.get("validation"):
        if not selected:
            raise HTTPException(status_code=400, detail="Select an experiment for validation")
        rows = (selected[0].get("results") or {}).get("validationRows")
        if not isinstance(rows, list):
            raise HTTPException(status_code=400, detail="Selected experiment has no saved measurement validation rows")
        settings = body["validation"]
        try:
            validation = validation_report(
                rows, settings.get("measuredField", ""), settings.get("simulatedField", ""),
                settings.get("units", ""), settings.get("comparabilityConfirmed") is True,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    if len(selected) >= 2:
        comparison = compare_experiments(selected)

    if body.get("mlDataset"):
        if not selected:
            raise HTTPException(status_code=400, detail="Select an experiment for ML dataset export")
        dataset = _build_dataset(selected[0], body["mlDataset"])

    archive = extension_bundle(validation, comparison, provenance_data, dataset)
    return StreamingResponse(
        io.BytesIO(archive), media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="SionnaRTStudio_E7-E10_Research_Extensions.zip"'},
    )
