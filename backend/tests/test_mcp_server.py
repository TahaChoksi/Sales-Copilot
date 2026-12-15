import asyncio
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx

import pytest
from fastapi.testclient import TestClient

mcp = pytest.importorskip("mcp")
from mcp import Client, StdioServerParameters  # noqa: E402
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


def test_validation_errors_and_non_json_answers_are_readable_tool_errors():
    def handler(request):
        if request.url.path.endswith("/turns"):
            return httpx.Response(422, json={"detail": [{"loc": ["body", "text"], "msg": "String too long"}]})
        return httpx.Response(302, headers={"Location": "https://team.cloudflareaccess.com/login"}, text="<html>")
    server = build_server(httpx.Client(transport=httpx.MockTransport(handler), base_url="http://backend"))
    with pytest.raises(ToolError, match="422: String too long"):
        asyncio.run(server.call_tool("log_turn", {"session_id": "s", "speaker": "customer", "text": "Hi"}))
    with pytest.raises(ToolError, match="did not answer with JSON"):
        asyncio.run(server.call_tool("get_call", {"session_id": "s"}))


@pytest.fixture
def backend(tmp_path):
    """A real backend process with its own SQLite session store and knowledge folder."""
    knowledge = tmp_path / "knowledge"
    knowledge.mkdir()
    (knowledge / "faq.md").write_text("# Support\n- Support answers every ticket within four hours.\n")
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = {k: v for k, v in os.environ.items() if not k.startswith(("SALES_COPILOT_", "ANTHROPIC_"))}
    env |= {"SALES_COPILOT_SESSIONS_DB": str(tmp_path / "sessions.db"), "SALES_COPILOT_KNOWLEDGE_DIR": str(knowledge)}
    process = subprocess.Popen([sys.executable, "-m", "uvicorn", "app.main:app", "--port", str(port),
                                "--log-level", "warning"], env=env, cwd=Path(__file__).parents[1])
    url = f"http://127.0.0.1:{port}"
    try:
        for _ in range(100):
            try:
                if httpx.get(f"{url}/health").status_code == 200:
                    break
            except httpx.HTTPError:
                pass
            assert process.poll() is None, "the backend exited during startup"
            time.sleep(0.1)
        else:
            pytest.fail("the backend did not start")
        yield url, tmp_path / "sessions.db"
    finally:
        process.terminate()
        process.wait(timeout=10)


def test_a_real_mcp_client_drives_the_server_over_stdio(backend):
    """python -m app.mcp_server as Claude Desktop launches it: a subprocess spoken to over stdin and stdout."""
    url, database = backend
    params = StdioServerParameters(command=sys.executable, args=["-m", "app.mcp_server"],
                                   env={"PITCH_LENS_URL": url}, cwd=Path(__file__).parents[1])

    async def session():
        async with Client(params, read_timeout_seconds=30) as client:
            tools = {t.name: t for t in (await client.list_tools()).tools}

            async def call(name, **arguments):
                result = await client.call_tool(name, arguments)
                assert not result.is_error, result.content
                return result.structured_content

            started = await call("start_call", product_name="Roomwise")
            turn = await call("log_turn", session_id=started["session_id"], speaker="customer",
                              text="It's too expensive. How fast does support answer?")
            hits = await call("search_product_knowledge", query="support ticket answers")
            ended = await call("end_call", session_id=started["session_id"])
            update = await call("crm_update", session_id=started["session_id"])
            missing = await client.call_tool("get_call", {"session_id": "missing"})
            return tools, started, turn, hits, ended, update, missing

    tools, started, turn, hits, ended, update, missing = asyncio.run(session())
    assert set(tools) >= {"start_call", "log_turn", "search_product_knowledge", "end_call", "crm_update"}
    assert tools["search_product_knowledge"].annotations.read_only_hint
    assert started["status"] == "active" and turn["objections"] == ["price"]
    assert hits["results"][0] == {"passage_id": "faq.md#1", "source": "faq.md", "section": "Support",
                                  "text": "Support answers every ticket within four hours.",
                                  "score": hits["results"][0]["score"]}
    assert ended == {"status": "ended", "total_turns": 1}
    assert update["record"]["objections"][0]["quote"] == "It's too expensive. How fast does support answer?"
    assert update["delivery"] == {"status": "preview"}
    assert missing.is_error and "404" in missing.content[0].text
    # The call went through the backend's own store, not the MCP process.
    assert database.stat().st_size > 0
