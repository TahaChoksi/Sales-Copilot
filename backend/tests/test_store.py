"""Session lifecycle and isolation checks using synthetic conversations."""

from datetime import timedelta

import pytest

from app.schemas import CreateSession, TurnInput
from app.store import ClosedSession, MissingSession, SessionStore


def test_store_owns_product_facts_and_returns_independent_snapshots():
    store = SessionStore()
    request = CreateSession(product={"name": "Synthetic software", "facts": ["Costs $20 monthly."]})
    created = store.create(request)
    request.product.facts.append("Unapproved request mutation")
    created.product.facts.append("Unapproved response mutation")

    turn = store.add_turn(created.session_id, TurnInput(speaker="customer", text="It's too expensive."))
    turn.text = "Changed externally"
    turn.analysis.objections.clear()
    turn.analysis.recommendation.supporting_facts.append("Unapproved recommendation mutation")

    snapshot = store.read(created.session_id)
    assert snapshot.product.facts == ["Costs $20 monthly."]
    assert snapshot.turns[0].text == "It's too expensive."
    assert snapshot.state.observed_objections == ["price"]
    assert snapshot.turns[0].analysis.recommendation.supporting_facts == ["Costs $20 monthly."]
    snapshot.turns.clear()
    snapshot.product.facts.clear()
    snapshot.state.observed_objections.clear()
    assert store.read(created.session_id).total_turns == 1
    assert store.read(created.session_id).product.facts == ["Costs $20 monthly."]


def test_sessions_and_store_instances_are_isolated():
    store = SessionStore()
    first = store.create(CreateSession(product={"name": "First product"}))
    second = store.create(CreateSession(product={"name": "Second product"}))
    store.add_turn(first.session_id, TurnInput(speaker="customer", text="I'm too busy."))
    assert store.read(second.session_id).turns == []
    assert store.read(second.session_id).state.observed_objections == []
    with pytest.raises(MissingSession):
        SessionStore().read(first.session_id)


def test_end_is_idempotent_and_ended_snapshot_cannot_mutate_history():
    store = SessionStore()
    session = store.create(CreateSession(product={"name": "Synthetic course"}))
    store.add_turn(session.session_id, TurnInput(speaker="customer", text="Hello"))
    ended = store.end(session.session_id)
    assert ended.ended_at is not None
    assert store.end(session.session_id).ended_at == ended.ended_at
    ended.turns[0].text = "Changed externally"
    assert store.read(session.session_id).turns[0].text == "Hello"
    with pytest.raises(ClosedSession):
        store.add_turn(session.session_id, TurnInput(speaker="customer", text="Hello again"))
    assert store.read(session.session_id).total_turns == 1


@pytest.mark.parametrize("operation", ["read", "add_turn", "end"])
def test_missing_session_operations(operation):
    store = SessionStore()
    args = ["missing"]
    if operation == "add_turn":
        args.append(TurnInput(speaker="customer", text="Hello"))
    with pytest.raises(MissingSession):
        getattr(store, operation)(*args)


def test_state_links_explicit_goal_question_answer_and_resolution_to_turns():
    store = SessionStore()
    session = store.create(CreateSession(product={"name": "Demo"}))

    def say(speaker, text):
        return store.add_turn(session.session_id, TurnInput(speaker=speaker, text=text)).turn_id

    goal = say("customer", "My goal is to reduce setup time.")
    concern = say("customer", "It's too expensive.")
    question = say("customer", "Do you offer monthly billing?")
    answer = say("salesperson", "Yes, monthly billing is available.")
    assert store.read(session.session_id).state.answered_questions == []
    confirmation = say("customer", "That answers my question.")
    say("salesperson", "Price is no longer a concern.")
    say("customer", "If price is no longer a concern, could we proceed?")
    assert store.read(session.session_id).state.resolved_concerns == []
    resolution = say("customer", "Price is no longer a concern.")
    state = store.read(session.session_id).state
    assert state.goal_turn_ids == [goal]
    assert state.answered_questions[0].model_dump() == dict(
        question_turn_id=question, answer_turn_id=answer, confirmation_turn_id=confirmation)
    assert state.resolved_concerns[0].model_dump() == dict(
        objection="price", concern_turn_id=concern, resolution_turn_id=resolution)
    say("customer", "It's too expensive.")
    reopened = store.end(session.session_id).state
    assert reopened.observed_objections == ["price"]
    assert reopened.resolved_concerns == []


def test_state_ignores_ambiguous_or_unattributed_confirmations():
    store = SessionStore()
    session = store.create(CreateSession(product={"name": "Demo"}))
    for speaker, text in [
        ("salesperson", "My goal is to close today."),
        ("customer", "Price is no longer a concern."),
        ("customer", "Is it recorded? Can we download it?"),
        ("salesperson", "Yes."),
        ("customer", "That answers my question."),
    ]:
        store.add_turn(session.session_id, TurnInput(speaker=speaker, text=text))
    state = store.read(session.session_id).state
    assert state.goal_turn_ids == state.answered_questions == state.resolved_concerns == []


def test_delete_removes_the_session_from_memory():
    store = SessionStore()
    gone = store.create(CreateSession(product={"name": "Withdrawn"})).session_id
    kept = store.create(CreateSession(product={"name": "Kept"})).session_id
    store.add_turn(gone, TurnInput(speaker="customer", text="Please delete this call."))
    store.delete(gone)
    with pytest.raises(MissingSession):
        store.read(gone)
    with pytest.raises(MissingSession):
        store.delete(gone)
    assert store.read(kept).product.name == "Kept"


def test_retention_removes_only_ended_sessions_past_the_period_from_memory():
    store = SessionStore(retention=timedelta(days=7))
    ended = store.create(CreateSession(product={"name": "Ended"})).session_id
    active = store.create(CreateSession(product={"name": "Active"})).session_id
    ended_at = store.end(ended).ended_at
    assert store.purge_expired(ended_at + timedelta(days=7)) == []
    assert store.purge_expired(ended_at + timedelta(days=7, seconds=1)) == [ended]
    with pytest.raises(MissingSession):
        store.read(ended)
    assert store.read(active).status == "active"
    assert SessionStore().purge_expired(ended_at + timedelta(days=365)) == []  # no retention keeps everything
