"""Server-side transport for the native Ollama API."""
import json
import os
from dataclasses import dataclass, field
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class OllamaConfigurationError(ValueError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass(frozen=True)
class OllamaEndpoint:
    base_url: str
    cloud: bool
    api_key: str = field(repr=False)
    chat_timeout: int = 90

    @classmethod
    def configured(cls):
        base = os.getenv("SALES_COPILOT_OLLAMA_BASE_URL", "http://127.0.0.1:11434").strip().rstrip("/")
        try:
            url = urlsplit(base)
            valid = (url.scheme in {"https", "http"} and url.hostname and url.username is None
                     and url.password is None and not url.query and not url.fragment)
            # Accessing port also validates its range.
            _ = url.port
        except ValueError:
            valid = False
        if not valid:
            raise OllamaConfigurationError("Set SALES_COPILOT_OLLAMA_BASE_URL to an Ollama HTTP(S) server or its /api base.")
        key = os.getenv("OLLAMA_API_KEY", "").strip()
        cloud = url.hostname == "ollama.com"
        if cloud and not key:
            raise OllamaConfigurationError("Set OLLAMA_API_KEY on the backend for Ollama Cloud.")
        if (key or cloud) and url.scheme != "https" and url.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise OllamaConfigurationError("Use HTTPS for authenticated remote Ollama requests.")
        return cls(base if url.path.endswith("/api") else base + "/api", cloud, key)

    def request(self, resource: str, payload: dict | None = None, timeout: int = 90):
        headers = {"Accept": "application/json"}
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload).encode()
        if self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        request = Request(self.base_url + "/" + resource, data=body, headers=headers)
        try:
            with build_opener(NoRedirect()).open(request, timeout=timeout) as response:
                return json.load(response)
        except HTTPError as exc:
            if exc.code in (401, 403):
                raise OllamaConfigurationError("Ollama denied access. Check the backend API key and model access.") from None
            raise
