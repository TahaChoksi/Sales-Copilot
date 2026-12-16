"""Pitch Lens v0.1 API.

Run locally: python -m uvicorn app.main:app --reload --host 127.0.0.1
"""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlsplit
from typing import Literal

from fastapi import FastAPI, HTTPException, Response, WebSocket, WebSocketDisconnect, status
from pydantic import ValidationError

from app.events import events_router
from app.persistence import PostgresDatabase, SqliteDatabase, configured_database, configured_retention
from app.ollama import OllamaConfigurationError, OllamaEndpoint
from app.crm import crm_router
from app.knowledge import knowledge_router
from app.model_coaching import Unconfigured, check_router, configured_coaches, examples_router, model_router
from app.workspace import router as workspace_router, assets
from app.schemas import (
    AnalyseInput, AnalysisResult, CreateSession, EndSession, ErrorEvent,
    ProcessedTurn, SessionView, TurnInput,
)
from app.store import ClosedSession, MissingSession, PendingReviews, SessionStore, analyse_turn
from app.scribe import stream_scribe
from app.speech_routes import speech_router
from app.transcription import LocalTranscriber, Transcriber


def create_app(transcriber: Transcriber | None = None) -> FastAPI:
    app = FastAPI(
        title="Pitch Lens (Prototype)",
        version="0.1.0",
        description="Model-based sales coaching with optional Scribe or local audio transcription. Not production-ready.",
    )
    app.include_router(workspace_router)
    app.mount("/workspace/assets", assets, name="workspace-assets")
    database = configured_database()
    store = SessionStore(database, configured_retention())
    app.include_router(model_router(store))
    app.include_router(examples_router())
    app.include_router(check_router())
    app.include_router(events_router(store))
    app.include_router(knowledge_router())
    app.include_router(crm_router(store))
    model_path = os.environ.get("SALES_COPILOT_SPEECH_MODEL")
    if transcriber is None and model_path:
        transcriber = LocalTranscriber(Path(model_path))
    app.include_router(speech_router(
        store, transcriber, os.environ.get("SALES_COPILOT_EXTENSION_ORIGIN"),
    ))

    @app.websocket("/api/v2/sessions/{session_id}/scribe")
    async def scribe(websocket: WebSocket, session_id: str):
        await stream_scribe(websocket, session_id, store, os.getenv("SALES_COPILOT_EXTENSION_ORIGIN"))

    @app.get("/api/v2/capture/readiness")
    def readiness(provider: Literal["scribe", "local"], extension_origin: str):
        """Whether capture can start (blockers) and coaching can answer (warnings), and where data goes.

        Transcription and coaching are reported separately, each with the exact fix, so a rep knows before
        recording whether they will get advice. A model listing is only a hint; POST /api/v2/coaching/check
        proves coaching by producing a sample suggestion.
        """
        blockers = []
        if extension_origin != os.getenv("SALES_COPILOT_EXTENSION_ORIGIN"):
            blockers.append("Set SALES_COPILOT_EXTENSION_ORIGIN to the origin shown on the capture page and restart the backend.")
        if provider == "local" and transcriber is None:
            blockers.append("Configure SALES_COPILOT_SPEECH_MODEL or select Scribe.")
        if provider == "scribe" and not os.getenv("ELEVENLABS_API_KEY"):
            blockers.append("Set ELEVENLABS_API_KEY and restart the backend.")
        coaching = []
        try:
            coaches, problems = configured_coaches()
        except Unconfigured as exc:
            coaches, problems = [], [str(exc)]
        if not coaches:
            coaching.append("To enable coaching: " + " Or: ".join(problems))
        providers = [source[0] for source, _ in coaches]
        model = os.getenv("SALES_COPILOT_LLM_MODEL")
        destinations = []
        for name, model_name, base in (source for source, _ in coaches):
            destinations.append(f"Claude ({model_name}) at Anthropic" if name == "claude"
                                else f"Ollama ({model_name}) at {urlsplit(base).hostname}")
        if "ollama" in providers:
            fallback = " Coaching will use Claude meanwhile." if "claude" in providers else ""
            try:
                endpoint = OllamaEndpoint.configured()
                catalog = endpoint.request("tags", timeout=4)
                names = {item["name"] for item in catalog["models"]}
                if model not in names and model + ":latest" not in names:
                    coaching.append("Check that SALES_COPILOT_LLM_MODEL is available on the configured Ollama endpoint." + fallback)
            except OllamaConfigurationError as exc:
                coaching.append(str(exc) + fallback)
            except (OSError, ValueError, TypeError, KeyError):
                coaching.append("Could not list models on the configured Ollama endpoint." + fallback)
        return {
            "blockers": blockers,
            "warnings": coaching if provider == "scribe" else [],
            "transcription": {"ready": not blockers, "problems": blockers},
            "coaching": {"ready": bool(coaches), "problems": coaching},
            "data_flow": {
                "audio": "ElevenLabs Scribe (redacted text comes back)" if provider == "scribe"
                         else "Stays on this computer (local Whisper)",
                "reviewed_text_and_facts": destinations or ["Nowhere: coaching is not configured"],
            },
        }

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "version": "0.1.0"}

    @app.get("/ready")
    def ready(response: Response) -> dict:
        """Whether session storage answers and which coach providers are set up; 503 if storage is down.

        /health stays a cheap liveness check (the Cloudflare Worker polls it while the container boots); this
        touches the database, so call it from monitoring rather than in a tight loop. No URLs, keys or errors
        are returned: a database error can quote its connection string.
        """
        kind = "memory" if database is None else {
            SqliteDatabase: "sqlite", PostgresDatabase: "postgres"}.get(type(database), "custom")
        try:
            store.ping_storage()
            reachable = True
        except Exception:
            reachable = False
        try:
            coaches, _ = configured_coaches()
        except Unconfigured:
            coaches = []
        if not reachable:
            response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {
            "status": "ready" if reachable else "unavailable",
            "version": "0.1.0",
            "storage": {"kind": kind, "reachable": reachable},
            "coaching": {"configured": bool(coaches),
                         "providers": [{"provider": name, "model": model} for (name, model, _), _ in coaches]},
            "transcription": {"scribe": bool(os.getenv("ELEVENLABS_API_KEY")), "local": transcriber is not None},
        }

    @app.post("/api/v1/analyse", response_model=AnalysisResult)
    def analyse(request: AnalyseInput) -> AnalysisResult:
        return analyse_turn(TurnInput(speaker=request.speaker, text=request.text), request.product)

    @app.post("/api/v1/sessions", response_model=SessionView, status_code=status.HTTP_201_CREATED)
    def create_session(request: CreateSession) -> SessionView:
        return store.create(request)

    @app.get("/api/v1/sessions/{session_id}", response_model=SessionView)
    def get_session(session_id: str) -> SessionView:
        try:
            return store.read(session_id)
        except MissingSession:
            raise HTTPException(status_code=404, detail="Session not found") from None

    @app.delete("/api/v1/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
    def delete_session(session_id: str) -> None:
        """Remove the call's transcript, turns, coaching and timings for good, e.g. when consent is withdrawn."""
        try:
            store.delete(session_id)
        except MissingSession:
            raise HTTPException(status_code=404, detail="Session not found") from None

    @app.post("/api/v1/sessions/{session_id}/turns", response_model=ProcessedTurn)
    def add_turn(session_id: str, request: TurnInput) -> ProcessedTurn:
        try:
            return store.add_turn(session_id, request)
        except MissingSession:
            raise HTTPException(status_code=404, detail="Session not found") from None
        except ClosedSession:
            raise HTTPException(status_code=409, detail="Session already ended") from None

    @app.post("/api/v1/sessions/{session_id}/end", response_model=SessionView)
    def end_session(session_id: str, request: EndSession | None = None) -> SessionView:
        try:
            return store.end(session_id, (request or EndSession()).discard_pending_reviews)
        except MissingSession:
            raise HTTPException(status_code=404, detail="Session not found") from None
        except PendingReviews as exc:
            noun = "segment still needs" if exc.count == 1 else "segments still need"
            raise HTTPException(status_code=409, detail={
                "code": "pending_reviews", "pending": exc.count,
                "message": f"{exc.count} final {noun} review. Review them first, or end the session with "
                           "discard_pending_reviews to finish without them.",
            }) from None

    @app.websocket("/api/v1/sessions/{session_id}/stream")
    async def stream_turns(websocket: WebSocket, session_id: str) -> None:
        # This only accepts *text* transcript events; raw audio is a later phase.
        # Check session existence before handshake.
        try:
            existing = store.read(session_id)
        except MissingSession:
            await websocket.close(code=1008, reason="Unknown session")
            return
        if existing.status == "ended":
            await websocket.close(code=1008, reason="Session ended")
            return
        await websocket.accept()
        try:
            while True:
                try:
                    payload = await websocket.receive_json()
                    turn = TurnInput.model_validate(payload)
                except (ValueError, TypeError, ValidationError):
                    await websocket.send_json(
                        ErrorEvent(code="invalid_turn", message="Send JSON with speaker and nonblank text").model_dump()
                    )
                    continue
                try:
                    result = store.add_turn(session_id, turn)
                except MissingSession:
                    await websocket.close(code=1008, reason="Unknown session")
                    return
                except ClosedSession:
                    await websocket.close(code=1008, reason="Session ended")
                    return
                await websocket.send_json({"type": "turn_processed", "data": result.model_dump(mode="json")})
        except WebSocketDisconnect:
            return

    return app


app = create_app()
