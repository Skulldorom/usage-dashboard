"""Migration 0020 on SQLite: existing providers survive, a downgrade is safe."""

import os
import sqlite3
import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]


def _alembic(database: Path, *args: str) -> None:
    env = {**os.environ, "DATABASE_URL": f"sqlite+aiosqlite:///{database}"}
    result = subprocess.run(
        [sys.executable, "-m", "alembic", *args], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=60
    )
    assert result.returncode == 0, result.stderr[-2000:]


def test_upgrade_keeps_providers_direct_and_downgrade_stops_imported_ones(tmp_path):
    path = tmp_path / "migration.db"
    _alembic(path, "upgrade", "0019")
    with sqlite3.connect(path) as db:
        for label in ("direct", "imported"):
            db.execute(
                "INSERT INTO provider_configs (provider, label, encrypted_api_key, extra, usage_revision)"
                " VALUES ('codex', ?, 'cipher', '{}', 3)",
                (label,),
            )
    _alembic(path, "upgrade", "0020")
    query = "SELECT label, is_enabled, usage_revision FROM provider_configs ORDER BY label"
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT DISTINCT source FROM provider_configs").fetchall() == [("direct",)]
        assert db.execute(query).fetchall() == [("direct", 1, 3), ("imported", 1, 3)]
        db.execute("UPDATE provider_configs SET source = 't3_code' WHERE label = 'imported'")
    _alembic(path, "downgrade", "0019")
    with sqlite3.connect(path) as db:
        assert db.execute(query).fetchall() == [("direct", 1, 3), ("imported", 0, 4)]
