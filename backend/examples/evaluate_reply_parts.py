"""Check cited reply parts against the real Claude model, on fictional calls only.

Two questions from the 14 Dec UI design log:
1. Does the model split its reply cleanly? Each `reply_basis` part must be an exact substring of the reply, in order,
   and cite only quotes that are findings. The server drops anything else, so this counts what survives.
2. Does asking for the basis change the reply? Every call is coached twice: with today's instruction, and with the
   reply_basis sentences removed and no reply_basis field in the schema. Replies are written side by side to a JSONL
   file for a person to compare, with the numbers that can be checked automatically.

Run from the project root (it calls the paid API, about 2 x 8 requests):

    ANTHROPIC_API_KEY=... .venv/bin/python backend/examples/evaluate_reply_parts.py --out reply-parts.jsonl

Add --runs 3 to coach each call three times per arm and see how stable the split is.
"""

import argparse
import json
import os
import statistics
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pydantic import Field  # noqa: E402

from app.model_coaching import (CLAUDE_MODEL, INSTRUCTION, Advice, Finding, checked_reply,  # noqa: E402
                                generate_claude, reply_parts)
from app.schemas import StrictModel  # noqa: E402

BASIS_SENTENCES = (
    "In reply_basis, split the reply into its parts, each "
    "an exact substring of suggested_reply in order, listing the exact quotes of the findings that part answers. "
    "A part cites a finding only if it answers it "
    "or follows up on it; a part that does neither lists nothing and is left out. "
)
assert BASIS_SENTENCES in INSTRUCTION, "The instruction changed; update BASIS_SENTENCES to match."
PLAIN_INSTRUCTION = INSTRUCTION.replace(BASIS_SENTENCES, "")


class PlainAdvice(StrictModel):
    """Advice as it was before cited parts: no reply_basis to fill."""
    findings: list[Finding] = Field(max_length=8)
    suggested_reply: str | None


ROOMWISE = {"name": "Roomwise (fictional)", "description": None,
            "facts": ["Trials last 14 days.", "Roomwise syncs with Google Calendar.", "The price is $6 per room per month."]}
COURSE = {"name": "Demo Python Course (fictional)", "description": None,
          "facts": ["The course costs £99 per month.", "Lessons are recorded and can be replayed."]}


def call(product, *lines):
    turns = [{"turn_id": f"t{i}", "speaker": speaker, "text": text} for i, (speaker, text) in enumerate(lines, 1)]
    return {"product": product, "turns": turns}


CALLS = {
    "trial-and-deadline": call(ROOMWISE, ("salesperson", "What prompted the call?"),
                               ("customer", "We keep double-booking rooms. Is there a trial? We need this fixed by January.")),
    "price-objection": call(ROOMWISE, ("salesperson", "That's the overview."),
                            ("customer", "Honestly $6 a room feels steep for forty rooms.")),
    "integration-question": call(ROOMWISE, ("customer", "Everyone here lives in Google Calendar."),
                                 ("salesperson", "Good to know."),
                                 ("customer", "So would people have to change how they book?")),
    "next-step": call(ROOMWISE, ("salesperson", "Anything else before we wrap up?"),
                      ("customer", "Send me something I can show our office manager on Thursday.")),
    "several-points": call(COURSE, ("salesperson", "What are you hoping to learn?"),
                           ("customer", "I want to automate reports at work, but I travel a lot and £99 is a lot if I miss weeks.")),
    "unsupported-ask": call(COURSE, ("customer", "Is there a refund if it isn't for me?")),
    "thin-evidence": call(COURSE, ("customer", "Okay.")),
    "two-turn-context": call(ROOMWISE, ("customer", "Our facilities lead, Priya, picks tools."),
                             ("salesperson", "Would she join a call?"),
                             ("customer", "Maybe. She mostly cares whether it works with our calendars.")),
}


def evaluate(context: dict, model: str, with_basis: bool) -> dict:
    advice = generate_claude(model, context, system=INSTRUCTION if with_basis else PLAIN_INSTRUCTION,
                             output_format=Advice if with_basis else PlainAdvice)
    customers = " ".join(t["text"] for t in context["turns"] if t["speaker"] == "customer")
    reply, claims = checked_reply(advice.suggested_reply, context["product"]["facts"], customers)
    row = {"reply": reply, "replaced": bool(claims), "findings": [f.model_dump() for f in advice.findings]}
    if with_basis:
        basis = advice.reply_basis
        kept = reply_parts(reply if not claims else None, basis, {f.quote for f in advice.findings})
        covered = sum(p["end"] - p["start"] for p in kept)
        row |= {"basis": [b.model_dump() for b in basis], "parts": kept,
                "basis_given": len(basis), "parts_kept": len(kept),
                # Merged neighbours count once, so kept can be below given without anything being wrong.
                "coverage": round(covered / len(reply), 2) if reply else None}
    return row


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", default=os.getenv("SALES_COPILOT_CLAUDE_MODEL") or CLAUDE_MODEL)
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--out", type=Path, default=Path("reply-parts.jsonl"))
    args = parser.parse_args()

    rows = []
    for name, context in CALLS.items():
        for run in range(args.runs):
            with_basis = evaluate(context, args.model, True)
            without = evaluate(context, args.model, False)
            rows.append({"call": name, "run": run, "customer": context["turns"][-1]["text"],
                         "with_basis": with_basis, "without_basis": without})
            print(f"{name} #{run}: {with_basis['parts_kept']}/{with_basis['basis_given']} parts kept, "
                  f"coverage {with_basis['coverage']}", file=sys.stderr)
    args.out.write_text("".join(json.dumps(row) + "\n" for row in rows))

    replied = [r for r in rows if r["with_basis"]["reply"] and not r["with_basis"]["replaced"]]
    def share(rows_, test):
        return f"{sum(map(test, rows_))}/{len(rows_)}"
    summary = {
        "model": args.model,
        "replies with at least one cited part": share(replied, lambda r: r["with_basis"]["parts_kept"] > 0),
        "replies where every part the model gave survived (before merging)":
            share(replied, lambda r: len(r["with_basis"]["basis"]) == sum(
                1 for b in r["with_basis"]["basis"]
                if b["text"] in r["with_basis"]["reply"] and set(b["quotes"]) & {f["quote"] for f in r["with_basis"]["findings"]})),
        "median share of reply text inside a cited part":
            statistics.median([r["with_basis"]["coverage"] for r in replied]) if replied else None,
        "replaced as unsafe, with basis / without": (share(rows, lambda r: r["with_basis"]["replaced"]),
                                                     share(rows, lambda r: r["without_basis"]["replaced"])),
        "null replies, with basis / without": (share(rows, lambda r: r["with_basis"]["reply"] is None),
                                               share(rows, lambda r: r["without_basis"]["reply"] is None)),
        "median reply length in characters, with basis / without": (
            statistics.median([len(r["with_basis"]["reply"] or "") for r in rows]),
            statistics.median([len(r["without_basis"]["reply"] or "") for r in rows])),
        "side-by-side replies": str(args.out),
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
