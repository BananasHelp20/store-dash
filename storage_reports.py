"""Device-scoped storage reports for the Dashboard."""

import hashlib
from datetime import datetime, timezone


class ReportError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def initialize(db):
    db.execute("""
        CREATE TABLE IF NOT EXISTS storage_reporters (
            device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
            token_hash TEXT NOT NULL UNIQUE,
            scan_other_devices INTEGER NOT NULL DEFAULT 0 CHECK (scan_other_devices IN (0, 1)),
            discover_local INTEGER NOT NULL DEFAULT 0 CHECK (discover_local IN (0, 1))
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS storage_readings (
            part_id INTEGER PRIMARY KEY REFERENCES parts(id) ON DELETE CASCADE,
            device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
            serial TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('ok','partial','unreadable','missing')),
            used_bytes INTEGER,
            capacity_bytes INTEGER,
            checked_at TEXT NOT NULL,
            measured_at TEXT,
            reporter_device_id INTEGER,
            detected_at TEXT,
            measured_status TEXT,
            power_on_hours INTEGER
        )
    """)
    reporter_columns = {row["name"] for row in db.execute("PRAGMA table_info(storage_reporters)")}
    if "scan_other_devices" not in reporter_columns:
        db.execute("ALTER TABLE storage_reporters ADD COLUMN scan_other_devices INTEGER NOT NULL DEFAULT 0")
    if "discover_local" not in reporter_columns:
        db.execute("ALTER TABLE storage_reporters ADD COLUMN discover_local INTEGER NOT NULL DEFAULT 0")
    columns = {row["name"] for row in db.execute("PRAGMA table_info(storage_readings)")}
    if "power_on_hours" not in columns:
        db.execute("ALTER TABLE storage_readings ADD COLUMN power_on_hours INTEGER")
    if "measured_at" not in columns:
        db.execute("ALTER TABLE storage_readings ADD COLUMN measured_at TEXT")
        db.execute("UPDATE storage_readings SET measured_at=checked_at WHERE used_bytes IS NOT NULL")
    if "reporter_device_id" not in columns:
        db.execute("ALTER TABLE storage_readings ADD COLUMN reporter_device_id INTEGER")
        db.execute("UPDATE storage_readings SET reporter_device_id=device_id")
    if "detected_at" not in columns:
        db.execute("ALTER TABLE storage_readings ADD COLUMN detected_at TEXT")
        db.execute("""
            UPDATE storage_readings
            SET detected_at=CASE WHEN status='missing' THEN measured_at ELSE checked_at END
        """)
    if "measured_status" not in columns:
        db.execute("ALTER TABLE storage_readings ADD COLUMN measured_status TEXT")
        db.execute("""
            UPDATE storage_readings SET measured_status=CASE WHEN status='partial' THEN 'partial' ELSE 'ok' END
            WHERE used_bytes IS NOT NULL
        """)


def report_scope(db, token):
    if not token or len(token) != 43 or not token.isascii():
        raise ReportError(401, "A device token is required.")
    digest = hashlib.sha256(token.encode()).hexdigest()
    reporter = db.execute(
        "SELECT device_id, scan_other_devices, discover_local FROM storage_reporters WHERE token_hash = ?", (digest,)
    ).fetchone()
    if reporter is None:
        raise ReportError(401, "Invalid device token.")
    source = reporter["device_id"]
    drives = db.execute("""
        SELECT p.id, p.serial, p.device_id, r.reporter_device_id, r.status
        FROM parts p LEFT JOIN storage_readings r
            ON r.part_id=p.id AND r.device_id=p.device_id AND r.serial=p.serial
        WHERE p.type IN ('SSD','HDD') AND (p.device_id = ? OR ?)
        ORDER BY p.id
    """, (source, reporter["scan_other_devices"]))
    return source, bool(reporter["scan_other_devices"]), {row["id"]: row for row in drives}, bool(reporter["discover_local"])


def describe_drives(scope):
    source, scan_other, expected, discover_local = scope
    drives = []
    for row in expected.values():
        drive = {"id": row["id"], "serial": row["serial"]}
        if scan_other:
            drive["assigned"] = row["device_id"] == source
            drive["previously_here"] = row["reporter_device_id"] == source and row["status"] != "missing"
        drives.append(drive)
    return {"drives": drives, "can_discover": scan_other or discover_local}


def save_report(db, scope, payload, add_drive=None):
    source, scan_other, expected, discover_local = scope
    expected = expected.copy()
    rows = payload.get("drives")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ReportError(422, "Send a list of drive readings.")
    discoveries = payload.get("discovered", [])
    if not isinstance(discoveries, list) or not all(isinstance(info, dict) for info in discoveries):
        raise ReportError(422, "Invalid discovered drive records.")
    if discoveries and (not (scan_other or discover_local) or add_drive is None):
        raise ReportError(403, "This device cannot add discovered drives.")
    required = {row["id"] for row in expected.values() if row["device_id"] == source}
    added = 0
    rows = rows.copy()
    for info in discoveries:
        reading = info.get("reading")
        if not isinstance(reading, dict) or reading.get("status") not in ("ok", "partial", "unreadable"):
            raise ReportError(422, "A new drive requires a detection result.")
        new = add_drive(db, info, source if discover_local and not scan_other else None)
        if new is None:
            continue
        part_id, device_id, serial = new
        expected[part_id] = {"id": part_id, "serial": serial, "device_id": device_id,
                             "reporter_device_id": None, "status": None}
        rows.append(reading | {"id": part_id, "serial": serial})
        added += 1
    checked_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    readings = []
    seen = set()
    for row in rows:
        part_id, serial, status, used, capacity = (row.get(key) for key in
            ("id", "serial", "status", "used_bytes", "capacity_bytes"))
        hours = row.get("power_on_hours")
        current = expected.get(part_id) if type(part_id) is int else None
        if current is None or current["serial"] != serial or part_id in seen:
            raise ReportError(409, "Device inventory changed. Fetch its drives again.")
        if status not in ("ok", "partial", "unreadable", "missing"):
            raise ReportError(422, "Invalid drive status.")
        if status in ("ok", "partial"):
            if type(used) is not int or type(capacity) is not int or not 0 <= used <= capacity < 2**63 or capacity == 0:
                raise ReportError(422, "Invalid drive capacity or usage.")
        elif used is not None or capacity is not None:
            raise ReportError(422, "Unreadable or missing drives cannot report usage.")
        if hours is not None and (status == "missing" or type(hours) is not int or not 0 <= hours < 2**63):
            raise ReportError(422, "Invalid drive power-on hours.")
        seen.add(part_id)
        other_reporter_present = current["reporter_device_id"] not in (None, source) and current["status"] != "missing"
        if status == "missing" and (other_reporter_present or
                                     (part_id not in required and current["reporter_device_id"] != source)):
            continue
        measured_at = checked_at if used is not None else None
        detected_at = checked_at if status != "missing" else None
        measured_status = status if used is not None else None
        readings.append((part_id, serial, status, used, capacity, checked_at, measured_at, source,
                         detected_at, measured_status, hours, part_id))
    if not required <= seen:
        raise ReportError(409, "Device inventory changed. Fetch its drives again.")
    db.executemany("""
        INSERT INTO storage_readings (device_id, part_id, serial, status, used_bytes, capacity_bytes, checked_at, measured_at, reporter_device_id,
                                      detected_at, measured_status, power_on_hours)
        SELECT device_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM parts WHERE id = ?
        ON CONFLICT(part_id) DO UPDATE SET device_id=excluded.device_id, serial=excluded.serial, status=excluded.status,
            checked_at=excluded.checked_at, reporter_device_id=excluded.reporter_device_id,
            power_on_hours=COALESCE(excluded.power_on_hours,
                CASE WHEN excluded.serial=storage_readings.serial THEN storage_readings.power_on_hours END),
            used_bytes=COALESCE(excluded.used_bytes,
                CASE WHEN excluded.serial=storage_readings.serial AND excluded.device_id=storage_readings.device_id
                     THEN storage_readings.used_bytes END),
            capacity_bytes=COALESCE(excluded.capacity_bytes,
                CASE WHEN excluded.serial=storage_readings.serial AND excluded.device_id=storage_readings.device_id
                     THEN storage_readings.capacity_bytes END),
            measured_at=COALESCE(excluded.measured_at,
                CASE WHEN excluded.serial=storage_readings.serial AND excluded.device_id=storage_readings.device_id
                     THEN storage_readings.measured_at END),
            detected_at=COALESCE(excluded.detected_at,
                CASE WHEN excluded.serial=storage_readings.serial AND excluded.device_id=storage_readings.device_id
                     THEN storage_readings.detected_at END),
            measured_status=COALESCE(excluded.measured_status,
                CASE WHEN excluded.serial=storage_readings.serial AND excluded.device_id=storage_readings.device_id
                     THEN storage_readings.measured_status END)
    """, readings)
    return {"checked_at": checked_at, "accepted": len(readings), "discovered": added}


def inventory_readings(db):
    return {r["part_id"]: {k: r[k] for k in ("status", "used_bytes", "capacity_bytes", "checked_at", "measured_at",
                                            "detected_at", "measured_status", "power_on_hours")}
            for r in db.execute("SELECT r.* FROM storage_readings r JOIN parts p ON p.id=r.part_id AND p.serial=r.serial AND p.device_id=r.device_id")}
