"""Forward an explicitly authorized source to Scribe and publish reviewed-turn candidates."""
import asyncio
import base64
import json
import os
from urllib.parse import urlencode

from fastapi import WebSocket, WebSocketDisconnect

from app.audio import AudioBuffer, FRAME_BYTES, MessageLimit
from app.speech_schemas import AudioStart, TimedWord, TranscriptSegment
from app.store import ClosedSession, MissingSession, SessionStore, TranscriptConflict


class ScribeError(Exception):
    """An actionable provider error code, with no provider text or audio data."""


class CaptureClosed(Exception):
    """Ends one capture socket with an error event and a close code and reason the client can act on."""

    def __init__(self, code: str, close: int, reason: str):
        super().__init__(code)
        self.code, self.close, self.reason = code, close, reason


# Close codes: 1008 the client broke the protocol or the session is unusable; 1011 Scribe refused the stream
# and retrying will not help; 1013 retry with a new capture socket (and a new source_id) on the same session.
# A Scribe failure never ends or changes the session: committed segments stay, only uncommitted audio is lost.
RESUME = "the session is kept, reconnect with a new source_id"
PROVIDER_CLOSES = {
    "auth_error": (1011, "Scribe rejected the API key"),
    "quota_exceeded": (1011, "Scribe quota exceeded"),
    "unaccepted_terms": (1011, "Scribe terms not accepted"),
    "rate_limited": (1013, "Scribe rate limited; " + RESUME),
    "session_time_limit_exceeded": (1013, "Scribe session time limit; " + RESUME),
    "unexpected_response": (1011, "Unexpected Scribe response; " + RESUME),
}


def check_provider_event(event):
    kind = event.get("message_type")
    if kind in {"auth_error", "quota_exceeded", "rate_limited", "unaccepted_terms",
                "session_time_limit_exceeded"}:
        raise ScribeError(kind)


async def provider_event(upstream) -> dict:
    try:
        event = json.loads(await upstream.recv())
    except ValueError:
        raise ScribeError("unexpected_response") from None
    if not isinstance(event, dict):
        raise ScribeError("unexpected_response")
    check_provider_event(event)
    return event


def connect_scribe(url, key):
    from websockets.asyncio.client import connect
    return connect(url, additional_headers={"xi-api-key": key}, open_timeout=8)


async def close_capture(socket: WebSocket, code: str, close: int, reason: str) -> None:
    # The client may already be gone; there is nobody left to tell then.
    try:
        await socket.send_json({"type": "error", "code": code, "message": reason})
        await socket.close(code=close, reason=reason)
    except Exception:
        pass


async def stream_scribe(socket: WebSocket, session_id: str, store: SessionStore, origin: str | None):
    from websockets.exceptions import ConnectionClosed, WebSocketException

    if socket.headers.get("origin") and socket.headers["origin"] != origin:
        await socket.close(code=1008, reason="Unapproved capture origin")
        return
    await socket.accept()
    ready = False
    try:
        store.check_active(session_id)
        start = AudioStart.model_validate_json(await socket.receive_text())
        key = os.getenv("ELEVENLABS_API_KEY")
        if not key:
            raise CaptureClosed("scribe_key_missing", 1013, "Set ELEVENLABS_API_KEY on the backend")
        store.open_audio_source(session_id, start.source_id)
        params = {"model_id": "scribe_v3_live", "audio_format": "pcm_16000", "language_code": "en",
                  "commit_strategy": "manual", "include_timestamps": "true",
                  "entity_redaction": "pii"}
        terms = [s.strip() for s in os.getenv("SALES_COPILOT_KEYTERMS", "").split(",") if s.strip()]
        if terms:
            params["keyterms"] = terms
        url = "wss://api.elevenlabs.io/v1/speech-to-text/realtime?" + urlencode(params, doseq=True)
        async with connect_scribe(url, key) as upstream:
            first = await asyncio.wait_for(provider_event(upstream), 8)
            if first.get("message_type") != "session_started":
                raise ScribeError("unexpected_response")
            await socket.send_json({"type": "audio_ready", "frame_bytes": FRAME_BYTES, "sample_rate": 16000})
            ready = True
            await relay(socket, upstream, session_id, store, start)
    except CaptureClosed as exc:
        await close_capture(socket, exc.code, exc.close, exc.reason)
    except ScribeError as exc:
        await close_capture(socket, "scribe_" + str(exc), *PROVIDER_CLOSES[str(exc)])
    except WebSocketDisconnect:
        return
    except (ValueError, MissingSession, ClosedSession, TranscriptConflict):
        await close_capture(socket, "scribe_session_failed", 1008, "Invalid capture message or session unavailable")
    except TimeoutError:
        await close_capture(socket, "scribe_timeout", 1013, "Scribe did not answer in time; " + RESUME)
    except (ConnectionClosed, WebSocketException, OSError):
        if ready:
            await close_capture(socket, "scribe_disconnected", 1013, "Scribe disconnected; " + RESUME)
        else:
            await close_capture(socket, "scribe_unavailable", 1013, "Could not reach Scribe; retry")
    except Exception:
        await close_capture(socket, "scribe_unavailable", 1011, "Transcription relay failed; " + RESUME)


async def relay(socket, upstream, session_id, store, start):
    pending = None
    drained = asyncio.Event()
    drained.set()
    buffer = AudioBuffer()
    interval_start = 0

    async def send_audio(pcm, commit):
        nonlocal interval_start, pending
        if commit:
            await asyncio.wait_for(drained.wait(), 12)
            pending = (interval_start, buffer.time_ms)
            interval_start = buffer.time_ms
            drained.clear()
        await upstream.send(json.dumps({"message_type": "input_audio_chunk", "sample_rate": 16000,
                                        "audio_base_64": base64.b64encode(pcm).decode(), "commit": commit}))

    async def capture():
        limit = MessageLimit()
        while True:
            event = await socket.receive()
            if event["type"] == "websocket.disconnect":
                raise WebSocketDisconnect()
            if violation := limit.check(event):
                raise CaptureClosed(violation[0], 1008, violation[1])
            store.check_active(session_id)
            pcm = event.get("bytes")
            if pcm is None:
                if json.loads(event.get("text", "")) != {"type": "stop"}:
                    raise ValueError("Invalid command")
                if buffer.time_ms > interval_start:
                    await send_audio(bytes(FRAME_BYTES), True)
                await asyncio.wait_for(drained.wait(), 20)
                await socket.send_json({"type": "audio_stopped", "received_ms": buffer.time_ms})
                await socket.close()
                return
            if buffer.time_ms == 0:
                store.first_audio_frame(session_id, start.source_id)
            window, _ = buffer.feed(pcm)
            await send_audio(pcm, window is not None or buffer.time_ms - interval_start >= 20000)
            await socket.send_json({"type": "audio_ack", "received_ms": buffer.time_ms})

    async def captions():
        sequence = 0
        nonlocal pending
        timed = redaction = None
        while True:
            event = await provider_event(upstream)
            kind = event.get("message_type")
            store.check_active(session_id)
            if kind == "partial_transcript":
                await socket.send_json({"type": "partial_transcript", "text": event["text"]})
                continue
            if kind == "committed_transcript_entities":
                continue  # Only the redacted preview is used; entity offsets are unnecessary.
            if kind == "committed_transcript" and event["text"].strip():
                continue  # The timed final follows this event.
            if kind == "redacted_transcript":
                if not event["text"].strip():
                    continue
                redaction = event
            elif kind == "committed_transcript_with_timestamps" and event["text"].strip():
                timed = event
            elif kind == "committed_transcript_with_timestamps" and not event["text"].strip():
                continue  # Empty commits were acknowledged by the plain final.
            elif kind != "committed_transcript":
                raise ScribeError("unexpected_response")
            if not pending:
                raise ScribeError("unexpected_response")
            redacted = None
            if kind != "committed_transcript":
                if timed is None or redaction is None:
                    continue
                if timed["text"] != redaction["text"]:
                    raise ScribeError("unexpected_response")  # Mismatched committed transcripts.
                event, redacted = timed, redaction["redacted_text"]
                timed = redaction = None
            begin, end = pending
            pending = None
            sequence += 1
            if event["text"].strip():
                words = [TimedWord(text=w["text"], start_ms=round(w["start"] * 1000),
                                   end_ms=round(w["end"] * 1000))
                         for w in event.get("words", []) if w.get("type", "word") == "word" and w["text"].strip()]
                segment = TranscriptSegment(source_id=start.source_id, segment_id=f"scribe-{sequence}",
                                            text=event["text"], redacted_text=redacted, words=words, is_final=True,
                                            speaker=start.speaker, review_required=True,
                                            start_ms=words[0].start_ms if words else begin,
                                            end_ms=max(w.end_ms for w in words) if words else end)
                record = store.add_transcript(session_id, segment)
                await socket.send_json({"type": "transcript_processed", "data": record.model_dump(mode="json")})
            drained.set()

    tasks = [asyncio.create_task(capture()), asyncio.create_task(captions())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
