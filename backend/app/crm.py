"""Turn a finished call into a CRM update that cites the customer's own words.

After a sales call a rep spends minutes typing the outcome, objections and next steps into the CRM, and the
record is often vague or missing. Pitch Lens already has the reviewed turns, the rule engine's buying signals
and objections, and the model's findings, so it can write the update itself.

Every item in the record points at a reviewed customer turn and quotes it exactly. Nothing is inferred
without a quote behind it, so the record can be audited line by line, the same rule the live coaching uses.

Delivery is opt-in. Without SALES_COPILOT_CRM_WEBHOOK the record is only returned. With it, the record of an
ended call is POSTed as JSON to that URL (for example a HubSpot or Salesforce workflow, Zapier or n8n). The post
runs after the response, so a slow CRM never holds up the rep or the agent ending the call; transient failures
are retried briefly, and every post carries an Idempotency-Key that is the same for every post about one call,
so a receiver can drop duplicates. A call already queued or sent is not posted again unless resend is asked for.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from urllib.parse import urlsplit

from fastapi import APIRouter, BackgroundTasks, HTTPException

from app.model_coaching import current_coaching_by_turn
from app.schemas import BuyingSignal, SessionView, Speaker, StrictModel
from app.store import MissingSession, SessionStore

SCHEMA = "pitch-lens.crm-update.v1"
WEBHOOK_TIMEOUT_SECONDS = 10
# Waits before the second and third attempts. Short and bounded: the record is still there to resend by hand.
RETRY_DELAYS = (1.0, 4.0)
MAX_RETRY_AFTER = 10.0
LOOPBACK = {"localhost", "127.0.0.1", "::1"}
log = logging.getLogger(__name__)

# The latest clear signal decides the outcome: what the customer said last matters more than earlier warmth.
OUTCOMES = {
    BuyingSignal.PURCHASE_INTENT: "ready_to_buy",
    BuyingSignal.CONDITIONAL_INTEREST: "interested_with_conditions",
    BuyingSignal.POSITIVE_INTEREST: "interested",
    BuyingSignal.INFORMATION_REQUEST: "interested",
    BuyingSignal.DEFERRAL: "follow_up_needed",
    BuyingSignal.REFUSAL: "not_interested",
}
TASKS = {
    "ready_to_buy": "Send the payment or sign-up link today.",
    "interested_with_conditions": "Confirm the customer's condition can be met, then send next steps.",
    "follow_up_needed": "Book a follow-up call before the customer's decision date.",
}


def build_record(session: SessionView, coaching: dict[str, dict]) -> dict:
    """The CRM update for a call, from its reviewed turns and the coaching still current for them."""
    customers = [t for t in session.turns if t.speaker == Speaker.CUSTOMER]
    state = session.state
    cite = lambda turn: {"turn_id": turn.turn_id, "quote": turn.text}
    by_id = {t.turn_id: t for t in session.turns}

    decisive = next((t for t in reversed(customers) if t.analysis.buying_signal in OUTCOMES), None)
    outcome = OUTCOMES[decisive.analysis.buying_signal] if decisive else "no_clear_signal"

    resolved = {r.concern_turn_id: r.resolution_turn_id for r in state.resolved_concerns}
    objections, seen = [], set()
    for turn in customers:
        for objection in turn.analysis.objections:
            if (objection, turn.turn_id) in seen:
                continue
            seen.add((objection, turn.turn_id))
            objections.append({"objection": objection.value, **cite(turn),
                               "status": "resolved" if turn.turn_id in resolved else "open",
                               "resolution_turn_id": resolved.get(turn.turn_id)})
    # A later mention of the same objection supersedes an earlier open one.
    latest = {}
    for item in objections:
        latest[item["objection"]] = item
    objections = [o for o in objections if o["status"] == "resolved" or latest[o["objection"]] is o]

    confirmed = {a.question_turn_id for a in state.answered_questions}
    questions = [{**cite(t), "confirmed_answered": t.turn_id in confirmed}
                 for t in customers if t.analysis.buying_signal == BuyingSignal.INFORMATION_REQUEST]

    next_steps, quoted = [], set()
    for result in coaching.values():
        for finding in result.get("advice", {}).get("findings", []):
            turn = by_id.get(finding["turn_id"])
            # Only findings that still quote a reviewed customer turn exactly are kept.
            if (finding["kind"] == "next_step" and turn is not None and finding["quote"] in turn.text
                    and finding["quote"] not in quoted):
                quoted.add(finding["quote"])
                next_steps.append({"turn_id": turn.turn_id, "quote": finding["quote"],
                                   "observation": finding["observation"]})

    tasks = [TASKS[outcome]] if outcome in TASKS else []
    tasks += [f"Follow up on the open {o['objection'].replace('_', ' ')} concern." for o in objections
              if o["status"] == "open"]
    tasks += [f"Answer the customer's question: \"{q['quote']}\"" for q in questions if not q["confirmed_answered"]]

    duration = None
    if session.ended_at is not None:
        duration = round((session.ended_at - session.created_at).total_seconds())
    return {
        "schema": SCHEMA,
        "session_id": session.session_id,
        "product": session.product.name,
        "call_status": session.status,
        "started_at": session.created_at.isoformat(),
        "ended_at": session.ended_at.isoformat() if session.ended_at else None,
        "duration_seconds": duration,
        "turns": {"customer": len(customers), "salesperson": len(session.turns) - len(customers)},
        "outcome": {"value": outcome,
                    "basis": {**cite(decisive), "signal": decisive.analysis.buying_signal.value} if decisive else None},
        "goals": [cite(by_id[i]) for i in state.goal_turn_ids if i in by_id],
        "objections": objections,
        "customer_questions": questions,
        "next_steps": next_steps,
        "suggested_tasks": list(dict.fromkeys(tasks)),
        "evidence_policy": "Every item quotes a reviewed customer turn word for word; nothing is inferred without one.",
    }


def idempotency_key(session_id: str) -> str:
    """The same for every post about one call, so a receiver can drop duplicates even if the record changed."""
    return hashlib.sha256(f"{SCHEMA}:{session_id}".encode()).hexdigest()


def webhook() -> str | None:
    url = os.getenv("SALES_COPILOT_CRM_WEBHOOK", "").strip()
    if not url:
        return None
    parts = urlsplit(url)
    # urllib also opens file: and ftp: URLs, so the scheme is checked, not just the host.
    if not (parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in LOOPBACK)):
        raise HTTPException(503, "SALES_COPILOT_CRM_WEBHOOK must be an https URL, so call records are encrypted in transit.")
    return url


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    # urllib would follow a redirect with the bearer token to any host, and turn the POST into a GET.
    def redirect_request(self, *_args, **_kwargs):
        return None


_opener = urllib.request.build_opener(_NoRedirects)


def _transient(status: int) -> bool:
    return status == 429 or status >= 500


def deliver(url: str, record: dict) -> dict:
    """POST the record, retrying connection errors, 5xx and 429; any other refusal is final.

    Only the webhook's host is logged: the URL path of a Zapier or n8n hook is itself a secret, as is the token."""
    key = idempotency_key(record["session_id"])
    headers = {"Content-Type": "application/json", "Idempotency-Key": key, "User-Agent": "pitch-lens-crm/1"}
    token = os.getenv("SALES_COPILOT_CRM_WEBHOOK_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    body, host = json.dumps(record).encode(), urlsplit(url).hostname
    attempts = len(RETRY_DELAYS) + 1
    for attempt in range(1, attempts + 1):
        request = urllib.request.Request(url, data=body, headers=headers, method="POST")
        wait = RETRY_DELAYS[attempt - 1] if attempt < attempts else 0.0
        try:
            with _opener.open(request, timeout=WEBHOOK_TIMEOUT_SECONDS) as response:
                return {"status": "sent", "http_status": response.status, "attempts": attempt, "idempotency_key": key}
        except urllib.error.HTTPError as exc:
            exc.close()
            failure = {"status": "failed", "http_status": exc.code, "attempts": attempt, "idempotency_key": key,
                       "message": f"The CRM webhook refused the update (HTTP {exc.code})."}
            if not _transient(exc.code):
                log.warning("CRM webhook at %s refused session %s with HTTP %s; not retrying",
                            host, record["session_id"], exc.code)
                return failure
            retry_after = exc.headers.get("Retry-After", "") if exc.headers else ""
            if retry_after.strip().isdigit():
                wait = max(wait, min(float(retry_after), MAX_RETRY_AFTER))
            reason = f"HTTP {exc.code}"
        except (OSError, http.client.HTTPException) as exc:  # URLError, timeouts, resets, bad status lines
            failure = {"status": "failed", "http_status": None, "attempts": attempt, "idempotency_key": key,
                       "message": "Could not reach the CRM webhook."}
            reason = type(exc).__name__
        except ValueError:
            log.warning("CRM webhook URL for %s is not valid; not retrying", host)
            return {"status": "failed", "http_status": None, "attempts": attempt, "idempotency_key": key,
                    "message": "SALES_COPILOT_CRM_WEBHOOK is not a valid URL."}
        if attempt < attempts:
            log.info("CRM webhook at %s failed for session %s (%s); retry %d in %.1fs",
                     host, record["session_id"], reason, attempt, wait)
            time.sleep(wait)
    log.warning("CRM webhook at %s failed for session %s after %d attempts (%s)",
                host, record["session_id"], attempts, reason)
    return failure


class Deliveries:
    """The last delivery of each call, so a repeated push does not post the same call twice.

    Kept in memory: after a restart a call can be posted once more, and the stable Idempotency-Key lets the
    receiver drop that duplicate."""

    def __init__(self):
        self._lock = threading.Lock()
        self._state: dict[str, dict] = {}

    def get(self, session_id: str) -> dict | None:
        with self._lock:
            state = self._state.get(session_id)
            return dict(state) if state else None

    def claim(self, session_id: str, resend: bool) -> dict | None:
        """Mark the call queued and return None, or return the delivery that makes a new post unnecessary.

        A failed delivery may be retried freely; a queued one is never doubled, even with resend."""
        with self._lock:
            state = self._state.get(session_id)
            if state and (state["status"] == "queued" or (state["status"] == "sent" and not resend)):
                return dict(state)
            self._state[session_id] = {"status": "queued", "idempotency_key": idempotency_key(session_id),
                                       "queued_at": datetime.now(timezone.utc).isoformat()}
            return None

    def run(self, url: str, record: dict) -> None:
        try:
            result = deliver(url, record)
        except Exception:  # a background task has no caller to report to, so never leave the call "queued"
            log.exception("CRM delivery for session %s crashed", record["session_id"])
            result = {"status": "failed", "idempotency_key": idempotency_key(record["session_id"]),
                      "message": "Delivery failed unexpectedly."}
        with self._lock:
            self._state[record["session_id"]] = {**result, "finished_at": datetime.now(timezone.utc).isoformat()}


class Push(StrictModel):
    deliver: bool = False
    resend: bool = False  # post again even though this call was already sent


def crm_router(store: SessionStore) -> APIRouter:
    router = APIRouter(prefix="/api/v2/sessions")
    deliveries = Deliveries()

    def record_for(session_id: str) -> dict:
        try:
            session = store.read_speaking_order(session_id)
            return build_record(session, current_coaching_by_turn(store, session_id, session))
        except MissingSession:
            raise HTTPException(404, "Session not found") from None

    @router.get("/{session_id}/crm-update")
    def preview(session_id: str):
        """The record, and the call's last delivery if it was pushed (poll this after a push)."""
        return {"record": record_for(session_id), "delivery": deliveries.get(session_id) or {"status": "preview"}}

    @router.post("/{session_id}/crm-update")
    def push(session_id: str, background: BackgroundTasks, request: Push | None = None):
        record = record_for(session_id)
        if not (request and request.deliver):
            return {"record": record, "delivery": deliveries.get(session_id) or {"status": "preview"}}
        if record["call_status"] != "ended":
            raise HTTPException(409, "End the call before sending its CRM update, so the record is final.")
        url = webhook()
        if url is None:
            return {"record": record, "delivery": {"status": "not_configured",
                    "message": "Set SALES_COPILOT_CRM_WEBHOOK to send updates to your CRM."}}
        earlier = deliveries.claim(session_id, request.resend)
        if earlier is not None:
            return {"record": record, "delivery": {**earlier, "duplicate": True}}
        # Starlette runs a sync background task in its thread pool after the response is sent.
        background.add_task(deliveries.run, url, record)
        return {"record": record, "delivery": deliveries.get(session_id)}

    return router
