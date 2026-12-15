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
    def generate(endpoint, model, context):
        assert model.startswith("fixture")
        assert [t["turn_id"] for t in context["turns"]] == [seller, customer]
        return model_coaching.Advice(findings=[evidence], suggested_reply="What would you like to try?")
    monkeypatch.setattr(model_coaching, "generate", generate)
    url = f"/api/v2/sessions/{session}/analysis"
    assert client.post(url, json={"turn_id": seller}).status_code == 422
    result = client.post(url, json={"turn_id": customer})
    assert result.json()["advice"]["findings"] == [{**evidence, "start": 7, "end": 14, "n": 1}]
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
            self.events.put_nowait({"message_type": "committed_transcript_entities", "text": text, "entities": []})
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


def test_model_context_uses_capture_clock_and_refreshes_after_late_review(monkeypatch):
    from datetime import datetime, timedelta, timezone
    from app import store as store_module
    from app.speech_schemas import TranscriptSegment

    now = datetime(2026, 1, 1, tzinfo=timezone.utc)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    class Transcriber:
        def transcribe(self, window, source_id, segment_id, speaker, enable_coaching):
            return TranscriptSegment(source_id=source_id, segment_id=segment_id, speaker=speaker,
                                     text=source_id, is_final=True, start_ms=0, end_ms=100)

    monkeypatch.setattr(store_module, "datetime", Clock)
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    contexts = []
    def generate(endpoint, model, context):
        contexts.append([t["text"] for t in context["turns"]])
        return model_coaching.Advice(findings=[], suggested_reply=None)
    monkeypatch.setattr(model_coaching, "generate", generate)
    client = TestClient(create_app(Transcriber()))
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    path = "/api/v1/sessions/" + session
    for source in ("opening", "question", "answer"):
        now += timedelta(seconds=10)
        with client.websocket_connect(path + "/audio") as ws:
            ws.send_json({"type": "start", "source_id": source, "consent_confirmed": True})
            assert ws.receive_json()["type"] == "audio_ready"
            ws.send_bytes(b"\x20\x20" * (FRAME_BYTES // 2))
            assert ws.receive_json()["type"] == "audio_ack"
            ws.send_json({"type": "stop"})
            assert ws.receive_json()["type"] == "transcript_processed"
            assert ws.receive_json()["type"] == "audio_stopped"

    def review(source, role):
        result = client.post(path + "/transcripts/review", json=dict(source_id=source, segment_id="audio-1",
                                                                      text=source, speaker=role))
        return result.json()["turn"]["turn_id"]
    review("answer", "salesperson")
    target = review("question", "customer")
    url = "/api/v2/sessions/" + session
    assert client.post(url + "/analysis", json={"turn_id": target}).is_success
    assert client.get(url).json()["coaching"]["turn_id"] == target
    review("opening", "salesperson")
    # The late review lands before the coached turn, so the stored coaching no longer matches its context.
    assert client.get(url).json()["coaching"] is None
    assert target not in client.get(url).json()["coaching_by_turn"]
    assert client.post(url + "/analysis", json={"turn_id": target}).is_success
    assert client.get(url).json()["coaching"]["turn_id"] == target
    assert contexts == [["question"], ["opening", "question"]]
    assert [t["text"] for t in client.get(url).json()["turns"]] == ["opening", "question", "answer"]


def test_capture_readiness_separates_blockers_from_optional_coaching(monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_EXTENSION_ORIGIN", "chrome-extension://demo")
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    monkeypatch.delenv("SALES_COPILOT_LLM_MODEL", raising=False)
    client = TestClient(create_app())
    url = "/api/v2/capture/readiness?provider=scribe&extension_origin=chrome-extension://demo"
    result = client.get(url).json()
    assert len(result["blockers"]) == 1 and "ELEVENLABS_API_KEY" in result["blockers"][0]
    monkeypatch.setenv("ELEVENLABS_API_KEY", "fictional-key")
    result = client.get(url).json()
    assert result["blockers"] == [] and result["warnings"]
    assert "fictional-key" not in str(result)
    assert client.get(url.replace("demo", "different")).json()["blockers"]


def test_saved_contribution_can_be_inspected_and_withdrawn_after_restart(conversation, monkeypatch, tmp_path):
    client, session, (_, customer, _) = conversation
    monkeypatch.setenv("SALES_COPILOT_EXAMPLES_DB", str(tmp_path / "feedback.sqlite"))
    example = dict(example_id=str(uuid4()), turn_id=customer, excerpt="Edited quote",
                   original_suggestion="Edited reply", correction="Ask a question", use_case="Demo",
                   training_consent=True)
    assert client.post(f"/api/v2/sessions/{session}/examples", json=example).is_success
    restarted = TestClient(create_app())
    url = "/api/v2/examples"
    rows = restarted.get(url).json()
    assert len(rows) == 1 and rows[0]["example"]["session_id"] == session
    assert rows[0]["example"]["excerpt"] == "Edited quote"
    assert restarted.delete(url + "/" + example["example_id"]).is_success
    assert restarted.get(url).json() == []


@pytest.mark.parametrize("base,root,cloud", [
    (None, "http://127.0.0.1:11434/api", False),
    ("https://inference.example/team/api/", "https://inference.example/team/api", False),
    ("https://ollama.com", "https://ollama.com/api", True),
])
def test_readiness_and_analysis_share_ollama_endpoint(conversation, monkeypatch, base, root, cloud):
    from io import BytesIO
    from app import ollama

    client, session, (_, target, _) = conversation
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "demo")
    if base:
        monkeypatch.setenv("SALES_COPILOT_OLLAMA_BASE_URL", base)
        monkeypatch.setenv("OLLAMA_API_KEY", "test-only")
    else:
        monkeypatch.delenv("SALES_COPILOT_OLLAMA_BASE_URL", raising=False)
        monkeypatch.delenv("OLLAMA_API_KEY", raising=False)
    urls = []

    class Transport:
        def open(self, req, timeout):
            urls.append(req.full_url)
            assert req.get_header("Authorization") == ("Bearer test-only" if base else None)
            if req.get_method() == "GET":
                return BytesIO(b'{"models":[{"name":"demo:latest"}]}')
            body = json.loads(req.data)
            assert body["stream"] is False
            if cloud:
                assert "format" not in body
                assert "suggested_reply" in body["messages"][0]["content"]
            else:
                assert body["format"] == model_coaching.Advice.model_json_schema()
            content = {"findings": [{"kind": "goal", "observation": "Wants trial",
                                     "turn_id": target, "quote": "a trial"}], "suggested_reply": "Which features?"}
            return BytesIO(json.dumps({"message": {"content": json.dumps(content)}}).encode())

    monkeypatch.setattr(ollama, "build_opener", lambda handler: Transport())
    assert client.get("/api/v2/capture/readiness", params={"provider": "scribe", "extension_origin": "demo"}).json()["warnings"] == []
    response = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": target})
    assert response.json()["advice"]["suggested_reply"] == "Which features?"
    assert urls == [root + "/tags", root + "/chat"]


def test_cloud_missing_key_reports_configuration_error(conversation, monkeypatch):
    client, session, (_, target, _) = conversation
    monkeypatch.setenv("SALES_COPILOT_OLLAMA_BASE_URL", "https://ollama.com/api")
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "demo")
    monkeypatch.delenv("OLLAMA_API_KEY", raising=False)
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": target})
    assert result.status_code == 503
    assert "OLLAMA_API_KEY" in result.json()["detail"]


def coach_with(monkeypatch, advice, contexts=None):
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    monkeypatch.delenv("SALES_COPILOT_OLLAMA_BASE_URL", raising=False)
    monkeypatch.delenv("OLLAMA_API_KEY", raising=False)
    def generate(endpoint, model, context):
        if contexts is not None:
            contexts.append([t["turn_id"] for t in context["turns"]])
        return model_coaching.Advice.model_validate(advice(context))
    monkeypatch.setattr(model_coaching, "generate", generate)



def test_findings_get_exact_non_overlapping_spans_numbered_in_reading_order(monkeypatch):
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    path = "/api/v1/sessions/" + session
    text = ["Price matters.", "too slow, too slow, and too expensive for us."]
    first, second = [client.post(path + "/turns", json={"speaker": "customer", "text": t}).json()["turn_id"]
                     for t in text]
    finding = lambda turn, quote: {"kind": "concern", "observation": "Seen.", "turn_id": turn, "quote": quote}
    coach_with(monkeypatch, lambda context: {"suggested_reply": "Which part matters most?", "findings": [
        finding(second, "too expensive"),
        finding(second, "too slow"),
        finding(second, "too slow"),            # repeated quote takes the next occurrence
        finding(second, "too slow, too slow"),  # can only overlap earlier marks: dropped
        finding(first, "Price"),                # earlier turn is numbered first
    ]})
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": second}).json()
    spans = [(f["n"], f["turn_id"], f["start"], f["end"]) for f in result["advice"]["findings"]]
    assert spans == [(1, first, 0, 5), (2, second, 0, 8), (3, second, 10, 18), (4, second, 24, 37)]
    turn_text = dict(zip([first, second], text))
    assert all(turn_text[f["turn_id"]][f["start"]:f["end"]] == f["quote"] for f in result["advice"]["findings"])


def test_coaching_is_kept_with_the_session_until_its_context_changes(monkeypatch):
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    path = "/api/v1/sessions/" + session
    add = lambda role, text: client.post(path + "/turns", json={"speaker": role, "text": text}).json()["turn_id"]
    first, second = add("customer", "I need a trial."), add("customer", "Is setup quick?")
    contexts = []
    coach_with(monkeypatch, lambda context: {"suggested_reply": None, "findings": [
        {"kind": "question", "observation": "Asks.", "turn_id": context["turns"][-1]["turn_id"],
         "quote": context["turns"][-1]["text"]}]}, contexts)
    url = "/api/v2/sessions/" + session
    assert client.get(url).json()["coaching"] is None
    coached = client.post(url + "/analysis", json={"turn_id": second}).json()
    assert client.get(url).json()["coaching"] == coached
    # Asking again with the same context reuses the stored result instead of calling the model.
    assert client.post(url + "/analysis", json={"turn_id": first}).json()["turn_id"] == first
    assert client.post(url + "/analysis", json={"turn_id": second}).json() == coached
    assert len(contexts) == 2 and client.get(url).json()["coaching"] == coached
    by_turn = client.get(url).json()["coaching_by_turn"]
    assert set(by_turn) == {first, second} and by_turn[second] == coached
    # A later turn does not change the context of an earlier one.
    add("salesperson", "It takes ten minutes.")
    assert client.get(url).json()["coaching"] == coached
    # A different model generates afresh.
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture-other")
    assert client.post(url + "/analysis", json={"turn_id": second}).json()["model"] == "fixture-other"
    assert len(contexts) == 3



class FakeClaude:
    """Records the request and returns a canned parsed reply instead of calling the API."""
    calls = []
    reply = None
    stop_reason = "end_turn"

    def __init__(self, **options):
        self.options = options
        self.beta = self
        self.messages = self

    def parse(self, **request):
        from types import SimpleNamespace
        FakeClaude.calls.append(request)
        return SimpleNamespace(stop_reason=FakeClaude.stop_reason, parsed_output=FakeClaude.reply)


@pytest.fixture
def claude(monkeypatch):
    FakeClaude.calls, FakeClaude.reply, FakeClaude.stop_reason = [], None, "end_turn"
    monkeypatch.setattr(model_coaching.anthropic, "Anthropic", FakeClaude)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-only")
    return FakeClaude


def test_claude_takes_over_when_ollama_fails_and_reports_the_provider(conversation, monkeypatch, claude):
    client, session, (_, customer, _) = conversation
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    def unreachable(endpoint, model, context):
        raise ConnectionRefusedError()
    monkeypatch.setattr(model_coaching, "generate", unreachable)
    claude.reply = model_coaching.Advice(findings=[{"kind": "goal", "observation": "Wants a trial.",
                                                    "turn_id": customer, "quote": "a trial"}],
                                         suggested_reply="Shall we start one today?")
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": customer}).json()
    assert (result["provider"], result["model"]) == ("claude", "claude-opus-5-5")
    assert result["advice"]["findings"][0]["start"] == 7
    request = claude.calls[0]
    assert request["output_format"] is model_coaching.Advice
    assert request["fallbacks"] == "default" and request["system"] == model_coaching.INSTRUCTION
    assert [t["turn_id"] for t in json.loads(request["messages"][0]["content"])["turns"]][-1] == customer
    # The stored Claude result is reused while Ollama is still down, without another call.
    assert client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": customer}).json() == result
    assert len(claude.calls) == 1


def test_ollama_answers_first_and_claude_is_never_called(conversation, monkeypatch, claude):
    client, session, (_, customer, _) = conversation
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    monkeypatch.setattr(model_coaching, "generate",
                        lambda endpoint, model, context: model_coaching.Advice(findings=[], suggested_reply=None))
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": customer}).json()
    assert result["provider"] == "ollama" and claude.calls == []


def test_provider_order_can_keep_coaching_local(conversation, monkeypatch, claude):
    client, session, (_, customer, _) = conversation
    monkeypatch.setenv("SALES_COPILOT_COACH_PROVIDERS", "ollama")
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    def unreachable(endpoint, model, context):
        raise ConnectionRefusedError()
    monkeypatch.setattr(model_coaching, "generate", unreachable)
    assert client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": customer}).status_code == 502
    assert claude.calls == []
    monkeypatch.setenv("SALES_COPILOT_COACH_PROVIDERS", "ollama,gpt")
    assert client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": customer}).status_code == 503


def test_claude_refusal_or_invented_quote_is_not_shown(conversation, monkeypatch, claude):
    client, session, (_, customer, _) = conversation
    url = f"/api/v2/sessions/{session}/analysis"
    claude.reply = model_coaching.Advice(findings=[{"kind": "goal", "observation": "Invented.",
                                                    "turn_id": customer, "quote": "not in the call"}],
                                         suggested_reply="Reply.")
    assert client.post(url, json={"turn_id": customer}).status_code == 502
    claude.reply.findings[0].quote = "a trial"
    claude.stop_reason = "refusal"
    assert client.post(url, json={"turn_id": customer}).status_code == 502


def test_no_configured_provider_explains_both_options(conversation, monkeypatch):
    client, session, (_, customer, _) = conversation
    monkeypatch.delenv("SALES_COPILOT_LLM_MODEL", raising=False)
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": customer})
    assert result.status_code == 503
    assert "SALES_COPILOT_LLM_MODEL" in result.json()["detail"] and "ANTHROPIC_API_KEY" in result.json()["detail"]


@pytest.mark.parametrize("facts,reply,shown,check", [
    ([], "We offer a free 90-day trial.", "safe",
     {"status": "replaced", "unsupported_claims": ["90-day", "free", "trial"]}),
    (["Trials last 14 days."], "Trials last 14 days. Shall I set one up?", "as written", {"status": "ok"}),
])
def test_reply_promises_need_an_approved_fact(monkeypatch, facts, reply, shown, check):
    from app.claims import SAFE_REPLY

    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo", "facts": facts}}).json()["session_id"]
    turn = client.post(f"/api/v1/sessions/{session}/turns",
                       json={"speaker": "customer", "text": "Is there a trial?"}).json()["turn_id"]
    coach_with(monkeypatch, lambda context: {"suggested_reply": reply, "findings": [
        {"kind": "question", "observation": "Asks about a trial.", "turn_id": turn, "quote": "Is there a trial?"}]})
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": turn}).json()
    assert result["advice"]["suggested_reply"] == (SAFE_REPLY if shown == "safe" else reply)
    assert result["reply_check"] == check
    assert len(result["advice"]["findings"]) == 1  # the customer's question is still marked


def test_pre_call_check_produces_a_sample_suggestion_through_the_real_path(claude):
    client = TestClient(create_app())
    claude.reply = model_coaching.Advice(findings=[{"kind": "question", "observation": "Asks about a trial.",
                                                    "turn_id": "sample-2", "quote": "Is there a trial"}],
                                         suggested_reply="Trials last 14 days. Which team would start?")
    result = client.post("/api/v2/coaching/check").json()
    assert (result["provider"], result["suggested_reply"], result["reply_replaced"]) == (
        "claude", "Trials last 14 days. Which team would start?", False)
    assert result["quotes"] == ["Is there a trial"] and result["seconds"] >= 0
    # The capture page marks the sample line the way the panel marks a real one.
    assert result["findings"] == [{"kind": "question", "quote": "Is there a trial", "observation": "Asks about a trial."}]
    # The rehearsal can use the rep's own facts, so they see the reply their call would get.
    claude.reply.suggested_reply = "Our pilot runs 30 days. Which team would start?"
    own = client.post("/api/v2/coaching/check", json={"product": {"name": "Deskly", "facts": ["Our pilot runs 30 days."]}}).json()
    assert (own["suggested_reply"], own["reply_replaced"], own["facts"]) == (
        "Our pilot runs 30 days. Which team would start?", False, ["Our pilot runs 30 days."])
    assert client.post("/api/v2/coaching/check").json()["reply_replaced"] is True  # not a fact of the sample product
    claude.reply.suggested_reply = "Trials last 14 days. Which team would start?"
    # The check applies the same safeguards: an invented promise is replaced, an invented quote fails.
    claude.reply.suggested_reply = "Yes, a free 30-day trial."
    assert client.post("/api/v2/coaching/check").json()["reply_replaced"] is True
    claude.reply.findings[0].quote = "not in the call"
    assert client.post("/api/v2/coaching/check").status_code == 502


def test_pre_call_check_without_any_provider_says_how_to_enable_one():
    result = TestClient(create_app()).post("/api/v2/coaching/check")
    assert result.status_code == 503 and "ANTHROPIC_API_KEY" in result.json()["detail"]


def test_readiness_separates_transcription_from_coaching_and_shows_where_data_goes(monkeypatch, claude):
    monkeypatch.setenv("SALES_COPILOT_EXTENSION_ORIGIN", "chrome-extension://demo")
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    client = TestClient(create_app())
    url = "/api/v2/capture/readiness?provider=scribe&extension_origin=chrome-extension://demo"
    result = client.get(url).json()
    assert result["transcription"] == {"ready": False, "problems": ["Set ELEVENLABS_API_KEY and restart the backend."]}
    assert result["coaching"] == {"ready": True, "problems": []}
    assert result["data_flow"]["audio"].startswith("ElevenLabs")
    assert result["data_flow"]["reviewed_text_and_facts"] == ["Claude (claude-opus-5-5) at Anthropic"]
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    result = client.get(url.replace("scribe", "local")).json()
    assert result["coaching"]["ready"] is False and "ANTHROPIC_API_KEY" in result["coaching"]["problems"][0]
    assert result["data_flow"]["audio"] == "Stays on this computer (local Whisper)"
    assert result["warnings"] == []  # Local Whisper capture is not blocked or warned about coaching


def test_ollama_waits_less_when_another_provider_can_take_over(monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    seen = []
    monkeypatch.setattr(model_coaching, "generate", lambda endpoint, model, context: seen.append(endpoint.chat_timeout))
    def timeout():
        coaches, problems = model_coaching.configured_coaches()
        coaches[0][1]({})
        return seen[-1]
    assert timeout() == 90                       # Ollama alone: a slow local model still gets to answer
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-only")
    assert timeout() == 20                       # Claude can take over, so don't keep the rep waiting
    monkeypatch.setenv("SALES_COPILOT_COACH_PROVIDERS", "claude,ollama")
    assert model_coaching.configured_coaches()[0][0][0][0] == "claude"
    monkeypatch.delenv("SALES_COPILOT_COACH_PROVIDERS")
    monkeypatch.setenv("SALES_COPILOT_OLLAMA_TIMEOUT", "45")
    assert timeout() == 45
    monkeypatch.setenv("SALES_COPILOT_OLLAMA_TIMEOUT", "soon")
    coaches, problems = model_coaching.configured_coaches()
    assert [c[0][0] for c in coaches] == ["claude"] and "SALES_COPILOT_OLLAMA_TIMEOUT" in problems[0]


def test_examples_status_reports_whether_saving_is_on(monkeypatch, tmp_path):
    monkeypatch.delenv("SALES_COPILOT_EXAMPLES_DB", raising=False)
    client = TestClient(create_app())
    assert client.get("/api/v2/examples/status").json() == {"enabled": False}
    off = client.get("/api/v2/examples")
    assert off.status_code == 503
    assert off.json()["detail"].startswith("Saving training examples is turned off on this server.")

    monkeypatch.setenv("SALES_COPILOT_EXAMPLES_DB", str(tmp_path / "examples.sqlite"))
    assert client.get("/api/v2/examples/status").json() == {"enabled": True}
    assert client.get("/api/v2/examples").json() == []


@pytest.mark.parametrize("page", ["/", "/baseline", "/workspace/captured-calls"])
def test_pages_hide_saved_examples_when_saving_is_off(page):
    client = TestClient(create_app())
    assert '<script defer src="/workspace/assets/features.js"></script>' in client.get(page).text
    assert client.get("/workspace/assets/features.js").status_code == 200


def test_reply_parts_cite_only_real_findings_in_reply_order(monkeypatch):
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo", "facts": ["Trials last 14 days."]}}
                          ).json()["session_id"]
    turn = client.post(f"/api/v1/sessions/{session}/turns", json={
        "speaker": "customer", "text": "We keep double-booking rooms. Is there a trial?"}).json()["turn_id"]
    reply = "Trials last 14 days. How often does the double-booking happen?"
    coach_with(monkeypatch, lambda context: {"suggested_reply": reply, "findings": [
        {"kind": "concern", "observation": "Rooms clash.", "turn_id": turn, "quote": "We keep double-booking rooms."},
        {"kind": "question", "observation": "Asks about a trial.", "turn_id": turn, "quote": "Is there a trial?"}],
        "reply_basis": [
            {"text": "Trials last 14 days.", "quotes": ["Is there a trial?", "not a finding"]},
            {"text": "Not in the reply.", "quotes": ["Is there a trial?"]},
            {"text": "How often does the double-booking happen?", "quotes": ["We keep double-booking rooms."]}]})
    advice = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": turn}).json()["advice"]
    # Each kept part is a real span of the reply, citing only quotes the coach marked; the rest is dropped.
    assert advice["reply_parts"] == [{"start": 0, "end": 20, "quotes": ["Is there a trial?"]},
                                     {"start": 21, "end": 62, "quotes": ["We keep double-booking rooms."]}]
    assert [reply[p["start"]:p["end"]] for p in advice["reply_parts"]] == [
        "Trials last 14 days.", "How often does the double-booking happen?"]


def test_replaced_reply_has_no_cited_parts(monkeypatch):
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    turn = client.post(f"/api/v1/sessions/{session}/turns",
                       json={"speaker": "customer", "text": "Is there a trial?"}).json()["turn_id"]
    coach_with(monkeypatch, lambda context: {"suggested_reply": "We offer a free 90-day trial.", "findings": [
        {"kind": "question", "observation": "Asks.", "turn_id": turn, "quote": "Is there a trial?"}],
        "reply_basis": [{"text": "We offer a free 90-day trial.", "quotes": ["Is there a trial?"]}]})
    advice = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": turn}).json()["advice"]
    assert advice["reply_parts"] == []


def test_neighbouring_parts_that_answer_the_same_thing_are_merged():
    parts = [model_coaching.ReplyPart(text="Yes, I'll send it today.", quotes=["Can you send it?"]),
             model_coaching.ReplyPart(text="Who else should see it?", quotes=["Can you send it?"])]
    reply = "Yes, I'll send it today. Who else should see it?"
    assert model_coaching.reply_parts(reply, parts, {"Can you send it?"}) == [
        {"start": 0, "end": len(reply), "quotes": ["Can you send it?"]}]
