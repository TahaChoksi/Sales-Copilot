"""Forward an explicitly authorized source to Scribe and publish reviewed-turn candidates."""
import asyncio
import base64
import json
import os
from urllib.parse import urlencode

from fastapi import WebSocket, WebSocketDisconnect

from app.audio import AudioBuffer, FRAME_BYTES
from app.speech_schemas import AudioStart, TimedWord, TranscriptSegment
from app.store import ClosedSession, MissingSession, SessionStore, TranscriptConflict


class ScribeError(Exception):
    """An actionable provider error code, with no provider text or audio data."""


def check_provider_event(event):
    kind = event.get("message_type")
    if kind in {"auth_error", "quota_exceeded", "rate_limited", "unaccepted_terms",
                "session_time_limit_exceeded"}:
        raise ScribeError(kind)


def connect_scribe(url, key):
    from websockets.asyncio.client import connect
    return connect(url, additional_headers={"xi-api-key": key}, open_timeout=8)


async def stream_scribe(socket: WebSocket, session_id: str, store: SessionStore, origin: str | None):
    if socket.headers.get("origin") and socket.headers["origin"] != origin:
        await socket.close(code=1008)
        return
    await socket.accept()
    try:
        store.check_active(session_id)
        start = AudioStart.model_validate_json(await socket.receive_text())
        key = os.getenv("ELEVENLABS_API_KEY")
        if not key:
            await socket.send_json({"type": "error", "code": "scribe_key_missing"})
            await socket.close(code=1013)
            return
        store.open_audio_source(session_id, start.source_id)
        params = {"model_id": "scribe_v3_live", "audio_format": "pcm_16000", "language_code": "en",
                  "commit_strategy": "manual", "include_timestamps": "true",
                  "entity_redaction": "pii"}
        terms = [s.strip() for s in os.getenv("SALES_COPILOT_KEYTERMS", "").split(",") if s.strip()]
        if terms:
            params["keyterms"] = terms
        url = "wss://api.elevenlabs.io/v1/speech-to-text/realtime?" + urlencode(params, doseq=True)
        async with connect_scribe(url, key) as upstream:
            first = json.loads(await asyncio.wait_for(upstream.recv(), 8))
            check_provider_event(first)
            if first.get("message_type") != "session_started":
                raise ValueError("Scribe rejected session")
            await socket.send_json({"type": "audio_ready", "frame_bytes": FRAME_BYTES, "sample_rate": 16000})
            await relay(socket, upstream, session_id, store, start)
    except ScribeError as exc:
        await socket.send_json({"type": "error", "code": "scribe_" + str(exc)})
        await socket.close(code=1011)
    except WebSocketDisconnect:
        return
    except (ValueError, MissingSession, ClosedSession, TranscriptConflict):
        await socket.send_json({"type": "error", "code": "scribe_session_failed"})
        await socket.close(code=1008)
    except Exception:
        await socket.send_json({"type": "error", "code": "scribe_unavailable"})
        await socket.close(code=1011)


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
        while True:
            event = await socket.receive()
            if event["type"] == "websocket.disconnect":
                raise WebSocketDisconnect()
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
            event = json.loads(await upstream.recv())
            check_provider_event(event)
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
                raise ValueError("Unexpected Scribe response")
            if not pending:
                raise ValueError("Unexpected Scribe response")
            redacted = None
            if kind != "committed_transcript":
                if timed is None or redaction is None:
                    continue
                if timed["text"] != redaction["text"]:
                    raise ValueError("Mismatched committed transcripts")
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
