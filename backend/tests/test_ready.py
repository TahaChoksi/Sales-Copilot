from fastapi.testclient import TestClient

from app import main
from app.main import create_app


def test_health_stays_cheap_and_unchanged():
    assert TestClient(create_app()).get("/health").json() == {"status": "ok", "version": "0.1.0"}


def test_ready_reports_memory_storage_and_no_coach():
    body = TestClient(create_app()).get("/ready").json()
    assert body["status"] == "ready"
    assert body["storage"] == {"kind": "memory", "reachable": True}
    assert body["coaching"] == {"configured": False, "providers": []}
    assert body["transcription"] == {"scribe": False, "local": False}


def test_ready_reports_sqlite_and_providers_without_secrets(monkeypatch, tmp_path):
    monkeypatch.setenv("SALES_COPILOT_SESSIONS_DB", str(tmp_path / "sessions.db"))
    monkeypatch.setenv("SALES_COPILOT_COACH_PROVIDERS", "claude")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-fictional-secret")
    monkeypatch.setenv("ELEVENLABS_API_KEY", "xi-fictional-secret")
    response = TestClient(create_app()).get("/ready")
    assert response.status_code == 200
    body = response.json()
    assert body["storage"] == {"kind": "sqlite", "reachable": True}
    assert body["coaching"]["configured"] and body["coaching"]["providers"][0]["provider"] == "claude"
    assert body["transcription"]["scribe"] is True
    assert "fictional-secret" not in response.text and str(tmp_path) not in response.text


def test_ready_is_503_when_storage_is_unreachable(monkeypatch, tmp_path):
    monkeypatch.setenv("SALES_COPILOT_SESSIONS_DB", str(tmp_path / "sessions.db"))
    app = create_app()

    def down(self):
        raise OSError("connection to postgres://user:password@db failed")
    monkeypatch.setattr(main.SqliteDatabase, "ping", down)
    response = TestClient(app).get("/ready")
    assert response.status_code == 503
    assert response.json()["status"] == "unavailable"
    assert response.json()["storage"] == {"kind": "sqlite", "reachable": False}
    assert "password" not in response.text
