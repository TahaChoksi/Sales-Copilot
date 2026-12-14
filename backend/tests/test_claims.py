import pytest

from app.claims import unsupported_claims

FACTS = ["Trials last 14 days.", "Plans cost $20 per seat per month."]


@pytest.mark.parametrize("reply,facts,customer,claims", [
    # Invented promises
    ("We offer a free 90-day trial.", [], "Is there a trial?", ["90-day", "free", "trial"]),
    ("We offer a free 90-day trial.", FACTS, "Is there a trial?", ["90-day", "free", "trial"]),
    ("Yes, it integrates with Slack.", FACTS, "Does it work with Slack?", ["integrates"]),
    ("We can refund you anytime.", FACTS, "Can I get a refund?", ["refund"]),
    ("Would a 90-day trial help?", FACTS, "Hmm.", ["90-day"]),
    # A paraphrase is not a quoted fact, so the rep can't tell it from an invention.
    ("Our trial lasts 14 days.", FACTS, "Is there a trial?", ["14", "trial"]),
    # Approved facts quoted as written, questions, and the customer's own numbers
    ("Trials last 14 days. Want me to set one up?", FACTS, "Is there a trial?", []),
    ("plans cost $20 per seat per month. How many seats?", FACTS, "What does it cost?", []),
    ("For your 20 seats, what matters most?", FACTS, "We have 20 seats.", []),
    ("Which integrations do you rely on today?", FACTS, "Does it work with Slack?", []),
    ("Feel free to ask anything. What would a good first week look like?", FACTS, "Not sure.", []),
])
def test_reply_claims_must_come_from_quoted_approved_facts(reply, facts, customer, claims):
    assert unsupported_claims(reply, facts, customer) == claims
