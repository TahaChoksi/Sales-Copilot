"""Session store: live sessions in memory, written through to a database when one is configured.

Without SALES_COPILOT_SESSIONS_DB, sessions disappear when the server restarts. With it, every change is
saved before the call that made it returns, and sessions are reloaded on first use after a restart.
Run one server process per database: each process keeps its own in-memory copy. There is no user
authentication.

With a retention period, ended sessions older than it are removed when the store starts and, at most
hourly, when a session is created, so no scheduler is needed.
"""

from __future__ import annotations

import json
import logging
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from threading import RLock
from uuid import uuid4

from app.audio import FRAME_MS
from app.state import conversation_state
from app.coaching import recommend
from app.detection import detect
from app.persistence import Item, SessionDatabase, stamp
from app.speech import word_gaps
from app.speech_schemas import AudioPause, TranscriptHistory, TranscriptRecord, TranscriptReview, TranscriptSegment
from app.schemas import (
    AnalysisResult, BuyingSignal, CreateSession, ProcessedTurn,
    ProductContext, SessionView, Speaker, TurnInput,
)

log = logging.getLogger(__name__)
PURGE_INTERVAL = timedelta(hours=1)


class MissingSession(Exception):
    pass


class ClosedSession(Exception):
    pass


class TranscriptConflict(Exception):
    pass


class PendingReviews(Exception):
    """Final segments still await review; ending now would make them unreviewable."""

    def __init__(self, count: int):
        super().__init__(count)
        self.count = count


@dataclass
class _Session:
    session_id: str
    created_at: datetime
    product: ProductContext
    ended_at: datetime | None = None
    turns: list[ProcessedTurn] = field(default_factory=list)
    transcripts: dict[tuple[str, str], TranscriptRecord] = field(default_factory=dict)
    source_positions: dict[str, tuple[int, int | None]] = field(default_factory=dict)
    audio_sources: set[str] = field(default_factory=set)
    source_starts: dict[str, datetime] = field(default_factory=dict)
    audio_pauses: list[AudioPause] = field(default_factory=list)
    # Coaching per customer turn: (context turn IDs, (model, endpoint), result).
    coaching: dict[str, tuple[tuple[str, ...], tuple, dict]] = field(default_factory=dict)
    last_coached: str | None = None
    # Bumped whenever turns, their order or the session status change, so viewers know to re-read.
    revision: int = 0
    # Server clock for the trial timeline: when each final segment arrived and was reviewed, and when
    # coaching for a turn was requested and ready (fresh model answers only, not reused results).
    final_at: dict[tuple[str, str], datetime] = field(default_factory=dict)
    reviewed_at: dict[tuple[str, str], datetime] = field(default_factory=dict)
    coached_at: dict[str, tuple[datetime, datetime, str]] = field(default_factory=dict)

    def meta_json(self) -> str:
        return json.dumps({
            "created_at": self.created_at.isoformat(), "product": self.product.model_dump(mode="json"),
            "ended_at": _iso(self.ended_at), "revision": self.revision, "last_coached": self.last_coached,
            "source_positions": self.source_positions, "audio_sources": sorted(self.audio_sources),
            "source_starts": {source: _iso(at) for source, at in self.source_starts.items()},
            "coached_at": {turn: [_iso(requested), _iso(ready), provider]
                           for turn, (requested, ready, provider) in self.coached_at.items()},
        })

    def item(self, kind: str, key) -> Item:
        """The stored row for one turn, transcript segment, audio pause or coaching result."""
        if kind == "turn":
            seq = next(i for i, turn in enumerate(self.turns) if turn.turn_id == key)
            data = self.turns[seq].model_dump_json()
        elif kind == "transcript":
            seq = list(self.transcripts).index(key)
            data = json.dumps({"record": self.transcripts[key].model_dump(mode="json"),
                               "final_at": _iso(self.final_at.get(key)),
                               "reviewed_at": _iso(self.reviewed_at.get(key))})
            key = json.dumps(key)
        elif kind == "pause":
            seq, data, key = key, self.audio_pauses[key].model_dump_json(), str(key)
        else:
            seq = list(self.coaching).index(key)
            context, source, result = self.coaching[key]
            data = json.dumps({"context": context, "source": source, "result": result})
        return self.session_id, kind, key, seq, data

    @classmethod
    def restore(cls, session_id: str, meta: str, items: list[tuple[str, str, str]]) -> _Session:
        meta = json.loads(meta)
        session = cls(
            session_id=session_id, created_at=_at(meta["created_at"]),
            product=ProductContext.model_validate(meta["product"]), ended_at=_at(meta["ended_at"]),
            revision=meta["revision"], last_coached=meta["last_coached"],
            source_positions={source: tuple(position) for source, position in meta["source_positions"].items()},
            audio_sources=set(meta["audio_sources"]),
            source_starts={source: _at(at) for source, at in meta["source_starts"].items()},
            coached_at={turn: (_at(requested), _at(ready), provider)
                        for turn, (requested, ready, provider) in meta["coached_at"].items()},
        )
        for kind, key, data in items:
            if kind == "turn":
                session.turns.append(ProcessedTurn.model_validate_json(data))
            elif kind == "transcript":
                key, stored = tuple(json.loads(key)), json.loads(data)
                session.transcripts[key] = TranscriptRecord.model_validate(stored["record"])
                if stored["final_at"]:
                    session.final_at[key] = _at(stored["final_at"])
                if stored["reviewed_at"]:
                    session.reviewed_at[key] = _at(stored["reviewed_at"])
            elif kind == "pause":
                session.audio_pauses.append(AudioPause.model_validate_json(data))
            else:
                stored = json.loads(data)
                session.coaching[key] = (tuple(stored["context"]), tuple(stored["source"]), stored["result"])
        return session

    def snapshot(self) -> SessionView:
        # Callers own snapshots; nested models must not alias stored history.
        return SessionView(
            session_id=self.session_id,
            status="ended" if self.ended_at is not None else "active",
            created_at=self.created_at,
            ended_at=self.ended_at,
            product=self.product,
            state=conversation_state(self.turns),
            total_turns=len(self.turns),
            turns=self.turns,
        ).model_copy(deep=True)


def _iso(value: datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def _at(value: str | None) -> datetime | None:
    return None if value is None else datetime.fromisoformat(value)


class SessionStore:
    def __init__(self, database: SessionDatabase | None = None, retention: timedelta | None = None) -> None:
        self._sessions: dict[str, _Session] = {}
        self._lock = RLock()
        self._db = database
        # Changes made by the current outermost call, saved together when it finishes.
        self._changed: dict[str, set[tuple[str, object]]] = {}
        self._depth = 0
        self._retention = retention
        self._purged_at: datetime | None = None
        if retention is not None:
            self.purge_expired()

    def delete(self, session_id: str) -> None:
        """Remove a session and everything stored for it, from memory and the database."""
        with self._lock:
            found = self._sessions.pop(session_id, None) is not None
            self._changed.pop(session_id, None)
            if self._db is not None:
                found = self._db.delete(session_id) or found
            if not found:
                raise MissingSession(session_id)

    def purge_expired(self, now: datetime | None = None) -> list[str]:
        """Remove sessions that ended longer ago than the retention period; returns their IDs."""
        if self._retention is None:
            return []
        now = now or datetime.now(timezone.utc)
        cutoff = now - self._retention
        with self._lock:
            self._purged_at = now
            expired = {session_id for session_id, session in self._sessions.items()
                       if session.ended_at is not None and session.ended_at < cutoff}
            if self._db is not None:
                expired.update(self._db.delete_ended_before(cutoff))
            for session_id in expired:
                self._sessions.pop(session_id, None)
                self._changed.pop(session_id, None)
            return sorted(expired)

    def ping_storage(self) -> None:
        """Raise unless the session database answers; under the lock, since requests share its connection."""
        if self._db is not None:
            with self._lock:
                self._db.ping()

    @contextmanager
    def _changing(self):
        with self._lock:
            self._depth += 1
            try:
                yield
            finally:
                self._depth -= 1
                if self._depth == 0:
                    self._save()

    def _touch(self, session: _Session, kind: str | None = None, key=None) -> None:
        changes = self._changed.setdefault(session.session_id, set())
        if kind is not None:
            changes.add((kind, key))

    def _save(self) -> None:
        changed, self._changed = self._changed, {}
        if self._db is None or not changed:
            return
        sessions = {session_id: self._sessions[session_id] for session_id in changed}
        try:
            self._db.write({session_id: (session.meta_json(), session.ended_at and stamp(session.ended_at))
                            for session_id, session in sessions.items()},
                           [sessions[session_id].item(kind, key)
                            for session_id, items in changed.items() for kind, key in items])
        except BaseException:
            # Memory now holds changes the database lacks: drop it so the next request reloads what was saved.
            for session_id in changed:
                self._sessions.pop(session_id, None)
            raise

    def create(self, request: CreateSession) -> SessionView:
        if self._purged_at is not None and datetime.now(timezone.utc) - self._purged_at >= PURGE_INTERVAL:
            try:
                self.purge_expired()
            except Exception:
                # Housekeeping must not stop a rep starting a call; the next hourly attempt retries it.
                log.exception("Could not remove expired sessions")
        session = _Session(
            session_id=str(uuid4()),
            product=request.product.model_copy(deep=True),
            created_at=datetime.now(timezone.utc),
        )
        with self._changing():
            self._sessions[session.session_id] = session
            self._touch(session)
            return session.snapshot()

    def _get(self, session_id: str) -> _Session:
        session = self._sessions.get(session_id)
        if session is None and self._db is not None:
            stored = self._db.load(session_id)
            if stored is not None:
                session = self._sessions[session_id] = _Session.restore(session_id, *stored)
        if session is None:
            raise MissingSession(session_id)
        return session

    def read(self, session_id: str) -> SessionView:
        with self._lock:
            return self._get(session_id).snapshot()

    def add_turn(self, session_id: str, turn: TurnInput) -> ProcessedTurn:
        with self._changing():
            session = self._get(session_id)
            if session.ended_at is not None:
                raise ClosedSession(session_id)
            analysis = analyse_turn(turn, session.product)
            processed = ProcessedTurn(
                turn_id=str(uuid4()),
                speaker=turn.speaker,
                text=turn.text,
                received_at=datetime.now(timezone.utc),
                analysis=analysis,
            )
            session.turns.append(processed)
            session.revision += 1
            self._touch(session, "turn", processed.turn_id)
            return processed.model_copy(deep=True)

    def pending_reviews(self, session_id: str) -> int:
        with self._lock:
            return sum(1 for record in self._get(session_id).transcripts.values()
                       if record.segment.is_final and record.turn is None)

    def end(self, session_id: str, discard_pending_reviews: bool = False) -> SessionView:
        with self._changing():
            session = self._get(session_id)
            if session.ended_at is None and not discard_pending_reviews:
                pending = self.pending_reviews(session_id)
                if pending:
                    raise PendingReviews(pending)
            if session.ended_at is None:
                session.ended_at = datetime.now(timezone.utc)
                session.revision += 1
                self._touch(session)
            return session.snapshot()

    def read_transcripts(self, session_id: str) -> TranscriptHistory:
        with self._lock:
            session = self._get(session_id)
            return TranscriptHistory(
                session_id=session_id, segments=list(session.transcripts.values()), audio_pauses=session.audio_pauses,
            ).model_copy(deep=True)

    def check_active(self, session_id: str) -> None:
        with self._lock:
            if self._get(session_id).ended_at is not None:
                raise ClosedSession(session_id)

    def open_audio_source(self, session_id: str, source_id: str) -> None:
        with self._changing():
            self.check_active(session_id)
            session = self._get(session_id)
            if source_id in session.audio_sources or source_id in session.source_positions:
                raise TranscriptConflict("Use a new source ID for each continuous capture")
            session.audio_sources.add(source_id)
            self._touch(session)

    def first_audio_frame(self, session_id: str, source_id: str) -> None:
        # Both providers receive the same 100 ms frames on the local server.
        # Anchor at first frame arrival so provider startup time is excluded.
        with self._changing():
            session = self._get(session_id)
            if source_id not in session.source_starts:
                session.source_starts[source_id] = datetime.now(timezone.utc) - timedelta(milliseconds=FRAME_MS)
                self._touch(session)

    def read_speaking_order(self, session_id: str) -> SessionView:
        with self._lock:
            session = self._get(session_id)
            view = session.snapshot()
            completed = {}
            for record in session.transcripts.values():
                segment = record.segment
                origin = session.source_starts.get(segment.source_id)
                if record.turn and origin is not None:
                    completed[record.turn.turn_id] = origin + timedelta(milliseconds=segment.end_ms)
            view.turns.sort(key=lambda turn: completed.get(turn.turn_id, turn.received_at))
            view.state = conversation_state(view.turns)
            return view

    def revision(self, session_id: str) -> int:
        with self._lock:
            return self._get(session_id).revision

    def read_coaching(self, session_id: str, turn_id: str, context: tuple[str, ...], source: tuple) -> dict | None:
        """Stored coaching for this turn, if generated from the same context turns by the same model."""
        with self._lock:
            stored = self._get(session_id).coaching.get(turn_id)
            if stored is None or stored[:2] != (context, source):
                return None
            return deepcopy(stored[2])

    def save_coaching(self, session_id: str, turn_id: str, context: tuple[str, ...], source: tuple,
                      result: dict) -> dict:
        """Keep the first result for a context and source, so concurrent requests agree; mark it the latest."""
        with self._changing():
            session = self._get(session_id)
            stored = session.coaching.get(turn_id)
            if stored is None or stored[:2] != (context, source):
                session.coaching[turn_id] = stored = (context, source, deepcopy(result))
                self._touch(session, "coaching", turn_id)
            if session.last_coached != turn_id:
                session.last_coached = turn_id
                self._touch(session)
            return deepcopy(stored[2])

    def mark_coached(self, session_id: str, turn_id: str, requested_at: datetime, provider: str) -> None:
        with self._changing():
            session = self._get(session_id)
            if turn_id not in session.coached_at:
                session.coached_at[turn_id] = (requested_at, datetime.now(timezone.utc), provider)
                self._touch(session)

    def timeline(self, session_id: str) -> list[dict]:
        """Per customer turn: when the customer stopped speaking, the final caption arrived, the rep confirmed
        it, and the suggestion was ready; and whether the rep had started answering before the suggestion.

        Speech times are estimates: each source's media clock is anchored when its first audio frame reached
        this server, so network delay shifts them slightly. Typed turns have no speech times.
        """
        with self._lock:
            session = self._get(session_id)

            def at(source_id, ms):
                origin = session.source_starts.get(source_id)
                return None if origin is None else origin + timedelta(milliseconds=ms)

            replies = sorted(start for record in session.transcripts.values()
                             if record.turn and record.turn.speaker == Speaker.SALESPERSON and record.segment.is_final
                             and (start := at(record.segment.source_id, record.segment.start_ms)) is not None)
            rows = []
            for key, record in session.transcripts.items():
                if not (record.turn and record.turn.speaker == Speaker.CUSTOMER):
                    continue
                speech_end = at(record.segment.source_id, record.segment.end_ms)
                final, reviewed = session.final_at.get(key), session.reviewed_at.get(key)
                requested, ready, provider = session.coached_at.get(record.turn.turn_id, (None, None, None))
                answer = next((start for start in replies if speech_end and start > speech_end), None)
                seconds = lambda a, b: round((b - a).total_seconds(), 1) if a and b else None
                rows.append({
                    "turn_id": record.turn.turn_id, "text": record.turn.text, "provider": provider,
                    "speech_end_at": speech_end, "caption_final_at": final, "reviewed_at": reviewed,
                    "coaching_requested_at": requested, "suggestion_ready_at": ready,
                    "seconds": {"transcription": seconds(speech_end, final), "review": seconds(final, reviewed),
                                "waiting_to_coach": seconds(reviewed, requested), "coaching": seconds(requested, ready),
                                "speech_end_to_suggestion": seconds(speech_end, ready)},
                    "rep_answer_started_at": answer,
                    "rep_answered_before_suggestion": None if not (answer and ready) else answer < ready,
                })
            return sorted(rows, key=lambda row: row["speech_end_at"] or row["caption_final_at"] or datetime.max.replace(tzinfo=timezone.utc))

    def all_coaching(self, session_id: str) -> dict[str, tuple[tuple[str, ...], dict]]:
        """Every stored coaching result by turn, with the context turn IDs each was drawn from."""
        with self._lock:
            return {turn_id: (context, deepcopy(result))
                    for turn_id, (context, _, result) in self._get(session_id).coaching.items()}

    def latest_coaching(self, session_id: str) -> tuple[str, tuple[str, ...], dict] | None:
        """The most recently requested coaching and the context turn IDs it was drawn from."""
        with self._lock:
            session = self._get(session_id)
            if session.last_coached is None:
                return None
            context, _, result = session.coaching[session.last_coached]
            return session.last_coached, context, deepcopy(result)

    def add_audio_pause(self, session_id: str, pause: AudioPause) -> None:
        with self._changing():
            self.check_active(session_id)
            session = self._get(session_id)
            session.audio_pauses.append(pause.model_copy(deep=True))
            self._touch(session, "pause", len(session.audio_pauses) - 1)

    def add_transcript(self, session_id: str, segment: TranscriptSegment) -> TranscriptRecord:
        with self._changing():
            session = self._get(session_id)
            if session.ended_at is not None:
                raise ClosedSession(session_id)
            key = (segment.source_id, segment.segment_id)
            previous = session.transcripts.get(key)
            if previous:
                if segment == previous.segment:
                    return previous.model_copy(deep=True)
                if previous.segment.is_final or segment.revision <= previous.segment.revision:
                    raise TranscriptConflict("Finalized or stale segment")
            record = TranscriptRecord(segment=segment.model_copy(deep=True))
            if segment.is_final:
                position = session.source_positions.get(segment.source_id)
                if position and segment.start_ms < position[0]:
                    raise TranscriptConflict("Source media clock moved backwards")
                last_word_end = position[1] if position else None
                record.gaps = word_gaps(segment, last_word_end)
                if segment.words:
                    last_word_end = max(last_word_end or 0, *(word.end_ms for word in segment.words))
                else:
                    # Without word timing, do not bridge an unknown interval.
                    last_word_end = None
                session.source_positions[segment.source_id] = (segment.start_ms, last_word_end)
                if segment.speaker is not None and not segment.review_required:
                    record.turn = self.add_turn(session_id, TurnInput(
                        speaker=segment.speaker, text=segment.text,
                    ))
            if segment.is_final:
                session.final_at.setdefault(key, datetime.now(timezone.utc))
            session.transcripts[key] = record
            session.revision += 1
            self._touch(session, "transcript", key)
            return record.model_copy(deep=True)

    def review_transcript(self, session_id: str, review: TranscriptReview) -> TranscriptRecord:
        with self._changing():
            self.check_active(session_id)
            session = self._get(session_id)
            record = session.transcripts.get((review.source_id, review.segment_id))
            if record is None:
                raise TranscriptConflict("Transcript not found")
            if not record.segment.is_final:
                raise TranscriptConflict("Only final transcripts can be reviewed")
            if record.turn is not None:
                if record.reviewed_text == review.text and record.turn.speaker == review.speaker:
                    return record.model_copy(deep=True)
                raise TranscriptConflict("Transcript already analysed")
            record.turn = self.add_turn(session_id, TurnInput(speaker=review.speaker, text=review.text))
            session.reviewed_at[(review.source_id, review.segment_id)] = datetime.now(timezone.utc)
            record.reviewed_text = review.text
            self._touch(session, "transcript", (review.source_id, review.segment_id))
            return record.model_copy(deep=True)


def analyse_turn(turn: TurnInput, product: ProductContext | None = None) -> AnalysisResult:
    if turn.speaker == Speaker.SALESPERSON:
        # Current baseline looks at buyer signals only, not seller quality.
        return AnalysisResult(
            buying_signal=BuyingSignal.NEUTRAL,
            objections=[],
            evidence=[],
            recommendation=None,
        )
    detected = detect(turn.text)
    return AnalysisResult(
        buying_signal=detected.buying_signal,
        objections=detected.objections,
        evidence=detected.evidence,
        recommendation=recommend(turn.text, detected, product),
    )
