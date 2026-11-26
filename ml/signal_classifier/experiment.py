"""Fit a synthetic buying-signal baseline and compare it to the live rules offline."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Literal

import sklearn
from pydantic import Field, ValidationError
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report, confusion_matrix
from sklearn.pipeline import Pipeline, make_pipeline

from app.evaluation import load_cases
from app.schemas import CURRENT_ENGINE, BuyingSignal, Speaker, StrictModel, TurnInput
from app.store import analyse_turn

HERE = Path(__file__).resolve().parent
CORPUS = HERE / "synthetic_v1.jsonl"
BENCHMARKS = [HERE.parent / "evaluation" / name for name in
              ("sales_signals_v1_1.jsonl", "decision_timing_v1.jsonl")]
LABELS = sorted(label.value for label in BuyingSignal)


class Example(StrictModel):
    family: str = Field(min_length=1)
    split: Literal["train", "validation"]
    domain: Literal["course", "software"]
    text: str = Field(min_length=1, max_length=2000)
    buying_signal: BuyingSignal


def text_key(text: str) -> str:
    return " ".join(re.findall(r"\w+", text.casefold()))


class ReviewTurn(TurnInput):
    buying_signal: BuyingSignal


def load_review(data: bytes, reserved: set[str]) -> list[ReviewTurn]:
    rows: list[ReviewTurn] = []
    seen = reserved.copy()
    for number, line in enumerate(data.splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = ReviewTurn.model_validate_json(line)
        except ValidationError:
            raise ValueError(f"Invalid review fields or labels on line {number}") from None
        key = text_key(row.text)
        if not key or key in seen:
            raise ValueError(f"Empty, repeated or previously used review text on line {number}")
        if row.speaker == Speaker.SALESPERSON and row.buying_signal != BuyingSignal.NEUTRAL:
            raise ValueError(f"Salesperson turns require a neutral label on line {number}")
        seen.add(key)
        rows.append(row)
    if not rows:
        raise ValueError("Review file contains no turns")
    return rows


def split_examples(rows: list[Example], reserved: set[str]) -> tuple[list[Example], list[Example]]:
    seen = reserved.copy()
    families: dict[str, str] = {}
    for row in rows:
        key = text_key(row.text)
        if not key or key in seen:
            raise ValueError("Empty, duplicate or benchmark-overlapping example")
        seen.add(key)
        if families.setdefault(row.family, row.split) != row.split:
            raise ValueError(f"Scenario family crosses splits: {row.family}")
    train = [row for row in rows if row.split == "train"]
    validation = [row for row in rows if row.split == "validation"]
    for split in (train, validation):
        if {row.buying_signal.value for row in split} != set(LABELS):
            raise ValueError("Each split must cover every signal")
    return train, validation


def fit(train: list[Example]) -> Pipeline:
    model = make_pipeline(
        TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True),
        LogisticRegression(max_iter=1000, random_state=0),
    )
    return model.fit([row.text for row in train], [row.buying_signal.value for row in train])


def predict(model: Pipeline, turns: list[TurnInput]) -> list[str]:
    predictions = model.predict([turn.text for turn in turns])
    return [BuyingSignal.NEUTRAL.value if turn.speaker == Speaker.SALESPERSON else str(label)
            for turn, label in zip(turns, predictions, strict=True)]


def metrics(expected: list[str], predicted: list[str]) -> dict:
    report = classification_report(expected, predicted, labels=LABELS,
                                   output_dict=True, zero_division=0)
    supported = [label for label in LABELS if report[label]["support"]]
    return {
        "correct": sum(a == b for a, b in zip(expected, predicted, strict=True)),
        "macro_f1_supported_labels": sum(report[label]["f1-score"] for label in supported) / len(supported),
        "confusion_matrix": confusion_matrix(expected, predicted, labels=LABELS).tolist(),
    }


def run(review_path: Path | None = None, *, review_data: bytes | None = None) -> dict:
    benchmarks = {path.stem: load_cases(path) for path in BENCHMARKS}
    reserved = {text_key(case.text) for cases in benchmarks.values() for case in cases}
    rows = [Example.model_validate_json(line) for line in CORPUS.read_text().splitlines()]
    train, validation = split_examples(rows, reserved)
    model = fit(train)
    datasets = {"synthetic_validation": [(TurnInput(speaker="customer", text=r.text), r.buying_signal)
                                         for r in validation]}
    for name, cases in benchmarks.items():
        datasets[name] = [(TurnInput(speaker=c.speaker, text=c.text), c.buying_signal) for c in cases]

    hashes = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in [CORPUS, *BENCHMARKS]}
    if review_path is not None:
        review_data = review_path.read_bytes()
    if review_data is not None:
        review = load_review(review_data, reserved | {text_key(row.text) for row in rows})
        datasets["external_review"] = [
            (TurnInput(speaker=row.speaker, text=row.text), row.buying_signal) for row in review
        ]
        hashes["external_review"] = hashlib.sha256(review_data).hexdigest()

    scores = {}
    for name, examples in datasets.items():
        turns = [turn for turn, _ in examples]
        expected = [signal.value for _, signal in examples]
        rules = [analyse_turn(turn).buying_signal.value for turn in turns]
        learned = predict(model, turns)
        scores[name] = {
            "count": len(turns),
            CURRENT_ENGINE: metrics(expected, rules),
            "tfidf_logistic": metrics(expected, learned),
        }
        if name == "external_review":
            scores[name]["misses"] = [
                {"turn": index, "expected": gold, CURRENT_ENGINE: rule, "tfidf_logistic": ml}
                for index, (gold, rule, ml) in enumerate(zip(expected, rules, learned, strict=True), 1)
                if rule != gold or ml != gold
            ]
    return {
        "training_examples": len(train),
        "sklearn_version": sklearn.__version__,
        "data_sha256": hashes,
        "labels_in_matrix_order": LABELS, "scores": scores,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write comparison JSON instead of printing it")
    parser.add_argument("--review", type=Path, help="Score an additional independently labeled JSONL file")
    args = parser.parse_args()
    inputs = [CORPUS, *BENCHMARKS] + ([args.review] if args.review else [])
    if args.output and args.output.exists() and any(
        path.exists() and args.output.samefile(path) for path in inputs
    ):
        parser.error("Choose an output file separate from the input data")
    try:
        report = run(args.review)
    except (OSError, ValueError) as exc:
        parser.exit(2, f"{exc}\n")
    rendered = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.output:
        args.output.write_text(rendered)
    else:
        print(rendered, end="")
