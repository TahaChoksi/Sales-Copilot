"""Sessions written to a database survive a restart: a new store (or app) on the same database sees them.

SQLite always runs. Postgres runs when SALES_COPILOT_TEST_POSTGRES_URL points at a disposable database,
whose session tables these tests drop.
"""

import json
import os
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.persistence import PostgresDatabase, SqliteDatabase, configured_database, configured_retention
from app.schemas import CreateSession, TurnInput
from app.speech_schemas import AudioPause, TranscriptReview, TranscriptSegment
from app.store import ClosedSession, MissingSession, SessionStore, TranscriptConflict

POSTGRES = os.getenv("SALES_COPILOT_TEST_POSTGRES_URL")
SOURCE = ("claude", "claude-test", None)


@pytest.fixture(params=["sqlite", "postgres"])
def reopen(request, tmp_path):
    """Opens the same database again each call, as a restarted server would."""
    if request.param == "sqlite":
        path = str(tmp_path / "sessions.sqlite")
        return lambda: SqliteDatabase(path)
    if not POSTGRES:
        pytest.skip("Set SALES_COPILOT_TEST_POSTGRES_URL to run the Postgres tests")
    drop_postgres_tables()
    return lambda: PostgresDatabase(POSTGRES)


def drop_postgres_tables():
    import psycopg
    with psycopg.connect(POSTGRES) as db:
        db.execute("DROP TABLE IF EXISTS call_sessions, call_session_items")


def segment(segment_id, text, **overrides):
    data = dict(source_id="tab", segment_id=segment_id, text=text, is_final=True, start_ms=0, end_ms=1000)
    data.update(overrides)
    return TranscriptSegment.model_validate(data)


def call(store):
    """A call that touches every kind of stored state: typed and captured turns, reviews, pauses, coaching."""
    session = store.create(CreateSession(product={"name": "Synthetic course", "facts": ["Costs $20 monthly."]}))
    sid = session.session_id
    store.add_turn(sid, TurnInput(speaker="salesperson", text="What brings you here today?"))
    store.open_audio_source(sid, "tab")
    store.first_audio_frame(sid, "tab")
    # Segment 2's interim caption arrives first; its final revision must keep that place in the history.
    store.add_transcript(sid, segment("2", "It's too", is_final=False, start_ms=1000, end_ms=1800))
    store.add_transcript(sid, segment("1", "Is it too long?", start_ms=0, end_ms=900))
    store.add_transcript(sid, segment("2", "It's too expensive for me.", revision=1, start_ms=1000, end_ms=2500))
    reviewed = store.review_transcript(sid, TranscriptReview(
        source_id="tab", segment_id="1", text="Is it too long?", speaker="customer"))
    store.add_transcript(sid, segment("3", "Sure, I can walk you through it.", start_ms=3000, end_ms=4000,
                                      speaker="salesperson", review_required=False))
    store.add_audio_pause(sid, AudioPause(source_id="tab", start_ms=2500, end_ms=3000, duration_ms=500,
                                          rms_threshold=0.01))
    turn_id = reviewed.turn.turn_id
    context = tuple(turn.turn_id for turn in store.read(sid).turns)
    store.mark_coached(sid, turn_id, store.read(sid).created_at, "claude")
    store.save_coaching(sid, turn_id, context, SOURCE, {"advice": {"suggested_reply": "It takes 3 weeks."}})
    return sid, turn_id, context


def everything(store, sid):
    return (store.read(sid), store.read_transcripts(sid), store.read_speaking_order(sid), store.revision(sid),
            store.timeline(sid), store.all_coaching(sid), store.latest_coaching(sid), store.pending_reviews(sid))


def test_a_restarted_store_reads_back_the_whole_call(reopen):
    first = SessionStore(reopen())
    sid, turn_id, context = call(first)
    before = everything(first, sid)
    assert before[7] == 1  # segment 2 still awaits review
    assert [record.segment.segment_id for record in before[1].segments] == ["2", "1", "3"]

    restarted = SessionStore(reopen())
    assert everything(restarted, sid) == before
    # Stored coaching is found again for the same context and model, so it isn't regenerated.
    assert restarted.read_coaching(sid, turn_id, context, SOURCE) == before[5][turn_id][1]
    assert restarted.read_coaching(sid, turn_id, context, ("ollama", "other", None)) is None


def test_a_call_continues_after_a_restart_and_keeps_its_rules(reopen):
    sid, _, _ = call(SessionStore(reopen()))
    store = SessionStore(reopen())
    with pytest.raises(TranscriptConflict):
        store.open_audio_source(sid, "tab")  # source IDs stay single-use across restarts
    store.review_transcript(sid, TranscriptReview(source_id="tab", segment_id="2",
                                                  text="It's too expensive for me.", speaker="customer"))
    store.add_turn(sid, TurnInput(speaker="customer", text="Price is no longer a concern."))
    view = store.end(sid)

    again = SessionStore(reopen())
    assert again.read(sid) == view
    assert [turn.text for turn in view.turns][-2:] == ["It's too expensive for me.", "Price is no longer a concern."]
    assert [concern.objection for concern in view.state.resolved_concerns] == ["price"]
    with pytest.raises(ClosedSession):
        again.add_turn(sid, TurnInput(speaker="customer", text="One more thing."))


def test_sessions_stay_separate_and_unknown_ones_stay_missing(reopen):
    store = SessionStore(reopen())
    first = store.create(CreateSession(product={"name": "First"})).session_id
    second = store.create(CreateSession(product={"name": "Second"})).session_id
    store.add_turn(first, TurnInput(speaker="customer", text="I'm too busy."))

    restarted = SessionStore(reopen())
    assert restarted.read(first).total_turns == 1
    assert restarted.read(second).turns == [] and restarted.read(second).product.name == "Second"
    with pytest.raises(MissingSession):
        restarted.read("missing")


def test_a_failed_save_is_reported_and_not_served_from_memory(tmp_path):
    database = SqliteDatabase(str(tmp_path / "sessions.sqlite"))
    store = SessionStore(database)
    sid = store.create(CreateSession(product={"name": "Demo"})).session_id
    write = database.write

    def broken(*args):
        raise OSError("disk full")

    database.write = broken
    with pytest.raises(OSError):
        store.add_turn(sid, TurnInput(speaker="customer", text="It's too expensive."))
    database.write = write
    # The turn was never saved, so the store doesn't pretend it was.
    assert store.read(sid).turns == []
    assert SessionStore(database).read(sid).turns == []


def test_the_app_keeps_sessions_across_restarts_when_configured(tmp_path, monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_SESSIONS_DB", str(tmp_path / "sessions.sqlite"))
    client = TestClient(create_app())
    sid = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    client.post(f"/api/v1/sessions/{sid}/turns", json={"speaker": "customer", "text": "It's too expensive."})

    restarted = TestClient(create_app())
    view = restarted.get(f"/api/v1/sessions/{sid}").json()
    assert view["total_turns"] == 1 and view["state"]["observed_objections"] == ["price"]
    assert restarted.get(f"/api/v2/sessions/{sid}").json()["revision"] == 1


def test_the_setting_chooses_the_database(tmp_path, monkeypatch):
    assert configured_database() is None
    monkeypatch.setenv("SALES_COPILOT_SESSIONS_DB", str(tmp_path / "sessions.sqlite"))
    assert isinstance(configured_database(), SqliteDatabase)
    if POSTGRES:
        monkeypatch.setenv("SALES_COPILOT_SESSIONS_DB", POSTGRES)
        assert isinstance(configured_database(), PostgresDatabase)


def test_deleting_a_session_removes_it_and_its_items_from_the_database(reopen):
    store = SessionStore(reopen())
    sid, _, _ = call(store)
    kept = store.create(CreateSession(product={"name": "Kept"})).session_id
    store.add_turn(kept, TurnInput(speaker="customer", text="I'm too busy."))
    store.delete(sid)
    with pytest.raises(MissingSession):
        store.read(sid)
    with pytest.raises(MissingSession):
        store.delete(sid)

    restarted = SessionStore(reopen())
    with pytest.raises(MissingSession):
        restarted.read(sid)
    assert restarted.read(kept).total_turns == 1
    # A session stored but not yet loaded since the restart is deleted too.
    restarted_again = SessionStore(reopen())
    restarted_again.delete(kept)
    assert reopen().load(kept) is None and reopen().load(sid) is None


def test_retention_removes_only_sessions_ended_before_the_cutoff(reopen):
    store = SessionStore(reopen(), timedelta(days=30))
    old, _, _ = call(store)
    old_end = store.end(old, discard_pending_reviews=True).ended_at
    recent = store.create(CreateSession(product={"name": "Recent"})).session_id
    active = store.create(CreateSession(product={"name": "Active"})).session_id
    recent_end = store.end(recent).ended_at

    assert store.purge_expired(old_end + timedelta(days=30)) == []
    assert store.purge_expired(recent_end + timedelta(days=30, seconds=1)) == sorted([old, recent])
    restarted = SessionStore(reopen())
    for sid in (old, recent):
        with pytest.raises(MissingSession):
            restarted.read(sid)
    assert restarted.read(active).status == "active"


def test_retention_runs_at_startup_and_at_most_hourly_on_create(reopen):
    sid = SessionStore(reopen()).create(CreateSession(product={"name": "Demo"})).session_id
    SessionStore(reopen()).end(sid)
    # Ended just now, so a one-day retention keeps it at startup.
    store = SessionStore(reopen(), timedelta(days=1))
    assert store.read(sid).status == "ended"
    store._retention = timedelta(0)  # everything ended is now expired
    store.create(CreateSession(product={"name": "Within the hour"}))
    assert store.read(sid).status == "ended"
    store._purged_at -= timedelta(hours=1)
    store.create(CreateSession(product={"name": "An hour later"}))
    with pytest.raises(MissingSession):
        store.read(sid)


@pytest.mark.parametrize("kind", ["sqlite", "postgres"])
def test_retention_reads_end_times_of_sessions_stored_before_it_existed(kind, tmp_path):
    """Rows written by the first schema have no ended_at column; opening the database fills it from metadata."""
    ended = datetime.now(timezone.utc) - timedelta(days=10)
    meta = lambda ended_at: json.dumps({
        "created_at": ended.isoformat(), "product": {"name": "Legacy", "facts": []},
        "ended_at": ended_at, "revision": 1, "last_coached": None, "source_positions": {}, "audio_sources": [],
        "source_starts": {}, "coached_at": {}})
    rows = [("ended", meta(ended.isoformat())), ("active", meta(None))]
    legacy = ("CREATE TABLE call_sessions (session_id TEXT PRIMARY KEY, data TEXT NOT NULL)",
              "CREATE TABLE call_session_items (session_id TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL, "
              "seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, kind, item_key))")
    if kind == "sqlite":
        path = str(tmp_path / "sessions.sqlite")
        with closing(sqlite3.connect(path)) as db, db:
            for statement in legacy:
                db.execute(statement)
            db.executemany("INSERT INTO call_sessions VALUES (?, ?)", rows)
        reopen = lambda: SqliteDatabase(path)
    else:
        if not POSTGRES:
            pytest.skip("Set SALES_COPILOT_TEST_POSTGRES_URL to run the Postgres tests")
        import psycopg
        drop_postgres_tables()
        with psycopg.connect(POSTGRES) as db:
            for statement in legacy:
                db.execute(statement)
            db.cursor().executemany("INSERT INTO call_sessions VALUES (%s, %s)", rows)
        reopen = lambda: PostgresDatabase(POSTGRES)

    assert SessionStore(reopen(), timedelta(days=30)).read("ended").ended_at == ended
    store = SessionStore(reopen(), timedelta(days=7))
    with pytest.raises(MissingSession):
        store.read("ended")
    assert store.read("active").product.name == "Legacy"


def test_the_app_deletes_sessions_from_the_database(tmp_path, monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_SESSIONS_DB", str(tmp_path / "sessions.sqlite"))
    client = TestClient(create_app())
    sid = client.post("/api/v1/sessions", json={"product": {"name": "Demo"}}).json()["session_id"]
    client.post(f"/api/v1/sessions/{sid}/turns", json={"speaker": "customer", "text": "It's too expensive."})
    assert client.delete(f"/api/v1/sessions/{sid}").status_code == 204
    assert client.get(f"/api/v1/sessions/{sid}").status_code == 404
    assert client.delete(f"/api/v1/sessions/{sid}").status_code == 404
    assert TestClient(create_app()).get(f"/api/v1/sessions/{sid}").status_code == 404


def test_the_retention_setting_is_whole_days(monkeypatch):
    assert configured_retention() is None
    monkeypatch.setenv("SALES_COPILOT_RETENTION_DAYS", "30")
    assert configured_retention() == timedelta(days=30)
    for bad in ("0", "-1", "1.5", "a month"):
        monkeypatch.setenv("SALES_COPILOT_RETENTION_DAYS", bad)
        with pytest.raises(RuntimeError):
            configured_retention()
