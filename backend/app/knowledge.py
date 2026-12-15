"""Retrieve approved product knowledge for each customer turn (retrieval-augmented coaching).

A rep can type at most 20 product facts per call. Real sales teams keep far more than that in pricing pages,
FAQs and security answers. An operator points SALES_COPILOT_KNOWLEDGE_DIR at a folder of Markdown or text
files; each sentence becomes a passage, and the passages most relevant to what the customer just said are
added to the coaching context as approved facts.

Because retrieved passages join the approved facts, the existing claim guard (app.claims) applies to them
unchanged: a reply may only state a product detail by quoting a passage word for word, and each quoted
passage is reported back with its file and section so the rep can see where it came from.

Ranking is Okapi BM25 over lowercased word stems. It needs no model, no network and no extra dependency,
runs in well under a millisecond for a few thousand passages, and is deterministic, so retrieval can be
tested exactly. An embedding ranker can replace `KnowledgeBase.search` behind the same interface.
"""
from __future__ import annotations

import math
import os
import re
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query

from app.claims import fact_spans

SUFFIXES = (".md", ".markdown", ".txt")
MAX_PASSAGE = 300  # the same limit as a typed product fact
MAX_FILES = 500
TOP_K = 5
K1, B = 1.2, 0.75

STOPWORDS = frozenset("""a about after all also am an and any are as at be because been but by can could
did do does doing for from had has have having how i if in into is it its just me more most my no not of on
once only or other our out over own same so some such than that the their them then there these they this
to too under until up very was we were what when where which while who why will with would you your""".split())
WORD = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")
SENTENCE = re.compile(r"[^.!?\n]+[.!?]?")
HEADING = re.compile(r"^#{1,6}\s+(.+?)\s*#*$")
LIST_MARK = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")


def stem(word: str) -> str:
    """A deliberately light stemmer: enough that "integrations" finds "integrates" without a library."""
    word = word.split("'")[0]
    for suffix in ("ations", "ation", "ings", "ing", "ies", "es", "ed", "s"):
        if word.endswith(suffix) and len(word) - len(suffix) >= 4:
            return word[: -len(suffix)] + ("y" if suffix == "ies" else "")
    return word


def terms(text: str) -> list[str]:
    return [stem(w) for w in WORD.findall(text.lower()) if w not in STOPWORDS]


@dataclass(frozen=True)
class Passage:
    passage_id: str
    source: str
    section: str | None
    text: str

    def view(self, score: float | None = None) -> dict:
        view = {"passage_id": self.passage_id, "source": self.source, "section": self.section, "text": self.text}
        if score is not None:
            view["score"] = round(score, 3)
        return view


def split_document(source: str, body: str) -> list[Passage]:
    """One passage per sentence, labelled with the nearest heading above it.

    Sentences are the unit because the claim guard matches whole facts verbatim: a reply can quote one
    sentence naturally, but not a paragraph. Sentences longer than a typed fact may be are skipped."""
    passages, section = [], None
    for line in body.splitlines():
        heading = HEADING.match(line.strip())
        if heading:
            section = heading[1]
            continue
        line = LIST_MARK.sub("", line).strip()
        for match in SENTENCE.finditer(line):
            text = match.group().strip()
            if len(terms(text)) >= 2 and len(text) <= MAX_PASSAGE:
                passages.append(Passage(f"{source}#{len(passages) + 1}", source, section, text))
    return passages


class KnowledgeBase:
    def __init__(self, passages: list[Passage]):
        self.passages = passages
        self._terms = [Counter(terms(p.text + " " + (p.section or ""))) for p in passages]
        self._lengths = [sum(t.values()) for t in self._terms]
        self._average = sum(self._lengths) / len(passages) if passages else 0.0
        frequency = Counter(term for counts in self._terms for term in counts)
        n = len(passages)
        self._idf = {term: math.log(1 + (n - df + 0.5) / (df + 0.5)) for term, df in frequency.items()}

    @classmethod
    def from_directory(cls, directory: Path) -> KnowledgeBase:
        if not directory.is_dir():
            raise FileNotFoundError(directory)
        files = sorted(p for p in directory.rglob("*") if p.suffix.lower() in SUFFIXES and p.is_file())[:MAX_FILES]
        passages = []
        for path in files:
            passages += split_document(path.relative_to(directory).as_posix(), path.read_text(errors="replace"))
        return cls(passages)

    @property
    def sources(self) -> list[str]:
        return list(dict.fromkeys(p.source for p in self.passages))

    def search(self, query: str, k: int = TOP_K) -> list[tuple[Passage, float]]:
        """The k best passages for the query by BM25, best first; passages sharing no term are never returned."""
        wanted = Counter(terms(query))
        scored = []
        for index, counts in enumerate(self._terms):
            score = 0.0
            for term, weight in wanted.items():
                tf = counts.get(term)
                if tf:
                    norm = K1 * (1 - B + B * self._lengths[index] / self._average)
                    score += weight * self._idf[term] * tf * (K1 + 1) / (tf + norm)
            if score > 0:
                scored.append((score, index))
        scored.sort(key=lambda item: (-item[0], item[1]))
        return [(self.passages[index], score) for score, index in scored[:k]]


@lru_cache(maxsize=4)
def _load(directory: str, stamp: tuple) -> KnowledgeBase:
    return KnowledgeBase.from_directory(Path(directory))


def configured() -> KnowledgeBase | None:
    """The operator's knowledge base, reloaded when a file in it changes; None when none is configured."""
    directory = os.getenv("SALES_COPILOT_KNOWLEDGE_DIR")
    if not directory:
        return None
    root = Path(directory)
    try:
        stamp = tuple(sorted((str(p), p.stat().st_mtime_ns) for p in root.rglob("*") if p.suffix.lower() in SUFFIXES))
        return _load(directory, stamp)
    except OSError:
        return None


def query_for(turns, target_turn_id: str) -> str:
    """What to search for: the selected customer turn, plus the two customer turns before it for context.

    The selected turn is repeated so it outweighs earlier context."""
    customers = [t.text for t in turns if t.speaker == "customer"]
    target = next((t.text for t in turns if t.turn_id == target_turn_id), "")
    return " ".join([target, target, *customers[-3:]])


def retrieve(turns, target_turn_id: str, typed_facts: list[str], k: int = TOP_K) -> list[dict]:
    """Passages to add to the approved facts for this turn, leaving out any the rep already typed."""
    base = configured()
    if base is None:
        return []
    typed = {f.strip().lower() for f in typed_facts}
    return [p.view(score) for p, score in base.search(query_for(turns, target_turn_id), k)
            if p.text.lower() not in typed]


def fact_citations(reply: str | None, passages: list[dict]) -> list[dict]:
    """Where the reply quotes a retrieved passage, as [start, end) spans with the passage's source."""
    if not reply:
        return []
    found = []
    for passage in passages:
        for start, end in fact_spans(reply, [passage["text"]]):
            found.append({"start": start, "end": end, "passage_id": passage["passage_id"],
                          "source": passage["source"], "section": passage["section"]})
    return sorted(found, key=lambda c: c["start"])


def knowledge_router():
    router = APIRouter(prefix="/api/v2/knowledge")

    @router.get("/status")
    def status():
        base = configured()
        if base is None:
            return {"enabled": False, "documents": [], "passages": 0}
        return {"enabled": True, "documents": base.sources, "passages": len(base.passages)}

    @router.get("/search")
    def search(q: str = Query(min_length=1, max_length=2000), k: int = Query(TOP_K, ge=1, le=20)):
        base = configured()
        if base is None:
            raise HTTPException(503, "No knowledge base is configured. Set SALES_COPILOT_KNOWLEDGE_DIR to a folder "
                                     "of Markdown or text files.")
        return {"query": q, "results": [p.view(score) for p, score in base.search(q, k)]}

    return router
