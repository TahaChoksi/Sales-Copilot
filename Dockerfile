# Pitch Lens backend for Cloudflare Containers (also runs anywhere Docker does).
# Cloudflare requires linux/amd64; the Worker in deploy/cloudflare starts this image and routes to port 8080.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app

# Dependencies first, so code changes don't reinstall them.
COPY pyproject.toml README.md ./
COPY backend/app/__init__.py backend/app/__init__.py
RUN pip install ".[postgres]"

COPY backend/ backend/
COPY ml/signal_classifier/comparison_v1.json ml/signal_classifier/
COPY ml/evaluation/baseline_rules_v0_1_dataset_v1_1.json ml/evaluation/
RUN useradd --create-home --uid 10001 copilot && chown -R copilot /app
USER copilot

EXPOSE 8080
# The app is served from the source tree (not site-packages) so its UI assets and guides are found.
# --ws-max-size: refuse WebSocket messages over 1 MiB before buffering them (default 16 MiB); capture sockets
# enforce their own 64 KiB limit with a clearer close reason.
CMD ["python", "-m", "uvicorn", "app.main:app", "--app-dir", "backend", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers", "--forwarded-allow-ips", "*", "--ws-max-size", "1048576"]
