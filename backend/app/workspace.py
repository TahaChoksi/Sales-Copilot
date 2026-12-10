"""Local testing workspace and optional offline experiment access."""

import json
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.schemas import BuyingSignal, TurnInput

UI = Path(__file__).with_name("ui")
PROJECT = Path(__file__).resolve().parents[2]
router = APIRouter()
REVALIDATE = {"Cache-Control": "no-cache"}


class RevalidatedFiles(StaticFiles):
    """Serve UI assets that browsers must revalidate, so HTML and scripts never mix versions."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers.update(REVALIDATE)
        return response


assets = RevalidatedFiles(directory=UI)


class LabeledTurn(TurnInput):
    buying_signal: BuyingSignal


class ReviewBatch(BaseModel):
    turns: list[LabeledTurn] = Field(max_length=100)


@router.get("/", include_in_schema=False)
@router.get("/coach", include_in_schema=False)
def model_workspace():
    return FileResponse(UI / "coach.html", headers=REVALIDATE)


@router.get("/baseline", include_in_schema=False)
def workspace():
    return FileResponse(UI / "index.html", headers=REVALIDATE)


@router.get("/workspace/captured-calls", include_in_schema=False)
def captured_calls_guide():
    return FileResponse(UI / "captured-calls.html", headers=REVALIDATE)


@router.get("/workspace/voice-guide", include_in_schema=False)
def voice_guide():
    return FileResponse(PROJECT / "backend/VOICE.md", media_type="text/plain")


@router.get("/workspace/benchmarks")
def benchmarks():
    path = PROJECT / "ml/signal_classifier/comparison_v1.json"
    if not path.is_file():
        raise HTTPException(503, "Open the workspace from the project checkout to view benchmarks.")
    return json.loads(path.read_text())


@router.get("/workspace/rule-report")
def rule_report():
    path = PROJECT / "ml/evaluation/baseline_rules_v0_1_dataset_v1_1.json"
    if not path.is_file():
        raise HTTPException(503, "The historical rules report is available in the project checkout.")
    return FileResponse(path, media_type="application/json")


@router.post("/workspace/evaluate")
def evaluate_review(batch: ReviewBatch):
    try:
        from ml.signal_classifier.experiment import run
    except ImportError:
        raise HTTPException(503, "Run from the project checkout with the optional ml dependencies installed.") from None
    data = b"\n".join(row.model_dump_json().encode() for row in batch.turns)
    try:
        return run(review_data=data if batch.turns else None)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
