"""T3 Code migrations on SQLite: existing providers and bindings survive, downgrades are safe."""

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


def test_reset_credit_column_is_added_and_removed_without_touching_bindings(tmp_path):
    path = tmp_path / "credits.db"
    _alembic(path, "upgrade", "0021_t3_connection_ids")
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO provider_configs (provider, label, encrypted_api_key, extra, usage_revision, source)"
            " VALUES ('codex', 'imported', 'cipher', '{}', 2, 't3_code')"
        )
        db.execute(
            "INSERT INTO t3_bindings (provider_config_id, instance_id, driver, account_key, windows)"
            " VALUES (1, 'codex', 'codex', 'e.a:b', '{\"session\": {\"used\": 40}}')"
        )
    binding = "SELECT provider_config_id, instance_id, account_key, windows FROM t3_bindings"
    with sqlite3.connect(path) as db:
        before = db.execute(binding).fetchall()
    _alembic(path, "upgrade", "0022_t3_reset_credits")
    with sqlite3.connect(path) as db:
        assert db.execute(binding).fetchall() == before
        # Existing bindings have no count until T3 Code sends one.
        assert db.execute("SELECT reset_credits FROM t3_bindings").fetchall() == [(None,)]
        db.execute("""UPDATE t3_bindings SET reset_credits = '{"available": 2}'""")
    _alembic(path, "downgrade", "0021_t3_connection_ids")
    with sqlite3.connect(path) as db:
        assert db.execute(binding).fetchall() == before
        columns = {row[1] for row in db.execute("PRAGMA table_info(t3_bindings)")}
        assert "reset_credits" not in columns
