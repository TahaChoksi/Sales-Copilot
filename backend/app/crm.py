"""Turn a finished call into a CRM update that cites the customer's own words.

After a sales call a rep spends minutes typing the outcome, objections and next steps into the CRM, and the
record is often vague or missing. Pitch Lens already has the reviewed turns, the rule engine's buying signals
and objections, and the model's findings, so it can write the update itself.

Every item in the record points at a reviewed customer turn and quotes it exactly. Nothing is inferred
without a quote behind it, so the record can be audited line by line, the same rule the live coaching uses.

Delivery is opt-in. Without SALES_COPILOT_CRM_WEBHOOK the record is only returned. With it, the record of an
ended call is POSTed as JSON to that URL (for example a HubSpot or Salesforce workflow, Zapier or n8n), with an
Idempotency-Key header so a retried push cannot create a second activity.
"""
from __future__ import annotations

import hashlib
import json
import os
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException

from app.model_coaching import current_coaching_by_turn
from app.schemas import BuyingSignal, SessionView, Speaker, StrictModel
from app.store import MissingSession, SessionStore

SCHEMA = "pitch-lens.crm-update.v1"
WEBHOOK_TIMEOUT_SECONDS = 10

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


def idempotency_key(record: dict) -> str:
    return hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()


def webhook() -> str | None:
    url = os.getenv("SALES_COPILOT_CRM_WEBHOOK", "").strip()
    if not url:
        return None
    parts = urlsplit(url)
    if parts.scheme != "https" and parts.hostname not in {"localhost", "127.0.0.1"}:
        raise HTTPException(503, "SALES_COPILOT_CRM_WEBHOOK must be an https URL, so call records are encrypted in transit.")
    return url


def deliver(url: str, record: dict) -> dict:
    headers = {"Content-Type": "application/json", "Idempotency-Key": idempotency_key(record),
               "User-Agent": "pitch-lens-crm/1"}
    token = os.getenv("SALES_COPILOT_CRM_WEBHOOK_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=json.dumps(record).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=WEBHOOK_TIMEOUT_SECONDS) as response:
            return {"status": "sent", "http_status": response.status, "idempotency_key": headers["Idempotency-Key"]}
    except urllib.error.HTTPError as exc:
        raise HTTPException(502, f"The CRM webhook refused the update (HTTP {exc.code}).") from None
    except (OSError, ValueError):
        raise HTTPException(502, "Could not reach the CRM webhook. Retry; the same Idempotency-Key is sent.") from None


class Push(StrictModel):
    deliver: bool = False


def crm_router(store: SessionStore) -> APIRouter:
    router = APIRouter(prefix="/api/v2/sessions")

    def record_for(session_id: str) -> dict:
        try:
            session = store.read_speaking_order(session_id)
            return build_record(session, current_coaching_by_turn(store, session_id, session))
        except MissingSession:
            raise HTTPException(404, "Session not found") from None

    @router.get("/{session_id}/crm-update")
    def preview(session_id: str):
        return {"record": record_for(session_id), "delivery": {"status": "preview"}}

    @router.post("/{session_id}/crm-update")
    def push(session_id: str, request: Push | None = None):
        record = record_for(session_id)
        if not (request and request.deliver):
            return {"record": record, "delivery": {"status": "preview"}}
        if record["call_status"] != "ended":
            raise HTTPException(409, "End the call before sending its CRM update, so the record is final.")
        url = webhook()
        if url is None:
            return {"record": record, "delivery": {"status": "not_configured",
                    "message": "Set SALES_COPILOT_CRM_WEBHOOK to send updates to your CRM."}}
        return {"record": record, "delivery": deliver(url, record)}

    return router
