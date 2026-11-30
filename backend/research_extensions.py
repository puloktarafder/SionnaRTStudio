"""Research exports E7-E10: validation, comparison, provenance and ML datasets.

The helpers operate only on experiment data already persisted by the application;
they never trigger another Sionna RT solve.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import os
import platform
import random
import zipfile
from collections import Counter
from datetime import datetime, timezone
from importlib import metadata
from pathlib import Path
from typing import Any, Iterable

DATASET_ROW_KEYS = (
    "validationRows", "steps", "locations", "points", "cells", "solvedPairs",
    "samples", "observations", "rows", "paths",
)
MAX_DATASET_ROWS = 100_000
MAX_SCHEMA_FIELDS = 500


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def num(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError, OverflowError):
        return None


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False, default=str)


def sha256_json(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def percentile(values: Iterable[float], p: float) -> float | None:
    ordered = sorted(values)
    if not ordered:
        return None
    position = (len(ordered) - 1) * p
    low, high = math.floor(position), math.ceil(position)
    if low == high:
        return float(ordered[low])
    return float(ordered[low] + (ordered[high] - ordered[low]) * (position - low))


def csv_bytes(rows: list[dict[str, Any]]) -> bytes:
    if not rows:
        return b""
    fields = list(dict.fromkeys(key for row in rows for key in row))
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
    writer.writeheader()
    for row in rows:
        writer.writerow({key: json.dumps(value, ensure_ascii=False, default=str)
                         if isinstance(value, (dict, list, tuple)) else value
                         for key, value in row.items()})
    return stream.getvalue().encode("utf-8-sig")


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2,
                      allow_nan=False, default=str).encode("utf-8")


def error_statistics(measured: list[float], simulated: list[float]) -> dict[str, Any]:
    """Standard model-vs-measurement error statistics, residual = simulated - measured.

    ``bias`` is the mean error, ``stdError`` the sample standard deviation of
    the error (n - 1; the usual figure of merit for propagation models once a
    constant offset is calibrated out), ``rmse`` the root-mean-square error
    (rmse² = bias² + population variance), and ``pearsonR`` the linear
    correlation between simulated and measured values.
    """
    if len(measured) != len(simulated):
        raise ValueError("measured and simulated value lists must have equal length")
    n = len(measured)
    residuals = [s - m for m, s in zip(measured, simulated)]
    absolute = [abs(value) for value in residuals]
    if n == 0:
        return {"count": 0, "bias": None, "stdError": None, "rmse": None, "mae": None,
                "medianError": None, "medianAbsoluteError": None, "p90AbsoluteError": None,
                "p95AbsoluteError": None, "pearsonR": None}
    bias = sum(residuals) / n
    std_error = math.sqrt(sum((value - bias) ** 2 for value in residuals) / (n - 1)) if n >= 2 else None
    pearson = None
    if n >= 3:
        mean_m = sum(measured) / n
        mean_s = sum(simulated) / n
        cov = sum((m - mean_m) * (s - mean_s) for m, s in zip(measured, simulated))
        var_m = sum((m - mean_m) ** 2 for m in measured)
        var_s = sum((s - mean_s) ** 2 for s in simulated)
        if var_m > 0 and var_s > 0:
            pearson = cov / math.sqrt(var_m * var_s)
    return {
        "count": n,
        "bias": bias,
        "stdError": std_error,
        "rmse": math.sqrt(sum(value * value for value in residuals) / n),
        "mae": sum(absolute) / n,
        "medianError": percentile(residuals, .5),
        "medianAbsoluteError": percentile(absolute, .5),
        "p90AbsoluteError": percentile(absolute, .9),
        "p95AbsoluteError": percentile(absolute, .95),
        "pearsonR": pearson,
    }


def validation_report(rows, measured_field, simulated_field, units,
                       comparability_confirmed=False):
    if comparability_confirmed is not True:
        raise ValueError("Explicitly confirm physical comparability before calculating errors.")
    if not measured_field or not simulated_field or measured_field == simulated_field:
        raise ValueError("Choose distinct measured and simulated fields.")
    if not str(units or "").strip():
        raise ValueError("Specify the common physical unit.")
    pairs, excluded = [], []
    for index, row in enumerate(rows):
        measured = num(row.get(measured_field))
        simulated = num(row.get(simulated_field))
        if measured is None or simulated is None:
            excluded.append({"rowIndex": index, "reason": "missing_or_non_finite_value"})
            continue
        pairs.append({"rowIndex": index, "measured": measured, "simulated": simulated,
                      "residual": simulated - measured,
                      "absoluteError": abs(simulated - measured), "units": units})
    return {
        "schemaVersion": "1.1", "createdAtUtc": utc_now(),
        "measuredField": measured_field, "simulatedField": simulated_field,
        "units": units, "comparabilityConfirmed": True,
        "residualDefinition": "simulated - measured",
        "metrics": error_statistics([pair["measured"] for pair in pairs], [pair["simulated"] for pair in pairs]),
        "pairs": pairs, "excludedRows": excluded,
        "warnings": [
            "Compare only identical physical quantities with matching reference plane, calibration and units.",
            "Sionna RT total received power is not automatically NR SS-RSRP.",
        ],
    }


def _shape(value: Any) -> list[int]:
    if not isinstance(value, list):
        return []
    if not value:
        return [0]
    child_shapes = [_shape(item) for item in value]
    first = child_shapes[0]
    return [len(value), *first] if all(shape == first for shape in child_shapes) else [len(value)]


def _iter_numbers(value: Any) -> Iterable[float]:
    if isinstance(value, list):
        for item in value:
            yield from _iter_numbers(item)
    else:
        parsed = num(value)
        if parsed is not None:
            yield parsed


def _flatten_scalar_fields(value: Any, prefix: str = "") -> dict[str, float]:
    output: dict[str, float] = {}
    if isinstance(value, dict):
        for key, child in value.items():
            path = f"{prefix}.{key}" if prefix else str(key)
            output.update(_flatten_scalar_fields(child, path))
    elif isinstance(value, list):
        return output
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        parsed = num(value)
        if parsed is not None and prefix:
            output[prefix] = parsed
    return output


def _summarize_arrays(value: Any, prefix: str, numeric: dict[str, float], structural: dict[str, Any]) -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            path = f"{prefix}.{key}" if prefix else str(key)
            _summarize_arrays(child, path, numeric, structural)
        return
    if not isinstance(value, list):
        return
    structural[f"{prefix}.count"] = len(value)
    structural[f"{prefix}.shape"] = _shape(value)
    numbers = list(_iter_numbers(value))
    if numbers and len(numbers) == sum(1 for _ in _iter_numbers(value)):
        numeric[f"{prefix}.numericCount"] = float(len(numbers))
        numeric[f"{prefix}.mean"] = sum(numbers) / len(numbers)
        numeric[f"{prefix}.min"] = min(numbers)
        numeric[f"{prefix}.max"] = max(numbers)
        numeric[f"{prefix}.median"] = float(percentile(numbers, .5))
        numeric[f"{prefix}.p90"] = float(percentile(numbers, .9))
        numeric[f"{prefix}.std"] = math.sqrt(sum((value - sum(numbers) / len(numbers)) ** 2 for value in numbers) / len(numbers))
        return
    if value and all(isinstance(item, dict) for item in value):
        flattened = [_flatten_scalar_fields(item) for item in value]
        keys = sorted(set().union(*(set(item) for item in flattened)))
        for key in keys:
            vals = [item[key] for item in flattened if key in item]
            if vals:
                path = f"{prefix}.{key}"
                numeric[f"{path}.count"] = float(len(vals))
                numeric[f"{path}.mean"] = sum(vals) / len(vals)
                numeric[f"{path}.min"] = min(vals)
                numeric[f"{path}.max"] = max(vals)
                numeric[f"{path}.median"] = float(percentile(vals, .5))
                numeric[f"{path}.p90"] = float(percentile(vals, .9))
        for item in value:
            for key, child in item.items():
                if isinstance(child, (str, bool)) and child is not None:
                    cats = Counter(str(row.get(key)) for row in value if row.get(key) is not None)
                    structural[f"{prefix}.{key}.categories"] = dict(cats.most_common(20))
        return
    if value and all(item is None or isinstance(item, (str, bool)) for item in value):
        categories = Counter(str(item) for item in value if item is not None)
        structural[f"{prefix}.categories"] = dict(categories.most_common(20))


def compare_experiments(experiments: list[dict[str, Any]]) -> dict[str, Any]:
    if len(experiments) < 2:
        raise ValueError("At least two experiments are required.")
    if len(experiments) > 50:
        raise ValueError("At most 50 experiments can be compared at once.")
    if len({item.get("id") for item in experiments}) != len(experiments):
        raise ValueError("Duplicate experiment IDs are not allowed.")

    numeric_maps, structural_maps = [], []
    for experiment in experiments:
        numeric: dict[str, float] = {}
        structural: dict[str, Any] = {}
        for section in ("configuration", "parameters", "results"):
            payload = experiment.get(section) or {}
            numeric.update(_flatten_scalar_fields(payload, section))
            _summarize_arrays(payload, section, numeric, structural)
        numeric_maps.append(numeric)
        structural_maps.append(structural)

    common_numeric = sorted(set.intersection(*(set(item) for item in numeric_maps))) if numeric_maps else []
    numeric_comparisons = []
    for path in common_numeric:
        values = [item[path] for item in numeric_maps]
        baseline = values[0]
        numeric_comparisons.append({
            "path": path, "values": values,
            "absoluteDeltaFromFirst": [value - baseline for value in values],
            "percentDeltaFromFirst": [None if abs(baseline) < 1e-15 else (value - baseline) / abs(baseline) * 100 for value in values],
        })

    common_structural = sorted(set.intersection(*(set(item) for item in structural_maps))) if structural_maps else []
    structure_comparisons = [{"path": path, "values": [item[path] for item in structural_maps]}
                             for path in common_structural]
    kinds = {str(item.get("kind")) for item in experiments}
    fingerprints = [item.get("configurationFingerprint") for item in experiments]
    fingerprints_complete = all(isinstance(value, str) and value for value in fingerprints)
    same_fingerprint = fingerprints_complete and len(set(fingerprints)) == 1
    warnings = []
    if len(kinds) != 1:
        warnings.append("Different experiment kinds are not automatically like-for-like.")
    if not same_fingerprint:
        warnings.append("Configuration fingerprints differ or are missing; inspect configuration and parameters before attributing changes.")
    if not common_numeric:
        warnings.append("No common numeric scalar or array-summary fields were found.")
    return {
        "schemaVersion": "1.1", "createdAtUtc": utc_now(),
        "experimentIds": [item.get("id") for item in experiments],
        "experimentNames": [item.get("name") for item in experiments],
        "experimentKinds": sorted(kinds), "sameExperimentKind": len(kinds) == 1,
        "sameConfigurationFingerprint": same_fingerprint,
        "numericComparisons": numeric_comparisons,
        "structureComparisons": structure_comparisons,
        "numericOnlyPathsByExperiment": [sorted(set(item) - set(common_numeric)) for item in numeric_maps],
        "warnings": warnings,
    }


def _package_versions() -> dict[str, str | None]:
    packages = {}
    for name in ("sionna-rt", "sionna", "mitsuba", "drjit", "numpy", "fastapi", "pydantic", "scipy", "torch"):
        try:
            packages[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            packages[name] = None
    return packages


def provenance(configuration, input_files=None, seed=None, extra=None):
    files = []
    for raw_path in input_files or []:
        path = os.path.abspath(raw_path)
        if not os.path.isfile(path):
            files.append({"path": path, "exists": False, "sha256": None, "sizeBytes": None})
            continue
        digest = hashlib.sha256()
        with open(path, "rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        files.append({"path": path, "exists": True, "sha256": digest.hexdigest(),
                      "sizeBytes": os.path.getsize(path)})
    canon = canonical_json(configuration or {})
    return {
        "schemaVersion": "1.1", "createdAtUtc": utc_now(), "application": "SionnaRTStudio",
        "pythonVersion": platform.python_version(), "platform": platform.platform(),
        "machine": platform.machine(), "packages": _package_versions(), "seed": seed,
        "configuration": configuration or {},
        "configurationSha256": hashlib.sha256(canon.encode("utf-8")).hexdigest(),
        "inputFiles": files,
        "environment": {
            "cudaVisibleDevices": os.environ.get("CUDA_VISIBLE_DEVICES"),
            "sionnaDataDirConfigured": bool(os.environ.get("SIONNA_RT_STUDIO_DATA_DIR")),
            "sourceRevision": os.environ.get("SIONNA_RT_STUDIO_GIT_COMMIT") or os.environ.get("GIT_COMMIT"),
        },
        "extra": extra or {},
        "limitations": [
            "GPU model, CUDA driver/runtime and active Mitsuba variant are not inferred by this portable exporter.",
            "Original upload bytes can only be hashed when they are retained and explicitly supplied by a trusted backend integration.",
        ],
    }


def provenance_experiment(experiment: dict[str, Any]) -> dict[str, Any]:
    snapshot = {
        "id": experiment.get("id"), "name": experiment.get("name"),
        "kind": experiment.get("kind"), "status": experiment.get("status"),
        "startedAtUtc": experiment.get("startedAtUtc"),
        "completedAtUtc": experiment.get("completedAtUtc"),
        "durationMs": experiment.get("durationMs"),
        "configurationFingerprint": experiment.get("configurationFingerprint"),
        "configuration": experiment.get("configuration") or {},
        "parameters": experiment.get("parameters") or {},
        "seed": experiment.get("seed"), "results": experiment.get("results") or {},
        "error": experiment.get("error"), "replay": experiment.get("replay"),
    }
    output = provenance(snapshot["configuration"], seed=snapshot["seed"],
                        extra={"experimentId": snapshot["id"], "kind": snapshot["kind"],
                               "status": snapshot["status"]})
    output["experimentSnapshot"] = snapshot
    output["snapshotSha256"] = sha256_json(snapshot)
    output["parametersSha256"] = sha256_json(snapshot["parameters"])
    output["resultsSha256"] = sha256_json(snapshot["results"])
    output["replayPayloadSha256"] = sha256_json(snapshot["replay"]) if snapshot["replay"] is not None else None
    results = snapshot["results"]
    configuration = snapshot["configuration"]
    scene = configuration.get("scene") if isinstance(configuration, dict) else None
    artifacts = []
    if isinstance(results, dict) and (results.get("filename") or results.get("datasetId")):
        artifacts.append({
            "type": "measurement_dataset", "filename": results.get("filename"),
            "datasetId": results.get("datasetId"), "contentSha256": None,
            "contentRetainedInExperimentStore": False,
            "note": "The experiment record stores dataset identity and derived validation rows, not the original uploaded CSV bytes.",
        })
    if isinstance(scene, dict) and any(scene.get(key) for key in ("archiveName", "sessionId", "geometryFingerprint")):
        artifacts.append({
            "type": "scene", "archiveName": scene.get("archiveName"),
            "sessionId": scene.get("sessionId"), "geometryFingerprint": scene.get("geometryFingerprint"),
            "contentSha256": None, "contentRetainedInExperimentStore": False,
            "note": "The experiment record stores scene identifiers/fingerprints, not the original scene archive bytes.",
        })
    output["sourceArtifacts"] = artifacts
    output["retainedResultArrays"] = {
        key: len(results[key]) for key in DATASET_ROW_KEYS
        if isinstance(results, dict) and isinstance(results.get(key), list)
    }
    output["hashSemantics"] = {
        "snapshotSha256": "Hash of the experiment record snapshot embedded in this provenance document.",
        "resultsSha256": "Hash of the exact saved result JSON, not a hash of source upload bytes.",
    }
    return output


def _flatten_record(value: Any, prefix: str = "") -> dict[str, Any]:
    result: dict[str, Any] = {}
    if isinstance(value, dict):
        for key, child in value.items():
            path = f"{prefix}.{key}" if prefix else str(key)
            result.update(_flatten_record(child, path))
    elif isinstance(value, list):
        if len(value) <= 16 and all(item is None or isinstance(item, (str, int, float, bool)) for item in value):
            for index, item in enumerate(value):
                result[f"{prefix}[{index}]"] = item
        else:
            result[f"{prefix}Count"] = len(value)
    else:
        result[prefix] = value
    return result


def _find_row_arrays(results: dict[str, Any], prefix: str = "results", depth: int = 0):
    if depth > 4 or not isinstance(results, dict):
        return
    for key, value in results.items():
        path = f"{prefix}.{key}"
        if key in DATASET_ROW_KEYS and isinstance(value, list) and value:
            records = [item for item in value if isinstance(item, (dict, list))]
            if records:
                yield path, value
        if isinstance(value, dict):
            yield from _find_row_arrays(value, path, depth + 1)


def dataset_sources(experiment: dict[str, Any]) -> dict[str, Any]:
    """Describe all supported sample/row collections saved for an experiment."""
    results = experiment.get("results") or {}
    sources = []
    for path, records in _find_row_arrays(results):
        flattened = [_flatten_record(item) for item in records[:MAX_DATASET_ROWS] if isinstance(item, (dict, list))]
        fields = sorted(set().union(*(set(row) for row in flattened))) if flattened else []
        field_types = {}
        for field in fields[:MAX_SCHEMA_FIELDS]:
            observed = [row.get(field) for row in flattened if row.get(field) not in (None, "")]
            field_types[field] = "numeric" if observed and all(num(value) is not None for value in observed) else "categorical"
        recorded_original = results.get("rowSourceOriginalCount") if path.removeprefix("results.") in {"steps", "locations", "points", "cells"} else None
        original_count = int(recorded_original) if isinstance(recorded_original, int) and recorded_original >= len(records) else len(records)
        frontend_truncated = bool(results.get("rowSourceTruncated")) if path.removeprefix("results.") in {"steps", "locations", "points", "cells"} else False
        sources.append({
            "id": path, "label": path.removeprefix("results."),
            "recordCount": original_count, "exportableRecordCount": min(len(records), MAX_DATASET_ROWS),
            "truncated": frontend_truncated or len(records) < original_count or len(records) > MAX_DATASET_ROWS,
            "fields": fields[:MAX_SCHEMA_FIELDS], "featureTypes": field_types,
        })
    return {
        "experimentId": experiment.get("id"), "experimentKind": experiment.get("kind"),
        "sources": sources,
        "warnings": [] if sources else [
            "This saved experiment does not contain sample-level rows. Older Mobility or Radio Map runs may only contain summary metrics; rerunning is not required, but those omitted rows cannot be reconstructed."
        ],
    }


def dataset_rows(experiment: dict[str, Any], source: str = "auto") -> tuple[list[dict[str, Any]], dict[str, Any]]:
    schema = dataset_sources(experiment)
    if not schema["sources"]:
        raise ValueError("Experiment has no saved sample-level rows available for ML dataset export.")
    selected = schema["sources"]
    if source in (None, "", "auto"):
        # A stable deterministic order: measurement rows first, then mobility/channel/PHY/coverage.
        selected_source = selected[0]
    else:
        selected_source = next((item for item in selected if item["id"] == source), None)
        if selected_source is None:
            raise ValueError(f"Unknown row source '{source}'. Available sources: {', '.join(item['id'] for item in selected)}")
    path = selected_source["id"].removeprefix("results.")
    node: Any = experiment.get("results") or {}
    for segment in path.split("."):
        node = node.get(segment) if isinstance(node, dict) else None
    if not isinstance(node, list):
        raise ValueError("Selected row source is no longer available in the saved experiment.")
    rows = []
    for index, item in enumerate(node[:MAX_DATASET_ROWS]):
        flattened = _flatten_record(item)
        flattened.setdefault("_sourceRowIndex", index)
        flattened.setdefault("_experimentId", experiment.get("id"))
        flattened.setdefault("_experimentKind", experiment.get("kind"))
        flattened.setdefault("_experimentName", experiment.get("name"))
        flattened.setdefault("_rowSource", selected_source["label"])
        rows.append(flattened)
    recorded_original = (experiment.get("results") or {}).get("rowSourceOriginalCount") if path in {"steps", "locations", "points", "cells"} else None
    original_count = int(recorded_original) if isinstance(recorded_original, int) and recorded_original >= len(node) else len(node)
    frontend_truncated = bool((experiment.get("results") or {}).get("rowSourceTruncated")) if path in {"steps", "locations", "points", "cells"} else False
    metadata = {
        "source": selected_source["id"], "sourceLabel": selected_source["label"],
        "availableRows": original_count, "storedRows": len(node), "exportedRows": len(rows),
        "truncated": frontend_truncated or len(node) < original_count or len(node) > len(rows),
        "fields": selected_source["fields"],
    }
    return rows, metadata


def _allocate_counts(total: int, fractions: dict[str, float]) -> dict[str, int]:
    active = [key for key, fraction in fractions.items() if fraction > 0]
    if total < len(active):
        raise ValueError(f"At least {len(active)} valid rows are required to populate all requested splits.")
    raw = {key: total * fractions[key] for key in fractions}
    counts = {key: math.floor(value) for key, value in raw.items()}
    remaining = total - sum(counts.values())
    for key in sorted(fractions, key=lambda name: raw[name] - counts[name], reverse=True)[:remaining]:
        counts[key] += 1
    for key in active:
        if counts[key] == 0:
            donor = max((candidate for candidate in fractions if counts[candidate] > 1), key=lambda candidate: counts[candidate])
            counts[donor] -= 1
            counts[key] = 1
    return counts


def ml_dataset(rows, features, target, split=None, group_field=None, seed=42,
               feature_types=None, missing_policy="drop", normalization="none"):
    """Build a numeric ML table, fitting all preprocessing on the train split only."""
    if not isinstance(features, list) or not features or any(not isinstance(item, str) or not item.strip() for item in features):
        raise ValueError("At least one non-empty feature field is required.")
    features = [item.strip() for item in features]
    if len(set(features)) != len(features):
        raise ValueError("Feature field names must be unique.")
    if not target or not isinstance(target, str):
        raise ValueError("A numeric target field is required.")
    if target in features:
        raise ValueError("Target cannot also be a feature.")
    if missing_policy not in ("drop", "impute"):
        raise ValueError("missing_policy must be drop or impute.")
    if normalization not in ("none", "standard", "minmax"):
        raise ValueError("normalization must be none, standard or minmax.")
    if not isinstance(rows, list) or not rows:
        raise ValueError("No sample rows are available for the selected data source.")
    split = split or {"train": .7, "validation": .15, "test": .15}
    if not isinstance(split, dict) or set(split) != {"train", "validation", "test"}:
        raise ValueError("Split must define train, validation and test fractions.")
    split = {key: num(value) for key, value in split.items()}
    if any(value is None or value < 0 for value in split.values()) or abs(sum(split.values()) - 1) > 1e-6:
        raise ValueError("Train/validation/test fractions must be non-negative and sum to 1.")

    feature_types = feature_types or {}
    kinds: dict[str, str] = {}
    for feature in features:
        explicit = feature_types.get(feature)
        if explicit not in (None, "numeric", "categorical"):
            raise ValueError(f"Invalid feature type for {feature}.")
        observed = [row.get(feature) for row in rows if row.get(feature) not in (None, "")]
        if not observed and explicit is None:
            raise ValueError(f"Feature '{feature}' has no observed values. Remove it or explicitly set its type.")
        kinds[feature] = explicit or ("numeric" if observed and all(num(value) is not None for value in observed) else "categorical")

    raw, excluded = [], []
    for index, row in enumerate(rows):
        target_value = num(row.get(target))
        values = {feature: row.get(feature) for feature in features}
        if target_value is None:
            excluded.append({"rowIndex": index, "reason": "missing_or_non_numeric_target"})
            continue
        missing = []
        for feature, value in values.items():
            is_missing = value is None or (isinstance(value, str) and not value.strip())
            if kinds[feature] == "numeric" and not is_missing and num(value) is None:
                is_missing = True
            if is_missing:
                missing.append(feature)
        if missing and missing_policy == "drop":
            excluded.append({"rowIndex": index, "reason": "missing_features", "features": missing})
            continue
        group_value = row.get(group_field) if group_field else None
        raw.append({"sourceRowIndex": index, "values": values, "target": target_value,
                    "group": None if group_value is None or str(group_value).strip() == "" else str(group_value)})
    if not raw:
        raise ValueError("No usable rows remain after applying target and missing-value checks.")

    rng = random.Random(seed)
    active_splits = [key for key, fraction in split.items() if fraction > 0]
    group_missing_count = 0
    if group_field:
        groups: dict[str, list[dict[str, Any]]] = {}
        for item in raw:
            group = item["group"]
            if group is None:
                group_missing_count += 1
                group = f"__missing_group_row_{item['sourceRowIndex']}"
            item["_groupKey"] = group
            groups.setdefault(group, []).append(item)
        if len(groups) < len(active_splits):
            raise ValueError(f"Group-aware split needs at least {len(active_splits)} distinct groups to populate all positive-fraction splits; found {len(groups)}.")
        keys = list(groups)
        rng.shuffle(keys)
        keys.sort(key=lambda key: len(groups[key]), reverse=True)
        goals = {key: split[key] * len(raw) for key in split}
        counts = {key: 0 for key in split}
        assignment: dict[str, str] = {}
        # Reserve at least one whole group in every requested partition.
        for key, destination in zip(keys[:len(active_splits)], active_splits):
            assignment[key] = destination
            counts[destination] += len(groups[key])
        for key in keys[len(active_splits):]:
            destination = max(active_splits, key=lambda name: goals[name] - counts[name])
            assignment[key] = destination
            counts[destination] += len(groups[key])
        for item in raw:
            item["split"] = assignment[item["_groupKey"]]
    else:
        counts = _allocate_counts(len(raw), split)
        rng.shuffle(raw)
        cursor = 0
        for key in ("train", "validation", "test"):
            for item in raw[cursor:cursor + counts[key]]:
                item["split"] = key
            cursor += counts[key]

    train = [item for item in raw if item["split"] == "train"]
    if not train:
        raise ValueError("The selected split configuration produced no training rows; adjust split fractions or groups.")

    imputers: dict[str, float] = {}
    vocabulary: dict[str, Any] = {}
    encoded_names: list[str] = []
    from collections import Counter as _Counter
    for feature in features:
        train_values = [item["values"][feature] for item in train]
        observed = [value for value in train_values if value is not None and str(value).strip() != ""]
        if kinds[feature] == "numeric":
            numeric_values = [num(value) for value in observed]
            numeric_values = [value for value in numeric_values if value is not None]
            imputers[feature] = float(percentile(numeric_values, .5)) if numeric_values else 0.0
            encoded_names.append(feature)
        else:
            categories = sorted(set(str(value) for value in observed))
            mode = _Counter(str(value) for value in observed).most_common(1)[0][0] if observed else "__MISSING__"
            vocabulary[feature] = {"categories": categories, "unknownCategory": "__UNKNOWN__", "impute": mode}
            encoded_names.extend([feature + "=" + category for category in categories] + [feature + "=__UNKNOWN__"])

    encoded = []
    for item in raw:
        vector = []
        for feature in features:
            value = item["values"][feature]
            if kinds[feature] == "numeric":
                parsed = num(value)
                vector.append(imputers[feature] if parsed is None else parsed)
            else:
                label = str(value) if value is not None and str(value).strip() else vocabulary[feature]["impute"]
                categories = vocabulary[feature]["categories"]
                vector.extend([1.0 if label == category else 0.0 for category in categories])
                vector.append(1.0 if label not in categories else 0.0)
        encoded.append({**item, "x": vector})

    transforms = {}
    if normalization != "none":
        train_vectors = [item["x"] for item in encoded if item["split"] == "train"]
        for column, name in enumerate(encoded_names):
            values = [vector[column] for vector in train_vectors]
            if normalization == "standard":
                offset = sum(values) / len(values)
                scale = math.sqrt(sum((value - offset) ** 2 for value in values) / len(values)) or 1.0
            else:
                offset = min(values)
                scale = (max(values) - offset) or 1.0
            transforms[name] = {"offset": offset, "scale": scale}
            for item in encoded:
                item["x"][column] = (item["x"][column] - offset) / scale

    final_rows = [{
        "sourceRowIndex": item["sourceRowIndex"], "features": item["x"],
        "target": item["target"], "split": item["split"],
        "group": item.get("group"),
    } for item in encoded]
    row_counts = {key: sum(item["split"] == key for item in final_rows) for key in ("train", "validation", "test")}
    group_counts = {key: len({item.get("group") for item in final_rows if item["split"] == key and item.get("group") is not None}) for key in ("train", "validation", "test")}
    warnings = [
        "Imputation, category vocabulary and normalization parameters are fitted on the training split only.",
        "Use groupField for spatial/route/site generalization; random row splits can leak correlated samples.",
        "Categorical values not observed in the training split are encoded in the __UNKNOWN__ column.",
    ]
    if group_missing_count:
        warnings.append(f"{group_missing_count} rows had no group value and were treated as independent groups; supply a reliable groupField to prevent leakage.")
    if any(row_counts[key] == 0 for key in active_splits):
        raise ValueError("One or more positive-fraction splits are empty; provide more rows/groups or change split fractions.")

    return {
        "schemaVersion": "1.2", "requestedFeatures": features, "featureTypes": kinds,
        "features": encoded_names, "target": target, "splitFractions": split,
        "splitStrategy": "group" if group_field else "random_row", "groupField": group_field,
        "seed": seed, "missingPolicy": missing_policy, "imputers": imputers,
        "categoricalEncoders": vocabulary, "normalization": normalization,
        "normalizationParameters": transforms, "rows": final_rows,
        "excludedRows": excluded, "counts": row_counts, "groupCounts": group_counts,
        "targetStatistics": {
            "min": min(item["target"] for item in final_rows),
            "max": max(item["target"] for item in final_rows),
            "mean": sum(item["target"] for item in final_rows) / len(final_rows),
        },
        "warnings": warnings,
    }


def npz_bytes(dataset):
    import numpy as np
    output = io.BytesIO()
    rows = dataset["rows"]
    width = len(dataset["features"])
    np.savez_compressed(
        output,
        X=np.asarray([row["features"] for row in rows], dtype=np.float64).reshape((-1, width)),
        y=np.asarray([row["target"] for row in rows], dtype=np.float64),
        split=np.asarray([row["split"] for row in rows], dtype="U10"),
        source_row_index=np.asarray([row["sourceRowIndex"] for row in rows], dtype=np.int64),
        group=np.asarray([row.get("group") or "" for row in rows], dtype="U"),
        feature_names=np.asarray(dataset["features"], dtype="U"),
        target_name=np.asarray(dataset["target"], dtype="U"),
        metadata_json=np.asarray(json.dumps({key: value for key, value in dataset.items() if key != "rows"}, ensure_ascii=False), dtype="U"),
    )
    return output.getvalue()


def validation_residual_svg(report):
    pairs = report.get("pairs", [])
    values = [pair["residual"] for pair in pairs]
    if not values:
        return b'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="240"><text x="24" y="40">No valid residual pairs</text></svg>'
    low, high = min(values), max(values)
    span, width, height = max(high - low, 1e-9), 900, 360
    points = [f"{50 + (index / max(len(values) - 1, 1)) * 800:.1f},{300 - ((value - low) / span) * 240:.1f}"
              for index, value in enumerate(values)]
    zero_y = 300 - ((0 - low) / span) * 240 if low <= 0 <= high else None
    zero = f'<line x1="50" y1="{zero_y:.1f}" x2="850" y2="{zero_y:.1f}" stroke="#b45309" stroke-dasharray="5 4"/>' if zero_y is not None else ""
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">'
           f'<rect width="100%" height="100%" fill="white"/><text x="50" y="24" font-family="sans-serif" font-size="16">Validation residuals (simulated − measured), {report.get("units", "")}</text>'
           f'<line x1="50" y1="300" x2="850" y2="300" stroke="#475569"/><line x1="50" y1="50" x2="50" y2="300" stroke="#475569"/>{zero}'
           f'<polyline fill="none" stroke="#2563eb" stroke-width="2" points="{" ".join(points)}"/>'
           f'<text x="50" y="335" font-family="sans-serif" font-size="12">Pair index</text>'
           f'<text x="55" y="48" font-family="sans-serif" font-size="11">{high:.3f}</text>'
           f'<text x="55" y="318" font-family="sans-serif" font-size="11">{low:.3f}</text></svg>')
    return svg.encode("utf-8")


def extension_bundle(validation=None, comparison=None, provenance_data=None, dataset=None):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        included = {}
        for name, obj in (("validation", validation), ("comparison", comparison),
                          ("provenance", provenance_data), ("ml_dataset", dataset)):
            included[name] = obj is not None
            if obj is None:
                continue
            if name == "provenance" and isinstance(obj, list):
                archive.writestr("provenance/results.json", json_bytes({"experiments": obj}))
                for index, item in enumerate(obj):
                    safe_id = str((item.get("experimentSnapshot") or {}).get("id") or index).replace("/", "_")
                    archive.writestr(f"provenance/experiments/{safe_id}.json", json_bytes(item))
                continue
            archive.writestr(f"{name}/results.json", json_bytes(obj))
            if name == "validation":
                archive.writestr("validation/pairs.csv", csv_bytes(obj.get("pairs", [])))
                archive.writestr("validation/residuals.svg", validation_residual_svg(obj))
            elif name == "comparison":
                archive.writestr("comparison/numeric_comparison.csv", csv_bytes(obj.get("numericComparisons", [])))
                archive.writestr("comparison/structure_comparison.json", json_bytes(obj.get("structureComparisons", [])))
            elif name == "ml_dataset":
                records = [{"sourceRowIndex": row["sourceRowIndex"], **dict(zip(obj["features"], row["features"])),
                            obj["target"]: row["target"], "split": row["split"], "group": row.get("group")}
                           for row in obj["rows"]]
                archive.writestr("ml_dataset/dataset.csv", csv_bytes(records))
                archive.writestr("ml_dataset/dataset.npz", npz_bytes(obj))
        archive.writestr("manifest.json", json_bytes({
            "schemaVersion": "1.1", "createdAtUtc": utc_now(), "included": included,
            "datasetRows": len(dataset.get("rows", [])) if dataset else 0,
        }))
    return output.getvalue()
