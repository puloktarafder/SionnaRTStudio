import io
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import research_api


SAMPLE_RUNS = [
    {
        'id': 'mob-1', 'name': 'Mobility A', 'kind': 'mobility', 'status': 'done',
        'startedAtUtc': '2026-01-01T00:00:00Z', 'completedAtUtc': '2026-01-01T00:01:00Z',
        'durationMs': 1000, 'configurationFingerprint': 'f' * 64,
        'configuration': {'freqGhz': 3.5}, 'parameters': {'speedKmh': 3}, 'seed': 7,
        'results': {'steps': [
            {'distanceM': 0, 'receivedPowerDbm': -80, 'routeId': 'r1'},
            {'distanceM': 1, 'receivedPowerDbm': -81, 'routeId': 'r1'},
            {'distanceM': 2, 'receivedPowerDbm': -82, 'routeId': 'r2'},
            {'distanceM': 3, 'receivedPowerDbm': -83, 'routeId': 'r2'},
            {'distanceM': 4, 'receivedPowerDbm': -84, 'routeId': 'r3'},
            {'distanceM': 5, 'receivedPowerDbm': -85, 'routeId': 'r3'},
        ]},
        'error': None, 'replay': None,
    },
    {
        'id': 'phy-1', 'name': 'PHY A', 'kind': 'phy_sweep', 'status': 'done',
        'startedAtUtc': '2026-01-01T00:00:00Z', 'completedAtUtc': '2026-01-01T00:01:00Z',
        'durationMs': 1000, 'configurationFingerprint': 'a' * 64,
        'configuration': {'freqGhz': 3.5}, 'parameters': {}, 'seed': 7,
        'results': {'points': [{'snrDb': 5, 'ber': .1}, {'snrDb': 10, 'ber': .01}]},
        'error': None, 'replay': None,
    },
    {
        'id': 'meas-1', 'name': 'Measurement validation', 'kind': 'measurement_raytrace', 'status': 'done',
        'startedAtUtc': '2026-01-01T00:00:00Z', 'completedAtUtc': '2026-01-01T00:01:00Z',
        'durationMs': 1000, 'configurationFingerprint': 'b' * 64,
        'configuration': {}, 'parameters': {}, 'seed': None,
        'results': {'validationRows': [
            {'measuredDbm': -80, 'simulatedDbm': -81},
            {'measuredDbm': -70, 'simulatedDbm': -69},
        ]},
        'error': None, 'replay': None,
    },
]


def make_client(monkeypatch):
    monkeypatch.setattr(research_api, 'list_experiments', lambda limit: SAMPLE_RUNS)
    app = FastAPI()
    app.include_router(research_api.research_router)
    return TestClient(app)


def test_api_dataset_schema_and_ml_export_from_mobility_rows(monkeypatch):
    client = make_client(monkeypatch)
    schema = client.get('/api/research/ml-dataset-schema/mob-1')
    assert schema.status_code == 200
    source = schema.json()['sources'][0]
    assert source['id'] == 'results.steps'
    assert 'receivedPowerDbm' in source['fields']

    response = client.post('/api/research/ml-dataset/mob-1', json={
        'rowSource': 'results.steps', 'features': ['distanceM'],
        'target': 'receivedPowerDbm', 'groupField': 'routeId', 'seed': 1,
    })
    assert response.status_code == 200
    dataset = response.json()
    assert len(dataset['rows']) == 6
    assert dataset['sourceMetadata']['source'] == 'results.steps'
    assert dataset['splitStrategy'] == 'group'


def test_api_provenance_and_multi_experiment_bundle(monkeypatch):
    client = make_client(monkeypatch)
    provenance = client.get('/api/research/provenance/mob-1')
    assert provenance.status_code == 200
    assert len(provenance.json()['snapshotSha256']) == 64

    response = client.post('/api/research/bundle', json={'experimentIds': ['mob-1', 'phy-1']})
    assert response.status_code == 200
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        names = set(archive.namelist())
        assert 'provenance/experiments/mob-1.json' in names
        assert 'provenance/experiments/phy-1.json' in names
        assert 'comparison/structure_comparison.json' in names


def test_api_rejects_dataset_request_without_saved_rows(monkeypatch):
    client = make_client(monkeypatch)
    response = client.post('/api/research/ml-dataset/missing-rows', json={
        'features': ['x'], 'target': 'y',
    })
    assert response.status_code == 404


def test_api_validation_requires_confirmation_and_returns_metrics(monkeypatch):
    client = make_client(monkeypatch)
    rejected = client.post('/api/research/validation/meas-1', json={
        'measuredField': 'measuredDbm', 'simulatedField': 'simulatedDbm',
        'units': 'dBm', 'comparabilityConfirmed': False,
    })
    assert rejected.status_code == 400
    accepted = client.post('/api/research/validation/meas-1', json={
        'measuredField': 'measuredDbm', 'simulatedField': 'simulatedDbm',
        'units': 'dBm', 'comparabilityConfirmed': True,
    })
    assert accepted.status_code == 200
    assert accepted.json()['metrics']['count'] == 2
    assert accepted.json()['metrics']['mae'] == 1.0


def test_api_rejects_non_object_json_body(monkeypatch):
    client = make_client(monkeypatch)
    response = client.post('/api/research/comparison', json=['mob-1', 'phy-1'])
    assert response.status_code == 400
