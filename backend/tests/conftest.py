import pytest


@pytest.fixture(autouse=True)
def no_ambient_model_credentials(monkeypatch):
    """Tests choose their coaching providers explicitly; never pick up a developer's real model settings."""
    for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "SALES_COPILOT_CLAUDE_MODEL",
                 "SALES_COPILOT_COACH_PROVIDERS", "ANTHROPIC_PROFILE",
                 "SALES_COPILOT_LLM_MODEL", "SALES_COPILOT_OLLAMA_BASE_URL", "OLLAMA_API_KEY",
                 "SALES_COPILOT_OLLAMA_TIMEOUT", "SALES_COPILOT_SESSIONS_DB", "SALES_COPILOT_KNOWLEDGE_DIR",
                 "SALES_COPILOT_CRM_WEBHOOK", "SALES_COPILOT_CRM_WEBHOOK_TOKEN"):
        monkeypatch.delenv(name, raising=False)
