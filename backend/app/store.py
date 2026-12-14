"""In-memory session store. Sessions disappear when the server restarts.

This is intentionally not a production datastore and has no user authentication.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from threading import RLock
from uuid import uuid4

from app.audio import FRAME_MS
from app.state import conversation_state
from app.coaching import recommend
from app.detection import detect
from app.speech import word_gaps
from app.speech_schemas import AudioPause, TranscriptHistory, TranscriptRecord, TranscriptReview, TranscriptSegment
from app.schemas import (
    AnalysisResult, BuyingSignal, CreateSession, ProcessedTurn,
    ProductContext, SessionView, Speaker, TurnInput,
)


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


class SessionStore:
    def __init__(self) -> None:
        self._sessions: dict[str, _Session] = {}
        self._lock = RLock()

    def create(self, request: CreateSession) -> SessionView:
        session = _Session(
            session_id=str(uuid4()),
            product=request.product.model_copy(deep=True),
            created_at=datetime.now(timezone.utc),
        )
        with self._lock:
            self._sessions[session.session_id] = session
            return session.snapshot()

    def _get(self, session_id: str) -> _Session:
        session = self._sessions.get(session_id)
        if session is None:
            raise MissingSession(session_id)
        return session

    def read(self, session_id: str) -> SessionView:
        with self._lock:
            return self._get(session_id).snapshot()

    def add_turn(self, session_id: str, turn: TurnInput) -> ProcessedTurn:
        with self._lock:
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
            return processed.model_copy(deep=True)

    def pending_reviews(self, session_id: str) -> int:
        with self._lock:
            return sum(1 for record in self._get(session_id).transcripts.values()
                       if record.segment.is_final and record.turn is None)

    def end(self, session_id: str, discard_pending_reviews: bool = False) -> SessionView:
        with self._lock:
            session = self._get(session_id)
            if session.ended_at is None and not discard_pending_reviews:
                pending = self.pending_reviews(session_id)
                if pending:
                    raise PendingReviews(pending)
            if session.ended_at is None:
                session.ended_at = datetime.now(timezone.utc)
                session.revision += 1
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
        with self._lock:
            self.check_active(session_id)
            session = self._get(session_id)
            if source_id in session.audio_sources or source_id in session.source_positions:
                raise TranscriptConflict("Use a new source ID for each continuous capture")
            session.audio_sources.add(source_id)

    def first_audio_frame(self, session_id: str, source_id: str) -> None:
        # Both providers receive the same 100 ms frames on the local server.
        # Anchor at first frame arrival so provider startup time is excluded.
        with self._lock:
            session = self._get(session_id)
            session.source_starts.setdefault(source_id, datetime.now(timezone.utc) - timedelta(milliseconds=FRAME_MS))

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
        with self._lock:
            session = self._get(session_id)
            stored = session.coaching.get(turn_id)
            if stored is None or stored[:2] != (context, source):
                session.coaching[turn_id] = stored = (context, source, deepcopy(result))
            session.last_coached = turn_id
            return deepcopy(stored[2])

    def mark_coached(self, session_id: str, turn_id: str, requested_at: datetime, provider: str) -> None:
        with self._lock:
            self._get(session_id).coached_at.setdefault(turn_id, (requested_at, datetime.now(timezone.utc), provider))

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
        with self._lock:
            self.check_active(session_id)
            self._get(session_id).audio_pauses.append(pause.model_copy(deep=True))

    def add_transcript(self, session_id: str, segment: TranscriptSegment) -> TranscriptRecord:
        with self._lock:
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
            return record.model_copy(deep=True)

    def review_transcript(self, session_id: str, review: TranscriptReview) -> TranscriptRecord:
        with self._lock:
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
