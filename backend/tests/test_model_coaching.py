import asyncio
import json
import sqlite3
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import model_coaching, scribe
from app.audio import FRAME_BYTES
from app.main import create_app


@pytest.fixture
def conversation():
    client = TestClient(create_app())
    session_id = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    path = "/api/v1/sessions/" + session_id
    turns = [client.post(path + "/turns", json={"speaker": role, "text": text}).json()["turn_id"]
             for role, text in [("salesperson", "Welcome."), ("customer", "I need a trial."),
                                ("customer", "Later turn.")]]
    return client, session_id, turns


def test_model_context_citations_and_customer_gate(conversation, monkeypatch):
    client, session, (seller, customer, later) = conversation
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    monkeypatch.delenv("SALES_COPILOT_SENTIMENT_MODEL", raising=False)
    evidence = {"kind": "goal", "observation": "Wants a trial.", "turn_id": customer, "quote": "a trial"}
    def generate(model, context):
        assert model.startswith("fixture")
        assert [t["turn_id"] for t in context["turns"]] == [seller, customer]
        return model_coaching.Advice(findings=[evidence], suggested_reply="What would you like to try?")
    monkeypatch.setattr(model_coaching, "generate", generate)
    url = f"/api/v2/sessions/{session}/analysis"
    assert client.post(url, json={"turn_id": seller}).status_code == 422
    result = client.post(url, json={"turn_id": customer})
    assert result.json()["advice"]["findings"] == [evidence]
    assert result.json()["sentiment"]["status"] == "unconfigured"
    evidence["quote"] = "invented evidence"
    assert client.post(url, json={"turn_id": customer}).status_code == 200
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture-other")
    assert client.post(url, json={"turn_id": customer}).status_code == 502


def test_training_consent_and_idempotency(conversation, monkeypatch, tmp_path):
    client, session, (_, customer, _) = conversation
    db = tmp_path / "training.db"
    monkeypatch.setenv("SALES_COPILOT_EXAMPLES_DB", str(db))
    url = f"/api/v2/sessions/{session}/examples"
    data = dict(example_id=str(uuid4()), turn_id=customer, excerpt="Reviewed excerpt",
                original_suggestion="Reviewed reply", correction="Ask about timing", use_case="Discovery")
    assert client.post(url, json=data).status_code == 422
    assert not db.exists()
    data["training_consent"] = True
    for _ in range(2):
        assert client.post(url, json=data).status_code == 200
    assert client.post(url, json={**data, "correction": "Changed"}).status_code == 409
    with sqlite3.connect(db) as conn:
        rows = conn.execute("select payload from examples").fetchall()
    assert len(rows) == 1 and "I need a trial" not in rows[0][0]


@pytest.mark.parametrize("redaction_first", [True, False])
def test_scribe_partial_redaction_final_and_flush(conversation, monkeypatch, redaction_first):
    client, session, _ = conversation
    class Provider:
        async def __aenter__(self):
            self.events = asyncio.Queue()
            self.events.put_nowait({"message_type": "session_started"})
            return self
        async def __aexit__(self, *args):
            pass
        async def recv(self):
            return json.dumps(await self.events.get())
        async def send(self, message):
            chunk = json.loads(message)
            if not chunk["commit"]:
                self.events.put_nowait({"message_type": "partial_transcript", "text": "Hel"})
                return
            text = "Hello Sam"
            timed = {"message_type": "committed_transcript_with_timestamps", "text": text,
                     "words": [{"type": "word", "text": "Hello", "start": 0, "end": 0.05}]}
            redacted = {"message_type": "redacted_transcript", "text": text, "redacted_text": "Hello {NAME}"}
            self.events.put_nowait({"message_type": "committed_transcript", "text": text})
            for item in ([redacted, timed] if redaction_first else [timed, redacted]):
                self.events.put_nowait(item)
    monkeypatch.setenv("ELEVENLABS_API_KEY", "fictional")
    monkeypatch.setattr(scribe, "connect_scribe", lambda url, key: Provider())
    with client.websocket_connect(f"/api/v2/sessions/{session}/scribe") as ws:
        ws.send_json({"type": "start", "source_id": "tab", "consent_confirmed": True})
        assert ws.receive_json()["type"] == "audio_ready"
        ws.send_bytes(bytes(FRAME_BYTES))
        assert {ws.receive_json()["type"], ws.receive_json()["type"]} == {"partial_transcript", "audio_ack"}
        ws.send_json({"type": "stop"})
        record = ws.receive_json()["data"]
        assert record["segment"]["redacted_text"] == "Hello {NAME}"
        assert record["segment"]["speaker"] is None and record["turn"] is None
        assert ws.receive_json()["type"] == "audio_stopped"


def test_sentiment_uses_pretrained_model_label_map(monkeypatch, tmp_path):
    np = pytest.importorskip("numpy")
    from types import SimpleNamespace

    class Encoder:
        def encode(self, text):
            assert text == "That would help."
            return SimpleNamespace(ids=[0, 10, 2], attention_mask=[1, 1, 1], type_ids=[0, 0, 0])

    class Model:
        def get_inputs(self):
            return [SimpleNamespace(name="input_ids"), SimpleNamespace(name="attention_mask")]
        def run(self, outputs, feed):
            assert feed["input_ids"].tolist() == [[0, 10, 2]]
            assert feed["attention_mask"].dtype == np.int64
            return [np.array([[-1.2, 0.8, 1.3]])]

    monkeypatch.setenv("SALES_COPILOT_SENTIMENT_MODEL", str(tmp_path))
    monkeypatch.setattr(model_coaching, "load_sentiment", lambda path: (
        Encoder(), {"0": "negative", "1": "neutral", "2": "positive"}, Model()))
    assert model_coaching.sentiment("That would help.") == {"status": "ok", "label": "positive"}


def test_scribe_requires_consent_before_contacting_provider(conversation, monkeypatch):
    client, session, _ = conversation
    def unexpected(*args):
        pytest.fail("Contacted provider without participant agreement")
    monkeypatch.setattr(scribe, "connect_scribe", unexpected)
    with client.websocket_connect(f"/api/v2/sessions/{session}/scribe") as ws:
        ws.send_json({"type": "start", "source_id": "tab", "consent_confirmed": False})
        assert ws.receive_json()["type"] == "error"
