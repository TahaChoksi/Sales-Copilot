from html.parser import HTMLParser

from fastapi.testclient import TestClient

from app.main import create_app


class Assets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "script" or (tag == "link" and attrs.get("rel") == "stylesheet"):
            self.paths.append(attrs.get("src") or attrs["href"])


def test_workspace_serves_its_assets_and_saved_comparisons():
    client = TestClient(create_app())
    page = client.get("/")
    assert page.status_code == 200
    assets = Assets()
    assets.feed(page.text)
    assert len(assets.paths) == 3
    for path in assets.paths:
        assert client.get(path).status_code == 200
    assert client.get("/workspace/benchmarks").json()["training_examples"] == 42
    assert client.get("/workspace/rule-report").json()["case_count"] == 60


def test_workspace_review_validates_input_before_scoring():
    client = TestClient(create_app())
    assert client.post("/workspace/evaluate", json={"turns": [{}]}).status_code == 422


def test_workspace_scores_a_blind_review_when_ml_is_installed():
    import pytest
    pytest.importorskip("sklearn")
    client = TestClient(create_app())
    result = client.post("/workspace/evaluate", json={"turns": [{
        "speaker": "customer", "text": "Which ceramic wheel is included in tuition?",
        "buying_signal": "information_request",
    }]})
    assert result.status_code == 200
    scores = result.json()["scores"]["external_review"]
    assert scores["count"] == scores["rules-v0.2"]["correct"] == 1
    assert "tfidf_logistic" in scores


def test_coaching_page_links_to_the_captured_call_guide():
    from fastapi.testclient import TestClient
    from app.main import create_app

    client = TestClient(create_app())
    assert 'href="/workspace/captured-calls"' in client.get("/").text
    guide = client.get("/workspace/captured-calls")
    assert guide.status_code == 200 and guide.headers["cache-control"] == "no-cache"
    assert "<h1>Open a captured call</h1>" in guide.text and 'href="/workspace/voice-guide"' in guide.text
