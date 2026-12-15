"""Seed a running Pitch Lens backend with synthetic calls for design reviews, and print their session ids.

    python seed.py http://127.0.0.1:8000 > sessions.json

All people, companies and words here are invented. Roomwise is a fictional product.
"""
import json
import sys
import urllib.request

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://127.0.0.1:8000"
PRODUCT = {"name": "Roomwise", "facts": ["Trials last 14 days.", "Roomwise syncs with Google Calendar and Outlook.",
                                         "Setup takes about an hour per office."]}
CALL = [
    ("salesperson", "Thanks for making the time. What made you look at room booking now?"),
    ("customer", "We've grown to three floors and nobody can find a free room. People book rooms they don't use, "
                 "so the real meetings end up in the kitchen."),
    ("salesperson", "That sounds painful. How do people book rooms today?"),
    ("customer", "Through a shared spreadsheet, mostly. It's out of date by lunchtime, so we keep double-booking the "
                 "big room. We want people to stop arguing about rooms by January. Is there a trial we could run "
                 "with one team first?"),
]
MEET = [  # (source, speaker, text, start s, end s, reviewed?)
    ("mic", "salesperson", "Thanks for joining. Can you walk me through how rooms get booked today?", 2, 7, None),
    ("tab", "customer", "Honestly it's a shared spreadsheet. It's out of date by lunchtime and we keep "
                        "double-booking the big room.", 8, 17, True),
    ("mic", "salesperson", "That's a common one. What happens when two teams turn up for the same room?", 18, 23, None),
    ("tab", "customer", "Someone ends up in the kitchen. We want that to stop by January. Is there a trial we could "
                        "run with one team first?", 24, 36, True),
    ("tab", "customer", "Can you send me something I can share with our office manager?", 37, 41, False),
]
LONG_EXTRA = [
    ("salesperson", "Which team would feel it most?"),
    ("customer", "Design, probably. They run the most client reviews and they always need the big room."),
    ("salesperson", "How many people are on that team?"),
    ("customer", "About twelve, and they book something most days."),
    ("salesperson", "Do they book from their calendars or from the spreadsheet?"),
    ("customer", "Both, which is half the problem. Nobody trusts either one."),
    ("salesperson", "Who would need to sign off on a trial?"),
    ("customer", "Me, and our office manager has to be happy with it."),
    ("salesperson", "What would make your office manager happy?"),
    ("customer", "Fewer people at her desk asking which room is free."),
    ("salesperson", "That's a good test. Anything else that would make this a clear win?"),
    ("customer", "If the screens outside rooms showed who's in there, that would end most arguments."),
    ("salesperson", "Got it. How do you want to decide after the trial?"),
    ("customer", "I'd want to see fewer clashes in the calendar. I'm worried it just becomes another tool nobody "
                 "updates. Could you send me a short summary I can forward to finance?"),
]


def call(path, body=None):
    request = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Content-Type": "application/json"}, method="POST" if body is not None else "GET")
    with urllib.request.urlopen(request, timeout=120) as response:
        return json.load(response)


def typed_call(turns, coach=True):
    session = call("/api/v1/sessions", {"product": PRODUCT})["session_id"]
    ids = [call(f"/api/v1/sessions/{session}/turns", {"speaker": s, "text": t})["turn_id"] for s, t in turns]
    if coach:
        call(f"/api/v2/sessions/{session}/analysis", {"turn_id": ids[-1]})
    return session


def captured_call(end=False):
    session = call("/api/v1/sessions", {"product": PRODUCT})["session_id"]
    customer_turns = []
    for index, (source, speaker, text, start, finish, reviewed) in enumerate(MEET):
        segment = {"source_id": source, "segment_id": f"scribe-{index}", "is_final": True, "speaker": speaker,
                   "review_required": reviewed is not None, "text": text, "start_ms": start * 1000, "end_ms": finish * 1000}
        record = call(f"/api/v1/sessions/{session}/transcripts", segment)
        if reviewed:
            record = call(f"/api/v1/sessions/{session}/transcripts/review",
                          {"source_id": source, "segment_id": segment["segment_id"], "speaker": speaker, "text": text})
        if record.get("turn") and speaker == "customer":
            customer_turns.append(record["turn"]["turn_id"])
    for turn_id in customer_turns:
        call(f"/api/v2/sessions/{session}/analysis", {"turn_id": turn_id})
    if end:
        call(f"/api/v1/sessions/{session}/end", {"discard_pending_reviews": True})
    return session


if __name__ == "__main__":
    print(json.dumps({
        "coached": typed_call(CALL),
        "fresh": typed_call(CALL, coach=False),
        "long": typed_call(CALL + LONG_EXTRA),
        "meet": captured_call(),
        "ended": captured_call(end=True),
        "empty": call("/api/v1/sessions", {"product": PRODUCT})["session_id"],
    }))
