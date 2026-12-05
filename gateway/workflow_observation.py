"""Local, bounded metadata journal for the desktop workflow observer."""
from __future__ import annotations

from contextlib import closing
import logging
from pathlib import Path
import sqlite3
import time

from hermes_constants import get_default_hermes_root, profile_name_for_home

logger = logging.getLogger(__name__)
_LIFECYCLE = {
    "subagent.spawn_requested": "queued", "subagent.start": "running",
    "subagent.complete": "completed",
}
_LIMIT = 2400
_SCHEMA = """CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    session TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL
)"""


def _paths(home):
    root = get_default_hermes_root(home=home)
    return root / "workflow-observation.enabled", root / "workflow-observation.sqlite"


def set_recording(home, enabled):
    marker, _ = _paths(home)
    if enabled:
        marker.touch()
    else:
        marker.unlink(missing_ok=True)


def _record(home, token, kind, source, target, session, label, status):
    try:
        marker, path = _paths(home)
        if not marker.is_file():
            return
        with closing(sqlite3.connect(path, timeout=0.1)) as db, db:
            db.execute(_SCHEMA)
            cursor = db.execute(
                "INSERT OR IGNORE INTO events(token,at,kind,source,target,session,label,status) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (token, time.time_ns() // 1_000_000, kind, source, target, session, label[:140], status),
            )
            if cursor.rowcount and cursor.lastrowid % 32 == 0:
                db.execute("DELETE FROM events WHERE seq <= ?", (cursor.lastrowid - _LIMIT,))
    except (OSError, sqlite3.Error):
        logger.debug("Workflow metadata capture failed", exc_info=True)


def _resource(tool):
    for prefix, title in (
        ("mdvault_", "MDVault"), ("memory", "Hermes memory"), ("google_gmail_", "Gmail"),
        ("google_calendar_", "Google Calendar"), ("web_", "Web"),
        ("read_file", "Workspace files"), ("write_file", "Workspace files"),
        ("mcp_", "MCP"),
    ):
        if tool.startswith(prefix):
            return title
    return ""


def observe_execution(home, session, generation, event, payload):
    if event not in _LIFECYCLE and event not in {"subagent.tool", "tool.start", "tool.complete"}:
        return
    profile = profile_name_for_home(home)
    if not profile:
        return
    source = f"bot:{profile}"
    worker = payload.get("subagent_id")
    if event in _LIFECYCLE and worker:
        parent = payload.get("parent_id")
        source = f"worker:{session}:{parent}" if parent else source
        target = f"worker:{session}:{worker}"
        status = payload.get("status") or _LIFECYCLE[event]
        _record(home, f"{target}:{event}", "worker", source, target, session, "Delegated worker", status)
        if event == "subagent.complete" and status == "completed":
            _record(home, f"{target}:returned", "result", target, source, session, "Worker result", status)
    elif tool := str(payload.get("tool_name") or payload.get("name") or ""):
        if not (resource := _resource(tool)):
            return
        if worker:
            source = f"worker:{session}:{worker}"
        call = payload.get("tool_id") or time.time_ns()
        target = f"data:{resource}"
        completed = event == "tool.complete"
        status = ("failed" if payload.get("is_error") else "completed") if completed else "requested"
        _record(home, f"{session}:{generation}:{call}:{event}", "result" if completed else "access",
                target if completed else source, source if completed else target, session, tool, status)


def observe_delivery(home, record):
    sender = (record.get("author") or {}).get("id", "")
    target = profile_name_for_home(home)
    if not sender.startswith("bot:") or not target or not record.get("admission_id"):
        return
    recipient = f"bot:{target}"
    status = record["status"]
    key = record["delivery_id"]
    session = record["session_id"]
    _record(home, f"{key}:message", "message", sender, recipient, session,
            "Bot message", "accepted")
    if status in {"settled", "failed", "cancelled"}:
        _record(home, f"{key}:{status}", "reply" if status == "settled" and record.get("reply") else "delivery",
                recipient, sender, session, "Bot reply" if record.get("reply") else "Delivery outcome", status)


def snapshot(home, after):
    marker, path = _paths(home)
    events = []
    if path.is_file():
        with closing(sqlite3.connect(path, timeout=1)) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute(
                "SELECT seq,at,kind,source,target,session,label,status FROM events "
                "WHERE seq > ? ORDER BY seq DESC LIMIT 400", (after,),
            )
            events = [dict(row) for row in reversed(list(rows))]
    from hermes_cli.profiles import list_profile_names, read_profile_meta

    root = get_default_hermes_root(home=home)
    bots = []
    for name in list_profile_names():
        path = root if name == "default" else root / "profiles" / name
        meta = read_profile_meta(path)
        bots.append({"id": f"bot:{name}", "name": meta.get("bot_title") or meta.get("display_name") or name,
                     "description": meta.get("description", "")})
    return {"recording": marker.is_file(), "bots": bots, "events": events, "reviews": _reviews()}



def _reviews():
    """Only explicit Kanban review claims and decisions carry reviewer attribution."""
    from hermes_cli.kanban_db import kanban_db_path

    path = kanban_db_path()
    if not path.is_file():
        return []
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.2)) as db:
            rows = db.execute("""
                SELECT r.id, r.task_id, t.title, COALESCE(r.profile, ''),
                       COALESCE(r.outcome, 'reviewing'), substr(COALESCE(r.summary,''),1,1200)
                FROM task_runs r JOIN tasks t ON t.id = r.task_id
                WHERE EXISTS (
                    SELECT 1 FROM task_events e WHERE e.run_id = r.id AND e.kind = 'claimed'
                    AND json_valid(e.payload) AND json_extract(e.payload, '$.source_status') = 'review'
                )
                ORDER BY r.id DESC LIMIT 20
            """)
            return [dict(id=row[0], task=row[1], title=row[2], reviewer=row[3], outcome=row[4],
                         summary=row[5]) for row in rows]
    except sqlite3.Error:
        logger.debug("Kanban review projection unavailable", exc_info=True)
        return []
