# Colab backend test dependency fix

## Root cause

The backend API tests import `fastapi.testclient.TestClient`. With the installed Starlette version, importing `starlette.testclient` requires `httpx2`. Installing `pytest` alone does not satisfy this dependency.

## Durable correction

- `backend/requirements-test.txt` remains the single source of truth for `pytest` and `httpx2`.
- `setup.sh` installs these test dependencies into the project interpreter on every setup run, including when `.venv` already exists.
- The setup step verifies that both modules are importable and that `starlette.testclient.TestClient` itself imports successfully.
- Both Colab notebooks install the requirements file unconditionally in the same `.venv` interpreter immediately before pytest, then verify imports before test collection.

This change does not alter application runtime dependencies or research-export numerical formats.
