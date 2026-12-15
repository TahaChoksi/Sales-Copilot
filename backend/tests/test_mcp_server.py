import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

mcp = pytest.importorskip("mcp")
from mcp.server.mcpserver.exceptions import ToolError  # noqa: E402

from app import model_coaching  # noqa: E402
from app.main import create_app  # noqa: E402
from app.mcp_server import build_server  # noqa: E402

EXAMPLES = Path(__file__).parents[1] / "examples" / "knowledge"


@pytest.fixture
def server(monkeypatch):
    monkeypatch.setenv("SALES_COPILOT_KNOWLEDGE_DIR", str(EXAMPLES))
    # The FastAPI test client is an httpx client, so the MCP server talks to a real app without a network.
    return build_server(TestClient(create_app()))


def call(server, name, **arguments):
    result = asyncio.run(server.call_tool(name, arguments))
    assert not result.is_error, result.content
    return result.structured_content


def test_tools_are_listed_with_safety_hints(server):
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert set(tools) == {"start_call", "log_turn", "get_call", "coach_turn", "search_product_knowledge",
                          "end_call", "crm_update"}
    assert tools["get_call"].annotations.read_only_hint
    assert not tools["end_call"].annotations.read_only_hint
    assert tools["crm_update"].annotations.open_world_hint


def test_an_agent_runs_a_call_from_start_to_crm_update(server, monkeypatch):
    session = call(server, "start_call", product_name="Roomwise",
                   product_facts=["Trials last 14 days and need no card."])["session_id"]
    call(server, "log_turn", session_id=session, speaker="salesperson", text="What prompted the call?")
    turn = call(server, "log_turn", session_id=session, speaker="customer",
                text="It's too expensive, and does it work with Outlook?")
    assert turn["objections"] == ["price"]

    monkeypatch.setenv("SALES_COPILOT_LLM_MODEL", "fixture")
    monkeypatch.setattr(model_coaching, "generate", lambda *_: model_coaching.Advice(
        findings=[{"kind": "concern", "observation": "Price is the blocker.", "turn_id": turn["turn_id"],
                   "quote": "It's too expensive"}],
        suggested_reply="Bookings made in Outlook appear on the room display within ten seconds. What budget works?"))
    coaching = call(server, "coach_turn", session_id=session, turn_id=turn["turn_id"])
    assert coaching["reply_check"] == {"status": "ok"}
    assert coaching["knowledge_used"][0]["source"] == "integrations.md"

    hits = call(server, "search_product_knowledge", query="annual billing discount")["results"]
    assert hits[0]["source"] == "pricing.md"
    assert [t["speaker"] for t in call(server, "get_call", session_id=session)["turns"]] == ["salesperson", "customer"]

    assert call(server, "end_call", session_id=session) == {"status": "ended", "total_turns": 2}
    update = call(server, "crm_update", session_id=session, send=True)
    assert update["record"]["objections"][0]["objection"] == "price"
    assert update["delivery"]["status"] == "not_configured"


def test_backend_errors_reach_the_agent_as_tool_errors(server):
    with pytest.raises(ToolError, match="404: Session not found"):
        asyncio.run(server.call_tool("get_call", {"session_id": "missing"}))
