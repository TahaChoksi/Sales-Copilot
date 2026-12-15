import json
import logging
import threading
import urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient

from app import crm, model_coaching
from app.main import create_app


def run_call(client, turns, end=True):
    session = client.post("/api/v1/sessions", json={"product": {"name": "Roomwise"}}).json()["session_id"]
    ids = [client.post(f"/api/v1/sessions/{session}/turns", json={"speaker": s, "text": t}).json()["turn_id"]
           for s, t in turns]
    if end:
        client.post(f"/api/v1/sessions/{session}/end")
    return session, ids


CALL = [
    ("salesperson", "Thanks for joining. What made you look at Roomwise?"),
    ("customer", "Our goal is to stop double-booking rooms."),
    ("customer", "Does it integrate with Outlook?"),
    ("salesperson", "It syncs with Microsoft 365 calendars."),
    ("customer", "It's too expensive for us right now."),
    ("customer", "I need some time to decide."),
]


def test_record_quotes_the_customer_for_every_item():
    client = TestClient(create_app())
    session, ids = run_call(client, CALL)
    body = client.get(f"/api/v2/sessions/{session}/crm-update").json()
    record = body["record"]
    assert body["delivery"] == {"status": "preview"}
    assert record["schema"] == "pitch-lens.crm-update.v1" and record["call_status"] == "ended"
    assert record["turns"] == {"customer": 4, "salesperson": 2}
    assert record["outcome"] == {"value": "follow_up_needed", "basis": {
        "turn_id": ids[5], "quote": "I need some time to decide.", "signal": "deferral"}}
    assert record["goals"] == [{"turn_id": ids[1], "quote": "Our goal is to stop double-booking rooms."}]
    assert [(o["objection"], o["turn_id"], o["status"]) for o in record["objections"]] == [
        ("price", ids[4], "open")]
    assert record["customer_questions"] == [
        {"turn_id": ids[2], "quote": "Does it integrate with Outlook?", "confirmed_answered": False}]
    assert record["suggested_tasks"][0] == "Book a follow-up call before the customer's decision date."
    assert "Follow up on the open price concern." in record["suggested_tasks"]
    texts = {t: text for t, (_, text) in zip(ids, CALL)}
    for item in [record["outcome"]["basis"], *record["goals"], *record["objections"], *record["customer_questions"]]:
        assert item["quote"] in texts[item["turn_id"]]


def test_resolved_concerns_and_model_next_steps(monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    client = TestClient(create_app())
    session, ids = run_call(client, [
        ("customer", "It's too expensive."),
        ("customer", "Price is no longer a concern."),
        ("customer", "Send me the payment link and loop in Priya from finance."),
    ], end=False)
    steps = [{"kind": "next_step", "observation": "Copy Priya on the link.", "turn_id": ids[2],
              "quote": "loop in Priya from finance"},
             {"kind": "next_step", "observation": "Invented.", "turn_id": ids[2], "quote": "not said"}]
    monkeypatch.setattr(model_coaching, "generate", lambda *_: model_coaching.Advice(
        findings=steps[:1], suggested_reply=None))
    assert client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": ids[2]}).status_code == 200
    record = client.get(f"/api/v2/sessions/{session}/crm-update").json()["record"]
    assert record["outcome"]["value"] == "ready_to_buy"
    assert record["objections"] == [{"objection": "price", "turn_id": ids[0], "quote": "It's too expensive.",
                                     "status": "resolved", "resolution_turn_id": ids[1]}]
    assert record["next_steps"] == [{"turn_id": ids[2], "quote": "loop in Priya from finance",
                                     "observation": "Copy Priya on the link."}]
    assert record["suggested_tasks"] == ["Send the payment or sign-up link today."]


def test_no_signal_and_missing_session():
    client = TestClient(create_app())
    session, _ = run_call(client, [("customer", "Hello there.")])
    assert client.get(f"/api/v2/sessions/{session}/crm-update").json()["record"]["outcome"] == {
        "value": "no_clear_signal", "basis": None}
    assert client.get("/api/v2/sessions/missing/crm-update").status_code == 404


@pytest.fixture
def crm_inbox(monkeypatch):
    """A local webhook that answers each POST with the next scripted status (202 once the script runs out)."""
    received, script = [], []
    monkeypatch.setattr(crm, "RETRY_DELAYS", (0.0, 0.0))

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            received.append((dict(self.headers), json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
            status = script.pop(0) if script else 202
            self.send_response(status)
            if status == 302:
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *_):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}/hook", received, script
    server.shutdown()


def test_delivery_is_opt_in_final_only_and_posted_once(monkeypatch, crm_inbox, caplog):
    url, received, _ = crm_inbox
    client = TestClient(create_app())
    active, _ = run_call(client, CALL, end=False)
    assert client.post(f"/api/v2/sessions/{active}/crm-update", json={"deliver": True}).status_code == 409
    session, _ = run_call(client, CALL)
    path = f"/api/v2/sessions/{session}/crm-update"
    assert client.post(path, json={"deliver": True}).json()["delivery"]["status"] == "not_configured"
    assert client.post(path).json()["delivery"]["status"] == "preview"
    assert received == []

    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK", url)
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK_TOKEN", "secret-token")
    caplog.set_level(logging.DEBUG)
    first = client.post(path, json={"deliver": True}).json()
    # The response does not wait for the CRM; the post happens after it.
    assert first["delivery"]["status"] == "queued"
    key = first["delivery"]["idempotency_key"]
    assert client.get(path).json()["delivery"] | {"finished_at": None} == {
        "status": "sent", "http_status": 202, "attempts": 1, "idempotency_key": key, "finished_at": None}
    second = client.post(path, json={"deliver": True}).json()
    assert second["delivery"]["status"] == "sent" and second["delivery"]["duplicate"]
    assert len(received) == 1
    headers, payload = received[0]
    assert headers["Authorization"] == "Bearer secret-token"
    assert headers["Idempotency-Key"] == key
    assert payload == first["record"]

    # Only an explicit resend posts again, with the same key so the receiver can still tell.
    assert client.post(path, json={"deliver": True, "resend": True}).json()["delivery"]["status"] == "queued"
    assert [h["Idempotency-Key"] for h, _ in received] == [key, key]
    assert "secret-token" not in caplog.text and "/hook" not in caplog.text


def test_idempotency_key_is_stable_per_call():
    assert crm.idempotency_key("a") == crm.idempotency_key("a") != crm.idempotency_key("b")


def test_transient_failures_are_retried_with_the_same_key(monkeypatch, crm_inbox):
    url, received, script = crm_inbox
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK", url)
    client = TestClient(create_app())
    session, _ = run_call(client, CALL)
    script += [503, 429]
    client.post(f"/api/v2/sessions/{session}/crm-update", json={"deliver": True})
    delivery = client.get(f"/api/v2/sessions/{session}/crm-update").json()["delivery"]
    assert delivery["status"] == "sent" and delivery["attempts"] == 3
    assert len({h["Idempotency-Key"] for h, _ in received}) == 1 and len(received) == 3


def test_retries_are_bounded_and_failed_deliveries_can_be_pushed_again(monkeypatch, crm_inbox):
    url, received, script = crm_inbox
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK", url)
    client = TestClient(create_app())
    session, _ = run_call(client, CALL)
    path = f"/api/v2/sessions/{session}/crm-update"
    script += [500, 502, 504]
    client.post(path, json={"deliver": True})
    delivery = client.get(path).json()["delivery"]
    assert (delivery["status"], delivery["http_status"], delivery["attempts"]) == ("failed", 504, 3)
    # A failed call is not "already sent", so a plain push tries again.
    assert client.post(path, json={"deliver": True}).json()["delivery"]["status"] == "queued"
    assert client.get(path).json()["delivery"]["status"] == "sent" and len(received) == 4


@pytest.mark.parametrize("status", [400, 401, 404, 422, 302])
def test_other_refusals_and_redirects_are_not_retried(monkeypatch, crm_inbox, status):
    url, received, script = crm_inbox
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK", url)
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK_TOKEN", "secret-token")
    client = TestClient(create_app())
    session, _ = run_call(client, CALL)
    script.append(status)
    client.post(f"/api/v2/sessions/{session}/crm-update", json={"deliver": True})
    delivery = client.get(f"/api/v2/sessions/{session}/crm-update").json()["delivery"]
    assert (delivery["status"], delivery["http_status"], delivery["attempts"]) == ("failed", status, 1)
    # A redirect (to this same inbox) is not followed, so the token never goes to the redirect target.
    assert len(received) == 1


def test_connection_errors_are_retried(monkeypatch):
    calls, sleeps = [], []
    monkeypatch.setattr(crm.time, "sleep", sleeps.append)

    def refuse(request, timeout):
        calls.append(request.get_header("Idempotency-key"))
        raise urllib.error.URLError(ConnectionRefusedError())
    monkeypatch.setattr(crm._opener, "open", refuse)
    result = crm.deliver("https://crm.example.com/hook", {"session_id": "s1"})
    assert result["status"] == "failed" and result["attempts"] == 3 and result["http_status"] is None
    assert sleeps == list(crm.RETRY_DELAYS) and calls == [crm.idempotency_key("s1")] * 3


def test_webhook_must_use_https_off_this_machine(monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK", "http://crm.example.com/hook")
    client = TestClient(create_app())
    session, _ = run_call(client, CALL)
    response = client.post(f"/api/v2/sessions/{session}/crm-update", json={"deliver": True})
    assert response.status_code == 503 and "https" in response.json()["detail"]
    # urllib opens file: URLs too, so a loopback host alone is not enough.
    monkeypatch.setenv("SALES_COPILOT_CRM_WEBHOOK", "file://localhost/etc/passwd")
    assert client.post(f"/api/v2/sessions/{session}/crm-update", json={"deliver": True}).status_code == 503
