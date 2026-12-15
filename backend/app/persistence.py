"""Durable storage for call sessions, so they survive server restarts and redeploys.

SALES_COPILOT_SESSIONS_DB chooses where sessions go:

- unset: memory only, lost when the server stops (tests and quick experiments);
- a file path: a local SQLite database (one machine, one server process);
- a postgres:// or postgresql:// URL: a Postgres database, for hosts whose disk is wiped on restart.

Each session is one row of metadata plus one row per turn, transcript segment, audio pause and coaching
result, so a live call writes only what changed rather than its whole history.
"""

from __future__ import annotations

import os
import sqlite3
from contextlib import closing
from typing import Iterable, Protocol

SETTING = "SALES_COPILOT_SESSIONS_DB"

# (session_id, kind, key, seq, data): seq keeps each kind in its original order; an update keeps the seq.
Item = tuple[str, str, str, int, str]

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS call_sessions (session_id TEXT PRIMARY KEY, data TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS call_session_items (session_id TEXT NOT NULL, kind TEXT NOT NULL, "
    "item_key TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, kind, item_key))",
)


class SessionDatabase(Protocol):
    def load(self, session_id: str) -> tuple[str, list[tuple[str, str, str]]] | None:
        """The session's metadata and its (kind, key, data) items in stored order, or None."""

    def write(self, sessions: dict[str, str], items: Iterable[Item]) -> None:
        """Upsert session metadata and items in one transaction."""

    def ping(self) -> None:
        """Raise unless the database is reachable."""


class _SqlDatabase:
    marker = "?"

    def _connection(self):
        raise NotImplementedError

    def _sql(self, statement: str) -> str:
        return statement.replace("?", self.marker)

    def load(self, session_id):
        def query(db):
            with closing(db.cursor()) as cursor:
                cursor.execute(self._sql("SELECT data FROM call_sessions WHERE session_id = ?"), (session_id,))
                row = cursor.fetchone()
                if row is None:
                    return None
                cursor.execute(self._sql("SELECT kind, item_key, data FROM call_session_items "
                                         "WHERE session_id = ? ORDER BY kind, seq"), (session_id,))
                return row[0], [tuple(item) for item in cursor.fetchall()]
        return self._run(query)

    def write(self, sessions, items):
        items = list(items)

        def upsert(db):
            with closing(db.cursor()) as cursor:
                for session_id, data in sessions.items():
                    cursor.execute(self._sql(
                        "INSERT INTO call_sessions (session_id, data) VALUES (?, ?) "
                        "ON CONFLICT (session_id) DO UPDATE SET data = excluded.data"), (session_id, data))
                for item in items:
                    cursor.execute(self._sql(
                        "INSERT INTO call_session_items (session_id, kind, item_key, seq, data) VALUES (?, ?, ?, ?, ?) "
                        "ON CONFLICT (session_id, kind, item_key) DO UPDATE SET data = excluded.data"), item)
        self._run(upsert, commit=True)

    def ping(self) -> None:
        """Raise unless the database answers a trivial query (for readiness checks)."""
        def query(db):
            with closing(db.cursor()) as cursor:
                cursor.execute("SELECT 1")
                cursor.fetchone()
        self._run(query)

    def _run(self, work, commit=False):
        db = self._connection()
        try:
            result = work(db)
            if commit:
                db.commit()
            else:
                db.rollback()  # End the read transaction so Postgres doesn't hold it open.
            return result
        except BaseException:
            db.rollback()
            raise

    def _create_tables(self, db):
        with closing(db.cursor()) as cursor:
            for statement in _SCHEMA:
                cursor.execute(statement)
        db.commit()


class SqliteDatabase(_SqlDatabase):
    def __init__(self, path: str):
        # The session store serializes all access with its lock, so one connection can serve every thread.
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._create_tables(self._db)

    def _connection(self):
        return self._db


class PostgresDatabase(_SqlDatabase):
    marker = "%s"

    def __init__(self, url: str):
        try:
            import psycopg
        except ImportError:
            raise RuntimeError(f"{SETTING} is a Postgres URL: install the postgres extra "
                               "(pip install '.[postgres]').") from None
        self._psycopg = psycopg
        self._url = url
        self._db = None
        self._create_tables(self._connection())

    def _connection(self):
        if self._db is None or self._db.closed:
            self._db = self._psycopg.connect(self._url)
        return self._db

    def _run(self, work, commit=False):
        # Hosted Postgres drops idle connections: reconnect once and retry before giving up.
        try:
            return super()._run(work, commit)
        except self._psycopg.OperationalError:
            if self._db is not None:
                self._db.close()
            self._db = None
            return super()._run(work, commit)


def configured_database() -> SessionDatabase | None:
    target = os.getenv(SETTING, "").strip()
    if not target:
        return None
    if target.startswith(("postgres://", "postgresql://")):
        return PostgresDatabase(target)
    return SqliteDatabase(os.path.expanduser(target))
