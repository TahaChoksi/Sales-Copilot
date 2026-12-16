"""Scribe relay failures and capture limits, against a fake upstream: the session must outlive the stream."""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.exceptions import ConnectionClosedError

from app import audio, scribe
from app.audio import FRAME_BYTES, MAX_MESSAGE_BYTES, MessageLimit
from app.main import create_app


class Provider:
    """Commits each committed chunk as one timed segment; `fail` decides what happens on a later chunk."""

    def __init__(self, fail=None, after=1):
        self.fail, self.after, self.chunks = fail, after, 0

    async def __aenter__(self):
        self.events = asyncio.Queue()
        self.events.put_nowait({"message_type": "session_started"})
        return self

    async def __aexit__(self, *args):
        pass

    async def recv(self):
        event = await self.events.get()
        if isinstance(event, Exception):
            raise event
        return event if isinstance(event, str) else json.dumps(event)

    async def send(self, message):
        chunk = json.loads(message)
        self.chunks += 1
        if self.fail is not None and self.chunks > self.after:
            self.events.put_nowait(self.fail)
            return
        if chunk["commit"]:
            text = f"Segment {self.chunks}"
            self.events.put_nowait({"message_type": "committed_transcript", "text": text})
            self.events.put_nowait({"message_type": "committed_transcript_with_timestamps", "text": text,
                                    "words": [{"type": "word", "text": text, "start": 0, "end": 0.05}]})
            self.events.put_nowait({"message_type": "redacted_transcript", "text": text, "redacted_text": text})


@pytest.fixture
def capture(monkeypatch):
    monkeypatch.setenv("ELEVENLABS_API_KEY", "fictional")
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    providers = []

    def use(*items):
        providers.extend(items)
        monkeypatch.setattr(scribe, "connect_scribe", lambda url, key: providers.pop(0))
    return client, session, use


def start(ws, source):
    ws.send_json({"type": "start", "source_id": source, "consent_confirmed": True})
    assert ws.receive_json()["type"] == "audio_ready"


def closed_with(ws, code):
    """Read up to the error event and the close; return the event and close reason."""
    while (event := ws.receive_json())["type"] != "error":
        pass
    with pytest.raises(WebSocketDisconnect) as caught:
        ws.receive_json()
    assert event["code"] == code
    return caught.value.code, caught.value.reason


def committed_segment(ws):
    ws.send_bytes(bytes(FRAME_BYTES))
    assert ws.receive_json()["type"] == "audio_ack"
    ws.send_json({"type": "stop"})
    record = ws.receive_json()
    assert record["type"] == "transcript_processed"
    assert ws.receive_json()["type"] == "audio_stopped"
    return record["data"]


def test_upstream_disconnect_keeps_session_and_a_new_socket_resumes(capture):
    client, session, use = capture
    use(Provider(fail=ConnectionClosedError(None, None)), Provider())
    path = f"/api/v2/sessions/{session}/scribe"
    with client.websocket_connect(path) as ws:
        start(ws, "tab-1")
        ws.send_bytes(bytes(FRAME_BYTES))
        assert ws.receive_json()["type"] == "audio_ack"
        ws.send_bytes(bytes(FRAME_BYTES))
        close, reason = closed_with(ws, "scribe_disconnected")
    assert close == 1013 and "reconnect with a new source_id" in reason
    assert client.get(f"/api/v1/sessions/{session}").json()["status"] == "active"
    with client.websocket_connect(path) as ws:
        start(ws, "tab-2")
        assert committed_segment(ws)["segment"]["source_id"] == "tab-2"
    segments = client.get(f"/api/v1/sessions/{session}/transcripts").json()["segments"]
    assert [s["segment"]["source_id"] for s in segments] == ["tab-2"]


def test_disconnect_keeps_segments_committed_earlier(capture):
    client, session, use = capture
    use(Provider(), Provider(fail=ConnectionClosedError(None, None), after=0))
    path = f"/api/v2/sessions/{session}/scribe"
    with client.websocket_connect(path) as ws:
        start(ws, "tab-1")
        committed_segment(ws)
    with client.websocket_connect(path) as ws:
        start(ws, "tab-2")
        ws.send_bytes(bytes(FRAME_BYTES))
        closed_with(ws, "scribe_disconnected")
    segments = client.get(f"/api/v1/sessions/{session}/transcripts").json()["segments"]
    assert [s["segment"]["text"] for s in segments] == ["Segment 2"]


@pytest.mark.parametrize("fail,code,close", [
    ({"message_type": "rate_limited"}, "scribe_rate_limited", 1013),
    ({"message_type": "session_time_limit_exceeded"}, "scribe_session_time_limit_exceeded", 1013),
    ({"message_type": "auth_error"}, "scribe_auth_error", 1011),
    ("not json", "scribe_unexpected_response", 1011),
    ({"message_type": "surprise"}, "scribe_unexpected_response", 1011),
    (TimeoutError(), "scribe_timeout", 1013),
    (RuntimeError("provider text"), "scribe_unavailable", 1011),
])
def test_upstream_errors_close_with_actionable_code_and_session_stays_usable(capture, fail, code, close):
    client, session, use = capture
    use(Provider(fail=fail, after=0))
    with client.websocket_connect(f"/api/v2/sessions/{session}/scribe") as ws:
        start(ws, "tab")
        ws.send_bytes(bytes(FRAME_BYTES))
        assert closed_with(ws, code)[0] == close
    path = f"/api/v1/sessions/{session}"
    assert client.get(path).json()["status"] == "active"
    assert client.post(path + "/turns", json={"speaker": "customer", "text": "Still here."}).status_code == 200


def test_unreachable_scribe_is_retryable(capture, monkeypatch):
    client, session, _ = capture
    def refuse(url, key):
        raise OSError("connection refused")
    monkeypatch.setattr(scribe, "connect_scribe", refuse)
    with client.websocket_connect(f"/api/v2/sessions/{session}/scribe") as ws:
        ws.send_json({"type": "start", "source_id": "tab", "consent_confirmed": True})
        assert closed_with(ws, "scribe_unavailable")[0] == 1013


def test_scribe_rejects_oversized_frames(capture):
    client, session, use = capture
    use(Provider())
    with client.websocket_connect(f"/api/v2/sessions/{session}/scribe") as ws:
        start(ws, "tab")
        ws.send_bytes(bytes(MAX_MESSAGE_BYTES + 1))
        close, reason = closed_with(ws, "audio_frame_too_large")
    assert close == 1008 and str(MAX_MESSAGE_BYTES) in reason
    assert client.get(f"/api/v1/sessions/{session}").json()["status"] == "active"


def test_scribe_rejects_message_floods(capture, monkeypatch):
    client, session, use = capture
    monkeypatch.setattr(audio, "MESSAGE_BURST", 3)
    monkeypatch.setattr(audio, "MESSAGES_PER_SECOND", 0)
    use(Provider())
    with client.websocket_connect(f"/api/v2/sessions/{session}/scribe") as ws:
        start(ws, "tab")
        for _ in range(4):
            ws.send_bytes(bytes(FRAME_BYTES))
        assert closed_with(ws, "audio_rate_exceeded")[0] == 1008


def test_message_limit_allows_real_time_and_catch_up_bursts_but_not_floods():
    now = [0.0]
    limit = MessageLimit(lambda: now[0])
    frame = {"bytes": bytes(FRAME_BYTES)}
    for _ in range(36000):  # An hour of real-time capture.
        now[0] += 0.1
        assert limit.check(frame) is None
    now[0] += 16
    assert all(limit.check(frame) is None for _ in range(160))  # 16 s stalled tab, sent at once.
    assert any(limit.check(frame) for _ in range(1000))
    assert limit.check({"text": "x" * (MAX_MESSAGE_BYTES + 1)})[0] == "audio_frame_too_large"
