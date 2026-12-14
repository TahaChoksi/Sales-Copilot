import asyncio

from fastapi.testclient import TestClient

from app.events import session_events
from app.main import create_app
from app.schemas import CreateSession, ProductContext, Speaker, TurnInput
from app.speech_schemas import TranscriptReview, TranscriptSegment
from app.store import SessionStore


class Viewer:
    """Stands in for the page's request; disconnects after a set number of checks."""

    def __init__(self, checks):
        self.checks = checks

    async def is_disconnected(self):
        self.checks -= 1
        return self.checks < 0


def collect(store, session_id, viewer, between=None, **timing):
    async def run():
        events = []
        async for event in session_events(store, session_id, viewer, check=0, **timing):
            events.append(event)
            if between:
                between(len(events))
        return events
    return asyncio.run(run())


def new_session(store):
    return store.create(CreateSession(product=ProductContext(name="Demo"))).session_id


def test_revision_moves_on_turns_transcripts_reviews_and_end_only():
    store = SessionStore()
    session = new_session(store)
    assert store.revision(session) == 0
    store.add_turn(session, TurnInput(speaker=Speaker.CUSTOMER, text="Is setup quick?"))
    assert store.revision(session) == 1
    store.add_transcript(session, TranscriptSegment(source_id="tab", segment_id="s1", text="We need a trial.",
                                                    is_final=True, start_ms=0, end_ms=900, review_required=True))
    assert store.revision(session) == 2
    store.review_transcript(session, TranscriptReview(source_id="tab", segment_id="s1", text="We need a trial.",
                                                      speaker=Speaker.CUSTOMER))
    assert store.revision(session) == 3
    store.save_coaching(session, "turn", ("turn",), ("model", "url"), {"advice": {}})
    assert store.revision(session) == 3  # coaching is fetched by the page that asked for it
    store.end(session)
    store.end(session)
    assert store.revision(session) == 4


def test_stream_sends_current_revision_then_each_change_and_stops_when_ended():
    store = SessionStore()
    session = new_session(store)

    def act(count):
        if count == 1:
            store.add_turn(session, TurnInput(speaker=Speaker.CUSTOMER, text="Hello"))
        elif count == 2:
            store.end(session)

    events = collect(store, session, Viewer(50), between=act)
    assert events == ['event: revision\ndata: {"revision": 0}\n\n',
                      'event: revision\ndata: {"revision": 1}\n\n',
                      'event: revision\ndata: {"revision": 2}\n\n']


def test_stream_keeps_alive_while_quiet_and_stops_on_disconnect():
    store = SessionStore()
    session = new_session(store)
    events = collect(store, session, Viewer(3), keepalive=0)
    assert events == ['event: revision\ndata: {"revision": 0}\n\n', ": keepalive\n\n", ": keepalive\n\n"]


def test_stream_reports_a_session_that_disappears():
    class Forgetful(SessionStore):
        def revision(self, session_id):
            if self.calls:
                return super().revision("missing")
            self.calls += 1
            return super().revision(session_id)

    store = Forgetful()
    store.calls = 0
    session = new_session(store)
    assert collect(store, session, Viewer(5))[-1] == "event: gone\ndata: {}\n\n"


def test_session_read_includes_revision_and_unknown_stream_is_404():
    client = TestClient(create_app())
    session = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    client.post(f"/api/v1/sessions/{session}/turns", json={"speaker": "customer", "text": "Hello"})
    assert client.get(f"/api/v2/sessions/{session}").json()["revision"] == 1
    assert client.get("/api/v2/sessions/unknown/events").status_code == 404
