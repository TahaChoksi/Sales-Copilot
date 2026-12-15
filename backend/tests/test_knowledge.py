from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import knowledge, model_coaching
from app.knowledge import KnowledgeBase, split_document, stem
from app.main import create_app

EXAMPLES = Path(__file__).parents[1] / "examples" / "knowledge"


def test_documents_split_into_sentences_under_their_heading():
    passages = split_document("faq.md", "# Pricing\n- Plans cost $8. Annual billing saves more!\n\nOk.\n## Trials\nTrials last 14 days.")
    assert [(p.passage_id, p.section, p.text) for p in passages] == [
        ("faq.md#1", "Pricing", "Plans cost $8."),
        ("faq.md#2", "Pricing", "Annual billing saves more!"),
        ("faq.md#3", "Trials", "Trials last 14 days."),
    ]


def test_light_stemming_matches_word_forms():
    assert stem("integrations") == stem("integration") == "integr"
    assert stem("policies") == "policy"


def test_search_ranks_the_relevant_passage_first():
    base = KnowledgeBase.from_directory(EXAMPLES)
    assert set(base.sources) == {"integrations.md", "pricing.md", "security.md"}
    top = base.search("Does it work with Outlook calendars?", k=3)
    assert "Outlook" in top[0][0].text
    assert base.search("Is our data encrypted?")[0][0].text == "Booking data is encrypted at rest with AES-256."
    assert base.search("zebra unicorn") == []


def test_search_endpoint_reports_when_unconfigured(monkeypatch):
    client = TestClient(create_app())
    assert client.get("/api/v2/knowledge/status").json() == {"enabled": False, "documents": [], "passages": 0}
    assert client.get("/api/v2/knowledge/search", params={"q": "price"}).status_code == 503
    monkeypatch.setenv("SALES_COPILOT_KNOWLEDGE_DIR", str(EXAMPLES))
    status = client.get("/api/v2/knowledge/status").json()
    assert status["enabled"] and status["passages"] > 10
    results = client.get("/api/v2/knowledge/search", params={"q": "trial length", "k": 2}).json()["results"]
    assert results[0]["source"] == "pricing.md" and results[0]["section"] == "Trials"


def test_knowledge_reloads_when_a_file_changes(monkeypatch, tmp_path):
    monkeypatch.setenv("SALES_COPILOT_KNOWLEDGE_DIR", str(tmp_path))
    (tmp_path / "a.md").write_text("Onboarding takes one week.")
    assert knowledge.configured().search("onboarding")[0][0].text == "Onboarding takes one week."
    (tmp_path / "b.txt").write_text("Support answers within four hours.")
    assert knowledge.configured().search("support hours")[0][0].source == "b.txt"


@pytest.fixture
def call(monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    monkeypatch.setenv("SALES_COPILOT_KNOWLEDGE_DIR", str(EXAMPLES))
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Roomwise", "facts": [
        "Trials last 14 days and need no card."]}}).json()["session_id"]
    turn = client.post(f"/api/v1/sessions/{session}/turns", json={
        "speaker": "customer", "text": "We book rooms in Outlook. Will that show up on the room screens?"}).json()["turn_id"]
    return client, session, turn


def test_coaching_retrieves_passages_and_cites_the_ones_the_reply_quotes(call, monkeypatch):
    client, session, turn = call
    seen = {}

    def generate(endpoint, model, context):
        seen["facts"] = context["product"]["facts"]
        return model_coaching.Advice(
            findings=[{"kind": "question", "observation": "They book in Outlook.", "turn_id": turn,
                       "quote": "We book rooms in Outlook"}],
            suggested_reply="Yes. Bookings made in Outlook appear on the room display within ten seconds.")
    monkeypatch.setattr(model_coaching, "generate", generate)
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": turn}).json()
    # The typed fact stays first and is not repeated; retrieved passages follow it.
    assert seen["facts"][0] == "Trials last 14 days and need no card."
    assert seen["facts"].count("Trials last 14 days and need no card.") == 1
    assert "Bookings made in Outlook appear on the room display within ten seconds." in seen["facts"]
    # "ten seconds" is a product claim, allowed only because a retrieved passage says it word for word.
    assert result["reply_check"] == {"status": "ok"}
    [citation] = result["knowledge"]["citations"]
    assert citation["source"] == "integrations.md" and citation["section"] == "Calendars"
    reply = result["advice"]["suggested_reply"]
    assert reply[citation["start"]:citation["end"]].lower() == \
        "bookings made in outlook appear on the room display within ten seconds"


def test_claims_not_in_any_passage_are_still_replaced(call, monkeypatch):
    client, session, turn = call

    def generate(endpoint, model, context):
        return model_coaching.Advice(
            findings=[{"kind": "question", "observation": "Outlook user.", "turn_id": turn,
                       "quote": "We book rooms in Outlook"}],
            suggested_reply="Yes, it updates within 2 seconds.")
    monkeypatch.setattr(model_coaching, "generate", generate)
    result = client.post(f"/api/v2/sessions/{session}/analysis", json={"turn_id": turn}).json()
    assert result["reply_check"]["status"] == "replaced"
    assert result["knowledge"]["citations"] == []
