#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  echo 'Create .venv and install the project first. See backend/README.md.' >&2
  exit 1
fi
# Keep calls across restarts in a local SQLite file unless SALES_COPILOT_SESSIONS_DB says otherwise.
mkdir -p .sessions
export SALES_COPILOT_SESSIONS_DB="${SALES_COPILOT_SESSIONS_DB:-.sessions/sessions.sqlite}"
exec .venv/bin/python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000
