"""Server-sent events telling an open coach page that its session changed.

Each event carries only the session revision; the page re-reads the session to get turns in speaking order.
The store is synchronous and shared with threadpool routes, so the stream checks the revision on a short timer
instead of being woken by writers. That is cheap for a local, single-user app.
"""
import asyncio

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from app.store import MissingSession, SessionStore

CHECK_SECONDS = 0.4
KEEPALIVE_SECONDS = 15


async def session_events(store: SessionStore, session_id: str, request: Request,
                         check: float = CHECK_SECONDS, keepalive: float = KEEPALIVE_SECONDS):
    sent = None
    idle = 0.0
    while not await request.is_disconnected():
        try:
            revision = store.revision(session_id)
            ended = store.read(session_id).status == "ended" if revision != sent else False
        except MissingSession:
            yield "event: gone\ndata: {}\n\n"
            return
        if revision != sent:
            sent, idle = revision, 0.0
            yield f"event: revision\ndata: {{\"revision\": {revision}}}\n\n"
            if ended:
                return  # Nothing changes after a session ends.
        elif idle >= keepalive:
            idle = 0.0
            yield ": keepalive\n\n"
        await asyncio.sleep(check)
        idle += check


def events_router(store: SessionStore) -> APIRouter:
    router = APIRouter(prefix="/api/v2/sessions")

    @router.get("/{session_id}/events")
    async def events(session_id: str, request: Request):
        try:
            store.revision(session_id)
        except MissingSession:
            raise HTTPException(404, "Session not found") from None
        return StreamingResponse(session_events(store, session_id, request), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    return router
