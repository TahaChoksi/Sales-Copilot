"""Stand-in for the Claude Messages API, for design reviews only. Never point a real deployment at it.

It coaches the last customer turn with plain word rules, so every page state can be captured without a
key or a bill. Quotes are exact substrings of the turn; a reply quotes an approved fact word for word
when the customer asks about it, and otherwise asks instead of promising.

    python coach_stub.py 11556          # STUB_DELAY=1.5 to slow it down for loading states
"""
import json
import os
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CUES = {  # checked in this order; a clause takes the first kind whose cue it contains
    "next_step": r"\b(send|follow up|next week|demo|pilot|loop in|call back|schedule|share it|share with)",
    "concern": r"(expensive|\bcost|\bprice|budget|worr|concern|\brisk|double-book|\bkeep \w+ing|problem|struggl|"
               r"\bhard\b|\bslow|manual|waste|\bmiss|frustrat|out of date|kitchen|nobody can)",
    "goal": r"\b(we want|we need|looking for|hoping|our goal|aim to|would love|trying to|so that)",
}
NOTES = {  # a second finding of the same kind takes the second note, so no two notes read the same
    "goal": ["Their goal, in their words. Tie the reply to it.", "A second goal. Check which one matters more."],
    "concern": ["A problem they live with now. Ask what it costs them before you pitch.",
                "The cost of it, in their words. Worth sizing together."],
    "question": ["A direct question. Answer it first.", "Another question. Answer it before you move on."],
    "next_step": ["They're open to a next step. Agree who and when before the call ends.",
                  "Another opening. Confirm it before the call ends."],
}
# Notes the way a good coach writes them: about this customer's situation, not the category. Checked first; the
# category notes above are the fallback for lines the demo doesn't script.
SPECIFIC = [
    (r"double-book", "Two teams, one room: that's the cost. Ask how often it happens."),
    (r"out of date", "The sheet goes stale within hours. That gap is what you close."),
    (r"kitchen", "Meetings spill into the kitchen. Ask what that costs them a week."),
    (r"stop by january|by january", "January is their deadline. Tie the start date to it."),
    (r"arguing about rooms", "No more room arguments by January: their words, so use them."),
    (r"trial", "They asked about a trial. Answer with the 14 days before anything else."),
    (r"office manager", "They need something to forward to the office manager. Agree what and when."),
    (r"free room|nobody can find", "Nobody can find a free room. Say the daily pain back to them."),
    (r"three floors", "They've grown to three floors and booking hasn't kept up."),
    (r"board meeting", "A board deadline. Ask which teams must be live by then."),
]
FOLLOW_UP = {
    "next_step": "Who else should see it before you decide?",
    "concern": "How often does that happen in a typical week?",
    "goal": "What would good look like at the end of the first month?",
    None: "What made you look at this now?",
}
STOP = set("that this with have your from there what does about could would should they them their when where "
           "which will into more some just like been were also then than only each other mostly".split())
CLAUSE = re.compile(r"[^.?!]+[.?!]*")
LEAD = re.compile(r"^(?:and|but|so|honestly|well|also)\b[, ]*", re.I)


def clauses(text):
    """Sentences, split again at ", but" and ", so", as (start, end, is_question) spans of the text."""
    for sentence in CLAUSE.finditer(text):
        start, end = sentence.span()
        question = sentence.group().rstrip().endswith("?")
        cuts = [m.start() for m in re.finditer(r", (?:but|so|and then) ", sentence.group())]
        bounds = [start] + [start + c + 2 for c in cuts] + [end]
        for index, (a, b) in enumerate(zip(bounds, bounds[1:])):
            piece = text[a:b]
            a += len(piece) - len(piece.lstrip())
            lead = LEAD.match(text[a:b])
            a += lead.end() if lead else 0
            b = a + len(text[a:b].rstrip().rstrip(","))
            if b > a:
                yield a, b, question and index == len(bounds) - 2


def advise(context):
    turns = context["turns"]
    facts = context.get("product", {}).get("facts", [])
    customer = [t for t in turns if t["speaker"] == "customer"][-1]
    text = customer["text"]
    found = []  # (start, kind, quote); a request to send or share is a next step even when phrased as a question
    for start, end, question in clauses(text):
        quote = text[start:end]
        kind = next((k for k, cue in CUES.items() if re.search(cue, quote, re.I)), None)
        kind = "question" if question and kind != "next_step" else kind
        if kind:
            found.append((start, kind, quote))
    firsts = [f for i, f in enumerate(found) if f[1] not in [g[1] for g in found[:i]]]
    chosen = sorted((firsts + [f for f in found if f not in firsts])[:4])
    if not chosen:
        return {"findings": [], "suggested_reply": None}
    findings, seen = [], []
    for _, kind, quote in chosen:
        note = next((n for cue, n in SPECIFIC if re.search(cue, quote, re.I)), NOTES[kind][min(seen.count(kind), 1)])
        findings.append({"kind": kind, "observation": note,
                         "turn_id": customer["turn_id"], "quote": quote})
        seen.append(kind)
    asked = next((q for _, k, q in chosen if k == "question"), None)
    step = next((q for _, k, q in chosen if k == "next_step"), None)
    follow_kind = next((k for k in ("next_step", "concern", "goal") if k in seen), None)
    follow = FOLLOW_UP[follow_kind]
    follow_quote = next((q for _, k, q in chosen if k == follow_kind), None)
    if asked and re.search(r"\b(team|first|start)\b", asked, re.I):
        # With a deadline, the follow-up answers it: a trial that fits before the date they gave.
        goal = next((q for _, k, q in chosen if k == "goal"), None)
        follow, follow_quote = ("That's time for one team to be running well before January.", goal) if goal \
            and re.search(r"january", goal, re.I) else ("Which team would you want to start with?", asked)
    parts = []  # (text, quotes): which findings each part of the reply answers

    def answer(*pieces):
        reply = " ".join(text for text, _ in pieces)
        basis = [{"text": text, "quotes": quotes} for text, quotes in pieces if quotes]
        return {"findings": findings, "suggested_reply": reply, "reply_basis": basis}

    if not asked:
        lead = [("Yes, I'll send that over today.", [step])] if step and re.search(r"\bsend\b", step, re.I) else []
        return answer(*lead, (follow, [follow_quote] if follow_quote else []))
    words = lambda s: {w.rstrip("s") for w in re.findall(r"[a-z]{4,}", s.lower())} - STOP
    fact = max(facts, key=lambda f: len(words(f) & words(asked)), default=None)
    if fact and words(fact) & words(asked):
        return answer((fact.strip(), [asked]), (follow, [follow_quote] if follow_quote else []))
    return answer(("I don't want to guess on that, so let me check and come back to you today.", [asked]),
                  (follow, [follow_quote] if follow_quote else []))


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        data = b"Pitch Lens design harness: stand-in coaching model. POST /v1/messages only.\n"
        self.send_response(200)
        self.send_header("content-type", "text/plain; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        context = json.loads(body["messages"][0]["content"])
        time.sleep(float(os.getenv("STUB_DELAY", "1.2")))
        message = {"id": "msg_stub", "type": "message", "role": "assistant", "model": body["model"],
                   "content": [{"type": "text", "text": json.dumps(advise(context))}], "stop_reason": "end_turn",
                   "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 10}}
        data = json.dumps(message).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
