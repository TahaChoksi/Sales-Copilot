"""Derive evidence-linked session state from confirmed turns in arrival order."""

import re

from app.schemas import AnsweredQuestion, ConversationState, Objection, ProcessedTurn, ResolvedConcern, Speaker


_GOAL = re.compile(r"(?:my|our) goal is to [^.!?]+[.!]?", re.I)
_CONCERN_NAMES = {
    "price": Objection.PRICE,
    "cost": Objection.PRICE,
    "time": Objection.TIME,
    "time commitment": Objection.TIME,
    "trust": Objection.TRUST,
    "product fit": Objection.PRODUCT_FIT,
    "cancellation": Objection.CANCELLATION,
    "refund": Objection.CANCELLATION,
}
_RESOLUTION = re.compile(r"(?:the )?(.+?) is no longer (?:a concern|an issue)[.!]?", re.I)


def conversation_state(turns: list[ProcessedTurn]) -> ConversationState:
    state = ConversationState()
    latest_concerns: dict[Objection, str] = {}
    resolved: dict[Objection, ResolvedConcern] = {}
    for index, turn in enumerate(turns):
        if turn.speaker == Speaker.SALESPERSON:
            state.last_salesperson_message = turn.text
            continue

        state.last_customer_message = turn.text
        state.last_customer_signal = turn.analysis.buying_signal
        text = turn.text.casefold()
        if _GOAL.fullmatch(text):
            state.goal_turn_ids.append(turn.turn_id)

        if index >= 2 and text.rstrip(".!") == "that answers my question":
            question, answer = turns[index - 2:index]
            if (question.speaker == Speaker.CUSTOMER and question.text.endswith("?")
                    and question.text.count("?") == 1 and answer.speaker == Speaker.SALESPERSON):
                state.answered_questions.append(AnsweredQuestion(
                    question_turn_id=question.turn_id, answer_turn_id=answer.turn_id,
                    confirmation_turn_id=turn.turn_id,
                ))

        match = _RESOLUTION.fullmatch(text)
        topic = _CONCERN_NAMES.get(match[1]) if match else None
        for objection in turn.analysis.objections:
            if objection not in state.observed_objections:
                state.observed_objections.append(objection)
            if objection != topic:
                latest_concerns[objection] = turn.turn_id
                resolved.pop(objection, None)
        if topic in latest_concerns:
            resolved[topic] = ResolvedConcern(
                objection=topic, concern_turn_id=latest_concerns.pop(topic),
                resolution_turn_id=turn.turn_id,
            )

    state.resolved_concerns = list(resolved.values())
    return state
