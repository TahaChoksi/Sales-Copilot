from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from app import store as store_module
from app.main import create_app
from app.schemas import CreateSession, ProductContext, Speaker
from app.speech_schemas import TranscriptReview, TranscriptSegment
from app.store import SessionStore

T0 = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)


def test_timeline_splits_delay_into_transcription_review_and_coaching(monkeypatch):
    now = T0

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    monkeypatch.setattr(store_module, "datetime", Clock)
    store = SessionStore()
    session = store.create(CreateSession(product=ProductContext(name="Demo"))).session_id
    for source in ("tab", "mic"):
        store.open_audio_source(session, source)
        store.first_audio_frame(session, source)   # clock origin: T0 - 100 ms
    now = T0 + timedelta(seconds=2.5)              # final caption arrives 0.6 s after speech ends at T0 + 1.9 s
    store.add_transcript(session, TranscriptSegment(source_id="tab", segment_id="1", text="Is there a trial?",
                                                    is_final=True, start_ms=0, end_ms=2000))
    now = T0 + timedelta(seconds=4)                # the rep confirms it 1.5 s later
    record = store.review_transcript(session, TranscriptReview(source_id="tab", segment_id="1",
                                                               text="Is there a trial?", speaker=Speaker.CUSTOMER))
    requested = now
    store.add_transcript(session, TranscriptSegment(source_id="mic", segment_id="1", text="Let me check.",
                                                    is_final=True, start_ms=5000, end_ms=6000,
                                                    speaker=Speaker.SALESPERSON, review_required=False))
    now = T0 + timedelta(seconds=6)                # the suggestion is ready 2 s after it was requested
    store.mark_coached(session, record.turn.turn_id, requested, "ollama")

    [row] = store.timeline(session)
    assert row["seconds"] == {"transcription": 0.6, "review": 1.5, "waiting_to_coach": 0.0, "coaching": 2.0,
                              "speech_end_to_suggestion": 4.1}
    assert row["provider"] == "ollama" and row["text"] == "Is there a trial?"
    # The rep started answering at T0 + 4.9 s, before the suggestion at T0 + 6 s.
    assert row["rep_answer_started_at"] == T0 + timedelta(seconds=4.9)
    assert row["rep_answered_before_suggestion"] is True


def test_timeline_route_lists_typed_turns_without_speech_times():
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    client.post(f"/api/v1/sessions/{session}/transcripts", json=dict(
        source_id="typed", segment_id="1", text="Is there a trial?", is_final=True, start_ms=0, end_ms=900))
    client.post(f"/api/v1/sessions/{session}/transcripts/review", json=dict(
        source_id="typed", segment_id="1", text="Is there a trial?", speaker="customer"))
    [row] = client.get(f"/api/v2/sessions/{session}/timeline").json()
    assert row["speech_end_at"] is None and row["seconds"]["transcription"] is None
    assert row["seconds"]["review"] is not None and row["rep_answered_before_suggestion"] is None
    assert client.get("/api/v2/sessions/missing/timeline").status_code == 404
