"""Offline experiment checks. Run explicitly with the optional ML dependencies."""

import hashlib

import pytest

from app.schemas import TurnInput
from experiment import Example, LABELS, fit, load_review, predict, run, split_examples, text_key


def example(family, split, text, signal="neutral"):
    return Example(family=family, split=split, domain="course", text=text, buying_signal=signal)


def test_rejects_family_leakage_before_training():
    rows = [example("studio", "train", "My class meets today."),
            example("studio", "validation", "The studio meets on Fridays.")]
    with pytest.raises(ValueError, match="family crosses"):
        split_examples(rows, set())


def test_rejects_benchmark_overlap_after_normalization():
    rows = [example("music", "train", "Is the recital today?")]
    with pytest.raises(ValueError, match="overlapping"):
        split_examples(rows, {text_key("IS THE RECITAL TODAY!")})


def test_speaker_gate_overrides_learned_label():
    rows = [example("fixture", "train", "fixture " + label, label) for label in LABELS]
    model = fit(rows)
    text = "fixture refusal"
    turns = [TurnInput(speaker=speaker, text=text) for speaker in ("customer", "salesperson")]
    assert predict(model, turns) == ["refusal", "neutral"]


@pytest.mark.parametrize("data,reserved,error", [
    (b"\n", set(), "no turns"),
    (b'{"text":"private-text"}', set(), "Invalid review fields"),
    (b'{"text":"private-text","speaker":"customer","buying_signal":"neutral"}',
     {text_key("PRIVATE TEXT!")}, "previously used"),
    (b'{"text":"private-text","speaker":"salesperson","buying_signal":"deferral"}',
     set(), "neutral label"),
])
def test_review_rejects_invalid_data_without_echoing_text(data, reserved, error):
    with pytest.raises(ValueError, match=error) as failure:
        load_review(data, reserved)
    assert "private-text" not in str(failure.value)


def test_review_extends_comparison_without_changing_baseline(tmp_path):
    baseline = run()
    path = tmp_path / "review.jsonl"
    path.write_text('{"speaker":"customer","text":"Which kiln handles porcelain?",'
                    '"buying_signal":"information_request"}\n')
    report = run(path)
    extra = report["scores"].pop("external_review")
    assert extra["count"] == 1
    assert extra["rules-v0.2"]["correct"] == 1
    assert "porcelain" not in str(extra)
    assert report["data_sha256"].pop("external_review") == hashlib.sha256(path.read_bytes()).hexdigest()
    assert report == baseline
