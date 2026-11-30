import io
import json
import zipfile

import numpy as np
import pytest

from backend.research_extensions import (
    compare_experiments,
    dataset_rows,
    dataset_sources,
    extension_bundle,
    ml_dataset,
    npz_bytes,
    provenance_experiment,
    validation_report,
    validation_residual_svg,
)


def test_validation_requires_explicit_comparability_and_computes_metrics():
    rows = [{'m': -80, 's': -82}, {'m': -70, 's': -69}, {'m': None, 's': -60}]
    with pytest.raises(ValueError):
        validation_report(rows, 'm', 's', 'dB', False)
    result = validation_report(rows, 'm', 's', 'dB', True)
    assert result['metrics']['count'] == 2
    assert result['metrics']['bias'] == -0.5
    assert result['metrics']['mae'] == 1.5
    assert len(result['excludedRows']) == 1
    assert b'<svg' in validation_residual_svg(result)


def test_comparison_includes_per_array_metrics_and_does_not_assume_missing_fingerprints_match():
    first = {
        'id': 'a', 'name': 'A', 'kind': 'mobility',
        'configuration': {'frequencyGhz': 3.5}, 'results': {
            'rss': -80, 'steps': [{'receivedPowerDbm': -80, 'los': True}, {'receivedPowerDbm': -70, 'los': False}],
        },
    }
    second = {
        'id': 'b', 'name': 'B', 'kind': 'mobility',
        'configuration': {'frequencyGhz': 3.7}, 'results': {
            'rss': -75, 'steps': [{'receivedPowerDbm': -75, 'los': True}, {'receivedPowerDbm': -65, 'los': True}],
        },
    }
    report = compare_experiments([first, second])
    assert report['sameExperimentKind'] is True
    assert report['sameConfigurationFingerprint'] is False
    metrics = {item['path']: item['values'] for item in report['numericComparisons']}
    assert metrics['results.rss'] == [-80.0, -75.0]
    assert metrics['results.steps.receivedPowerDbm.mean'] == [-75.0, -70.0]
    structures = {item['path']: item['values'] for item in report['structureComparisons']}
    assert structures['results.steps.count'] == [2, 2]


def test_provenance_contains_complete_experiment_snapshot_and_explicit_source_byte_limitation():
    run = {
        'id': 'run-1', 'name': 'mobility', 'kind': 'mobility', 'status': 'done',
        'startedAtUtc': '2026-01-01T00:00:00Z', 'completedAtUtc': '2026-01-01T00:01:00Z',
        'durationMs': 60000, 'configurationFingerprint': 'a' * 64,
        'configuration': {'scene': {'sessionId': 'scene-1', 'archiveName': 'classroom.zip'}},
        'parameters': {'speedKmh': 3}, 'seed': 5,
        'results': {'steps': [{'receivedPowerDbm': -80}], 'filename': 'field.csv', 'datasetId': 'dataset-1'},
        'replay': {'endpoint': '/api/mobility', 'body': {'speedKmh': 3}}, 'error': None,
    }
    result = provenance_experiment(run)
    assert result['experimentSnapshot']['parameters']['speedKmh'] == 3
    assert len(result['snapshotSha256']) == 64
    assert len(result['resultsSha256']) == 64
    assert len(result['replayPayloadSha256']) == 64
    assert len(result['sourceArtifacts']) == 2
    assert all(item['contentRetainedInExperimentStore'] is False for item in result['sourceArtifacts'])


def test_dataset_sources_and_rows_support_measurement_mobility_channel_phy_and_radio_map():
    run = {
        'id': 'exp-1', 'name': 'mixed', 'kind': 'mobility',
        'results': {
            'validationRows': [{'lat': 45.0, 'measured': -80, 'simulated': -79}],
            'steps': [{'position': {'x': 1, 'y': 2}, 'receivedPowerDbm': -83, 'los': True}],
            'locations': [{'position': {'x': 3, 'y': 4}, 'rmsDelaySpreadNs': 18.0}],
            'points': [{'snrDb': 10, 'ber': 0.01}],
            'cells': [{'eastM': 4, 'northM': 5, 'rssDbm': -90}],
        },
    }
    schema = dataset_sources(run)
    assert {item['label'] for item in schema['sources']} == {
        'validationRows', 'steps', 'locations', 'points', 'cells',
    }
    rows, metadata = dataset_rows(run, 'results.steps')
    assert rows[0]['position.x'] == 1
    assert rows[0]['receivedPowerDbm'] == -83
    assert rows[0]['_experimentId'] == 'exp-1'
    assert metadata['exportedRows'] == 1


def test_ml_dataset_group_split_has_no_group_leakage_and_populates_splits():
    rows = [{'x': i, 'target': i * 2, 'routeId': f'route-{i // 4}'} for i in range(60)]
    dataset = ml_dataset(rows, ['x'], 'target', group_field='routeId', seed=9, normalization='standard')
    assignment = {}
    for item in dataset['rows']:
        group = rows[item['sourceRowIndex']]['routeId']
        assignment.setdefault(group, set()).add(item['split'])
    assert all(len(parts) == 1 for parts in assignment.values())
    assert all(dataset['counts'][key] > 0 for key in ('train', 'validation', 'test'))
    assert all(dataset['groupCounts'][key] > 0 for key in ('train', 'validation', 'test'))
    with np.load(io.BytesIO(npz_bytes(dataset))) as archive:
        assert archive['X'].shape == (60, 1)
        assert archive['y'].shape == (60,)
        assert archive['group'].shape == (60,)


def test_ml_dataset_fails_fast_when_group_count_cannot_fill_all_splits():
    rows = [{'x': 1, 'target': 2, 'route': 'A'}, {'x': 2, 'target': 3, 'route': 'B'}]
    with pytest.raises(ValueError, match='at least 3 distinct groups'):
        ml_dataset(rows, ['x'], 'target', group_field='route')


def test_ml_dataset_fits_imputation_and_scaling_on_training_only_and_encodes_unknown_categories():
    rows = [
        {'x': 1, 'kind': 'train-a', 'target': 2},
        {'x': 3, 'kind': 'train-b', 'target': 3},
        {'x': 1000, 'kind': 'test-only-category', 'target': 4},
        {'x': None, 'kind': 'train-a', 'target': 5},
        {'x': 5, 'kind': 'train-b', 'target': 6},
        {'x': 7, 'kind': 'train-a', 'target': 7},
    ]
    dataset = ml_dataset(
        rows, ['x', 'kind'], 'target', split={'train': .5, 'validation': .25, 'test': .25},
        feature_types={'x': 'numeric', 'kind': 'categorical'}, seed=4,
        missing_policy='impute', normalization='standard',
    )
    assert dataset['schemaVersion'] == '1.2'
    assert dataset['imputers']['x'] < 1000
    assert 'test-only-category' not in dataset['categoricalEncoders']['kind']['categories']
    assert dataset['normalizationParameters']['x']['offset'] < 1000


def test_bundle_contains_multiple_provenance_records_and_structural_comparison():
    dataset = ml_dataset([{'x': 1, 'y': 2}, {'x': 2, 'y': 3}, {'x': 3, 'y': 4}], ['x'], 'y')
    provenance = [
        {'experimentSnapshot': {'id': 'exp-a'}},
        {'experimentSnapshot': {'id': 'exp-b'}},
    ]
    comparison = {'numericComparisons': [], 'structureComparisons': [{'path': 'results.steps.count', 'values': [2, 3]}]}
    bundle = extension_bundle(comparison=comparison, provenance_data=provenance, dataset=dataset)
    with zipfile.ZipFile(io.BytesIO(bundle)) as archive:
        names = set(archive.namelist())
        assert 'manifest.json' in names
        assert 'comparison/structure_comparison.json' in names
        assert 'provenance/experiments/exp-a.json' in names
        assert 'provenance/experiments/exp-b.json' in names
        assert 'ml_dataset/dataset.npz' in names
        manifest = json.loads(archive.read('manifest.json'))
        assert manifest['datasetRows'] == 3
