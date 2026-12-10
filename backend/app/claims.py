"""Keep model replies from promising product details that are not in the approved facts.

A suggested reply may state a price, trial, refund, integration or similar product detail only by
quoting an approved fact word for word. Anything else is treated as an unsupported promise and the
reply is replaced with a safe clarifying one. The check is deliberately strict: a paraphrased fact
counts as unsupported, because the rep cannot tell a faithful paraphrase from an invented one.
"""
import re

SAFE_REPLY = ("I don't want to guess on that. Let me confirm the exact details and come back to you. "
              "What would you need it to cover?")

NUMBER_WORDS = (r"two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|"
                r"forty|fifty|sixty|ninety|hundred|thousand")
# Quantities, prices, percentages and durations ("one" is left out: it is usually a pronoun). Checked in
# every sentence, questions included, since "Would a 90-day trial help?" offers a trial as surely as a
# statement does. Numbers the customer said themselves ("our 20 seats") are allowed.
NUMBER = re.compile(r"[£$€]\s*\d[\d,.]*|\d[\d,.]*(?:\s*%|-\w+)?|\b(?:" + NUMBER_WORDS + r")(?:-\w+)?\b", re.I)
# Promise vocabulary: checked in statements only, so "Which integrations do you use?" stays allowed.
PROMISE = re.compile(r"(?<!feel )\bfree\b|\btrials?\b|\brefund\w*|\bmoney[- ]back\b|\bguarantee\w*|"
                     r"\bdiscount\w*|\bintegrat\w*|\bcompatib\w*|\bcertifi\w*|\bcomplian\w*|\bencrypt\w*|"
                     r"\bcancel\w*", re.I)
SENTENCE = re.compile(r"[^.!?]+[.!?]*")


def fact_spans(reply: str, facts: list[str]) -> list[tuple[int, int]]:
    """Where approved facts appear verbatim in the reply (ignoring case and a closing full stop)."""
    spans = []
    lowered = reply.lower()
    for fact in facts:
        needle = fact.strip().rstrip(".!").lower()
        start = lowered.find(needle) if needle else -1
        while start >= 0:
            spans.append((start, start + len(needle)))
            start = lowered.find(needle, start + 1)
    return spans


def unsupported_claims(reply: str, facts: list[str], customer_text: str = "") -> list[str]:
    """The product claims in a reply that no quoted approved fact covers, in order, without repeats."""
    spans = fact_spans(reply, facts)
    said = customer_text.lower()
    found = []
    for sentence in SENTENCE.finditer(reply):
        question = sentence.group().rstrip().endswith("?")
        matches = [m for m in NUMBER.finditer(sentence.group())
                   if not re.search(r"(?<![\w$£€])" + re.escape(m.group().lower()) + r"(?!\w)", said)]
        if not question:
            matches += PROMISE.finditer(sentence.group())
        for match in matches:
            start, end = sentence.start() + match.start(), sentence.start() + match.end()
            if not any(a <= start and end <= b for a, b in spans):
                found.append(match.group())
    return list(dict.fromkeys(found))
