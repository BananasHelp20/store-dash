"""Loopback HTTP service for the dashboard's private device inventory."""

import json
import os
import re
import sqlite3
from contextlib import closing
from decimal import Decimal
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import operations
import storage_reports
import hardware


DATABASE = Path(os.environ.get("DASHBOARD_DB", "inventory.sqlite3"))
ORIGIN = os.environ.get("DASHBOARD_ORIGIN", "http://127.0.0.1:8185")
APFS_SERIALS = frozenset(serial.strip().upper() for serial in os.environ.get("STORE_DASH_APFS_SERIALS", "").split(",") if serial.strip())
PUBLIC = Path(__file__).with_name("public")
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/todo": ("todo.html", "text/html; charset=utf-8"),
    "/todo/": ("todo.html", "text/html; charset=utf-8"),
    "/todo.js": ("todo.js", "text/javascript; charset=utf-8"),
    "/instructor": ("instructor.html", "text/html; charset=utf-8"),
    "/instructor/": ("instructor.html", "text/html; charset=utf-8"),
    "/instructor.js": ("instructor.js", "text/javascript; charset=utf-8"),
    "/backup": ("backup.html", "text/html; charset=utf-8"),
    "/backup/": ("backup.html", "text/html; charset=utf-8"),
    "/health": ("health.html", "text/html; charset=utf-8"),
    "/health/": ("health.html", "text/html; charset=utf-8"),
    "/navigation.js": ("navigation.js", "text/javascript; charset=utf-8"),
    "/operations.js": ("operations.js", "text/javascript; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/favicon.ico": ("favicon.ico", "image/x-icon"),
    "/disk-icon.png": ("disk-icon.png", "image/png"),
    "/muscleon-background.webp": ("muscleon-background.webp", "image/webp"),
}
ASSET_CACHE_VERSIONS = {
    "/navigation.js": "v=2",
    "/muscleon-background.webp": "v=2",
    "/disk-icon.png": "v=1",
    "/favicon.ico": "v=1",
}
DEVICES = re.compile(r"/api/devices(?:/([1-9][0-9]{0,17}))?")
PARTS = re.compile(r"/api/devices/([1-9][0-9]{0,17})/parts(?:/([1-9][0-9]{0,17})(/move)?)?")
MONITORS = re.compile(r"/api/devices/([1-9][0-9]{0,17})/monitors(?:/([1-9][0-9]{0,17})(/move)?)?")
TODOS = re.compile(r"/api/todos(?:/([1-9][0-9]{0,17}))?")
INSTRUCTOR_LISTS = re.compile(r"/api/instructor/lists(?:/([1-9][0-9]{0,17}))?")
INSTRUCTOR_ITEMS = re.compile(r"/api/instructor/lists/([1-9][0-9]{0,17})/items(?:/([1-9][0-9]{0,17}))?")
DRIVE_TYPES = {"HDD", "SSD"}
DRIVE_HEALTH = {"", "good", "caution", "bad"}
DRIVE_COLUMNS = {
    "manufacturer": "TEXT NOT NULL DEFAULT ''",
    "interface": "TEXT NOT NULL DEFAULT ''",
    "usage": "TEXT NOT NULL DEFAULT ''",
    "operating_system": "TEXT NOT NULL DEFAULT ''",
    "health": "TEXT NOT NULL DEFAULT '' CHECK (health IN ('', 'good', 'caution', 'bad'))",
}


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def connect():
    db = sqlite3.connect(DATABASE)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def initialize():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect()) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                model TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS parts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
                type TEXT NOT NULL CHECK (type IN ('HDD', 'SSD')),
                name TEXT NOT NULL,
                model TEXT NOT NULL,
                serial TEXT NOT NULL,
                capacity_mb INTEGER NOT NULL CHECK (capacity_mb > 0)
            );
            CREATE INDEX IF NOT EXISTS parts_device ON parts(device_id);
            CREATE TABLE IF NOT EXISTS device_hardware_profiles (
                device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
                specifications TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS todos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
                parent_id INTEGER REFERENCES todos(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS instructor_lists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS instructor_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                list_id INTEGER NOT NULL REFERENCES instructor_lists(id) ON DELETE CASCADE,
                parent_id INTEGER,
                text TEXT NOT NULL,
                done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
                UNIQUE (list_id, id),
                FOREIGN KEY (list_id, parent_id) REFERENCES instructor_items(list_id, id) ON DELETE CASCADE
            );
        """)
        db.execute("BEGIN IMMEDIATE")
        storage_reports.initialize(db)
        hardware.initialize(db)
        todo_columns = {row["name"] for row in db.execute("PRAGMA table_info(todos)")}
        if "parent_id" not in todo_columns:
            db.execute("ALTER TABLE todos ADD COLUMN parent_id INTEGER REFERENCES todos(id) ON DELETE CASCADE")
        db.execute("CREATE INDEX IF NOT EXISTS todos_parent ON todos(parent_id)")
        device_columns = {row["name"] for row in db.execute("PRAGMA table_info(devices)")}
        if "is_tray" not in device_columns:
            db.execute("ALTER TABLE devices ADD COLUMN is_tray INTEGER NOT NULL DEFAULT 0 CHECK (is_tray IN (0, 1))")
        db.execute("CREATE UNIQUE INDEX IF NOT EXISTS devices_one_tray ON devices(is_tray) WHERE is_tray = 1")
        db.execute(
            "INSERT INTO devices (name, model, is_tray) "
            "SELECT 'Tray', 'Unassigned hardware', 1 WHERE NOT EXISTS (SELECT 1 FROM devices WHERE is_tray = 1)"
        )
        columns = {row["name"] for row in db.execute("PRAGMA table_info(parts)")}
        for name, definition in DRIVE_COLUMNS.items():
            if name not in columns:
                db.execute(f"ALTER TABLE parts ADD COLUMN {name} {definition}")
        if "detected_once" not in columns:
            db.execute("ALTER TABLE parts ADD COLUMN detected_once INTEGER NOT NULL DEFAULT 0")
        if "sort_order" not in columns:
            db.execute("ALTER TABLE parts ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
            db.execute("""
                WITH ordered AS (
                    SELECT id, ROW_NUMBER() OVER (
                        PARTITION BY device_id
                        ORDER BY operating_system = '', operating_system COLLATE NOCASE,
                                 type, name COLLATE NOCASE, id
                    ) AS position
                    FROM parts
                )
                UPDATE parts SET sort_order = (SELECT position FROM ordered WHERE ordered.id = parts.id)
            """)


def inventory(db):
    readings = storage_reports.inventory_readings(db)
    devices = {
        row["id"]: dict(row) | {"parts": [], "components": []}
        for row in db.execute("SELECT id, name, model, is_tray FROM devices ORDER BY is_tray, name COLLATE NOCASE, id")
    }
    for row in db.execute(
        "SELECT id, device_id, type, name, model, serial, capacity_mb, manufacturer, interface, usage, operating_system, health, detected_once "
        "FROM parts WHERE type IN ('HDD', 'SSD') ORDER BY device_id, sort_order, id"
    ):
        part = dict(row)
        part["contains_apfs"] = part["serial"].strip().upper() in APFS_SERIALS
        part["reading"] = readings.get(part["id"])
        devices[part.pop("device_id")]["parts"].append(part)
    for row in db.execute("SELECT device_id, specifications FROM device_hardware_profiles"):
        devices[row["device_id"]]["hardware"] = json.loads(row["specifications"])
    hardware.inventory(db, devices)
    return {"devices": list(devices.values())}


def required_text(fields, key, label):
    return single_line(fields.get(key), label)


def single_line(value, label, *, optional=False):
    minimum = 0 if optional else 1
    if not isinstance(value, str) or not minimum <= len(value.strip()) <= 160:
        raise RequestError(422, f"{label} must contain {minimum} to 160 characters.")
    value = value.strip()
    if any(ord(character) < 32 or ord(character) == 127 or 0xD800 <= ord(character) <= 0xDFFF for character in value):
        raise RequestError(422, f"{label} must be a single line of text.")
    return value


def part_fields(fields, existing=None):
    name = required_text(fields, "name", "Name")
    model = required_text(fields, "model", "Model")
    serial = required_text(fields, "serial", "Serial number")
    kind, unit, value = (fields.get(key) for key in ("type", "unit", "capacity"))
    if not isinstance(kind, str) or kind not in DRIVE_TYPES:
        raise RequestError(422, "Choose HDD or SSD.")
    if unit not in ("GB", "TB") or not isinstance(value, str) or not re.fullmatch(
        r"[0-9]{1,9}(?:\.[0-9]{1,6})?", value
    ):
        raise RequestError(422, "Enter a capacity in GB or TB.")
    capacity = Decimal(value) * (1_000_000 if unit == "TB" else 1_000)
    if not 0 < capacity <= 1_000_000_000_000 or capacity != capacity.to_integral_value():
        raise RequestError(422, "Enter a capacity between 1 MB and 1,000,000 TB, in whole MB.")
    def value_for(key):
        return fields.get(key, existing[key] if existing is not None else "")

    health = value_for("health")
    if not isinstance(health, str) or health not in DRIVE_HEALTH:
        raise RequestError(422, "Choose Good, Caution, or Bad for drive health.")
    return (
        kind, name, model, serial, int(capacity),
        single_line(value_for("manufacturer"), "Manufacturer", optional=True),
        single_line(value_for("interface"), "Schnittstelle", optional=True),
        single_line(value_for("usage"), "Usage", optional=True),
        single_line(value_for("operating_system"), "Operating system", optional=True),
        health,
    )


def change_device(db, method, device_id, fields):
    if device_id is not None and db.execute("SELECT is_tray FROM devices WHERE id = ?", (device_id,)).fetchone()[0]:
        raise RequestError(409, "The hardware Tray cannot be renamed or deleted.")
    if method == "DELETE":
        if db.execute("SELECT COUNT(*) FROM devices WHERE is_tray = 0").fetchone()[0] == 1:
            raise RequestError(409, "Keep at least one device in the Storage Monitor.")
        db.execute("DELETE FROM devices WHERE id = ?", (device_id,))
        return device_id
    values = (required_text(fields, "name", "Name"), required_text(fields, "model", "Model"))
    if method == "POST":
        return db.execute("INSERT INTO devices (name, model) VALUES (?, ?)", values).lastrowid
    db.execute("UPDATE devices SET name = ?, model = ? WHERE id = ?", (*values, device_id))
    return device_id


def change_part(db, method, device_id, part_id, fields):
    if method == "DELETE":
        db.execute("DELETE FROM parts WHERE id = ? AND device_id = ?", (part_id, device_id))
        return part_id
    existing = None if part_id is None else db.execute(
        "SELECT manufacturer, interface, usage, operating_system, health FROM parts WHERE id = ? AND device_id = ?",
        (part_id, device_id),
    ).fetchone()
    values = part_fields(fields, existing)
    if method == "POST":
        position = db.execute(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM parts WHERE device_id = ?", (device_id,)
        ).fetchone()[0]
        return db.execute(
            "INSERT INTO parts (type, name, model, serial, capacity_mb, manufacturer, interface, usage, operating_system, health, device_id, sort_order) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (*values, device_id, position)
        ).lastrowid
    db.execute(
        "UPDATE parts SET type = ?, name = ?, model = ?, serial = ?, capacity_mb = ?, "
        "manufacturer = ?, interface = ?, usage = ?, operating_system = ?, health = ? WHERE id = ? AND device_id = ?", (*values, part_id, device_id)
    )
    return part_id


def create_discovered_drive(db, info, device_id=None):
    serial = required_text(info, "serial", "Serial number")
    if db.execute("SELECT 1 FROM parts WHERE trim(serial) = ? COLLATE NOCASE", (serial,)).fetchone():
        return None
    size = info.get("capacity_bytes")
    if type(size) is not int or not 1_000_000 <= size < 2**63:
        raise RequestError(422, "Invalid detected drive capacity.")
    megabytes = (size + 500_000) // 1_000_000
    whole, fraction = divmod(megabytes, 1000)
    fields = {
        "type": info.get("type"),
        "name": info.get("name"),
        "model": info.get("model"),
        "serial": serial,
        "capacity": f"{whole}.{fraction:03d}",
        "unit": "GB",
        "manufacturer": info.get("manufacturer", ""),
        "interface": info.get("interface", ""),
        "health": info.get("health", ""),
    }
    if device_id is None:
        device_id = db.execute("SELECT id FROM devices WHERE is_tray=1").fetchone()["id"]
    else:
        fields["operating_system"] = info.get("operating_system", "")
    part_id = change_part(db, "POST", device_id, None, fields)
    db.execute("UPDATE parts SET detected_once=1 WHERE id=?", (part_id,))
    return part_id, device_id, serial


def move_part(db, part_id, fields, monitor=False):
    destination = fields.get("device_id")
    anchor = fields.get("anchor_id")
    after = fields.get("after", False)
    if type(destination) is not int or not 1 <= destination < 10**18:
        raise RequestError(422, "Choose a destination device.")
    if type(after) is not bool or (anchor is not None and (type(anchor) is not int or not 1 <= anchor < 10**18)):
        raise RequestError(422, "Choose a valid position.")
    if not db.execute("SELECT 1 FROM devices WHERE id = ?", (destination,)).fetchone():
        raise RequestError(404, "Destination device not found.")
    table = "components" if monitor else "parts"
    type_filter = "AND kind = 'monitor'" if monitor else ""
    rows = db.execute(
        f"SELECT id FROM {table} WHERE device_id = ? AND id != ? {type_filter} ORDER BY sort_order, id",
        (destination, part_id),
    )
    order = [row["id"] for row in rows]
    if anchor is None:
        position = len(order)
    elif anchor in order:
        position = order.index(anchor) + int(after)
    else:
        raise RequestError(409, "That drop position is no longer available.")
    order.insert(position, int(part_id))
    db.execute(f"UPDATE {table} SET device_id = ? WHERE id = ?", (destination, part_id))
    db.executemany(f"UPDATE {table} SET sort_order = ? WHERE id = ?", enumerate(order, start=1))
    return part_id


def task_record(row):
    return dict(row) | {"done": bool(row["done"])}


def todo_list(db):
    return {"tasks": [task_record(row) for row in db.execute(
        "SELECT id, title, description, done, parent_id FROM todos ORDER BY id"
    )]}


def change_todo(db, method, task_id, fields):
    stored = None
    if task_id is not None:
        stored = db.execute("SELECT id, title, description, done, parent_id FROM todos WHERE id = ?", (task_id,)).fetchone()
        if stored is None:
            raise RequestError(404, "Task not found.")
        if method == "DELETE":
            db.execute("DELETE FROM todos WHERE id = ?", (task_id,))
            return {"id": int(task_id)}
        fields = task_record(stored) | fields

    parent_id = stored["parent_id"] if stored is not None else fields.get("parent_id")
    if stored is None and parent_id is not None:
        if type(parent_id) is not int or not 1 <= parent_id < 10**18:
            raise RequestError(422, "Choose an existing parent task.")
        parent = db.execute("SELECT parent_id FROM todos WHERE id = ?", (parent_id,)).fetchone()
        if parent is None:
            raise RequestError(404, "Parent task not found.")
        if parent["parent_id"] is not None:
            raise RequestError(422, "Add subtasks directly beneath a main task.")

    title = required_text(fields, "title", "Task title")
    description = multiline_text(fields.get("description", ""), "Description")
    done = fields.get("done", False)
    if not isinstance(done, bool):
        raise RequestError(422, "Choose whether the task is complete.")

    if stored is None:
        task_id = db.execute(
            "INSERT INTO todos (title, description, done, parent_id) VALUES (?, ?, ?, ?)",
            (title, description, done, parent_id)
        ).lastrowid
    else:
        db.execute("UPDATE todos SET title = ?, description = ?, done = ? WHERE id = ?",
                   (title, description, done, task_id))
    return {"id": int(task_id), "title": title, "description": description, "done": done, "parent_id": parent_id}


def multiline_text(value, label):
    if not isinstance(value, str) or len(value) > 1200:
        raise RequestError(422, f"{label} must be 1,200 characters or fewer.")
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    if any((ord(char) < 32 and char not in "\n\t") or ord(char) == 127
           or 0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise RequestError(422, f"{label} contains an unsupported character.")
    return value


def instructor_list(db, list_id=None):
    if list_id is None:
        return {"lists": [dict(row) for row in db.execute("SELECT id, name FROM instructor_lists ORDER BY id")]}
    row = db.execute("SELECT id, name FROM instructor_lists WHERE id = ?", (list_id,)).fetchone()
    if row is None:
        raise RequestError(404, "Instructor list not found.")
    return dict(row)


def instructor_details(db, list_id):
    result = instructor_list(db, list_id)
    if list_id is not None:
        result["items"] = [task_record(row) for row in db.execute(
            "SELECT id, parent_id, text, done FROM instructor_items WHERE list_id = ? ORDER BY id", (list_id,)
        )]
    return result


def change_instructor_list(db, method, list_id, fields):
    if list_id is not None:
        instructor_list(db, list_id)
    if method == "DELETE":
        db.execute("DELETE FROM instructor_lists WHERE id = ?", (list_id,))
        return {"id": int(list_id)}
    name = required_text(fields, "name", "List name")
    if method == "POST":
        list_id = db.execute("INSERT INTO instructor_lists (name) VALUES (?)", (name,)).lastrowid
    else:
        db.execute("UPDATE instructor_lists SET name = ? WHERE id = ?", (name, list_id))
    return {"id": int(list_id), "name": name}


def change_instructor_item(db, method, list_id, item_id, fields):
    instructor_list(db, list_id)
    parent_id = fields.get("parent_id")
    if item_id is not None:
        row = db.execute("SELECT id, parent_id, text, done FROM instructor_items WHERE list_id = ? AND id = ?",
                         (list_id, item_id)).fetchone()
        if row is None:
            raise RequestError(404, "Instructor task not found.")
        if method == "DELETE":
            db.execute("DELETE FROM instructor_items WHERE id = ?", (item_id,))
            return {"id": int(item_id)}
        parent_id = row["parent_id"]
        fields = task_record(row) | fields
    elif parent_id is not None:
        if type(parent_id) is not int or not 1 <= parent_id < 10**18:
            raise RequestError(422, "Choose an existing parent task.")
        parent = db.execute("SELECT parent_id FROM instructor_items WHERE list_id = ? AND id = ?",
                            (list_id, parent_id)).fetchone()
        if parent is None or parent["parent_id"] is not None:
            raise RequestError(422, "Add subtasks beneath a main task in this list.")
    if parent_id is None:
        text = required_text(fields, "text", "Task")
    else:
        text = multiline_text(fields.get("text"), "Subtask")
        if not text.strip():
            raise RequestError(422, "Enter a subtask.")
    done = fields.get("done", False)
    if type(done) is not bool:
        raise RequestError(422, "Choose whether the task is complete.")
    if method == "POST":
        item_id = db.execute("INSERT INTO instructor_items (list_id, parent_id, text, done) VALUES (?, ?, ?, ?)",
                             (list_id, parent_id, text, done)).lastrowid
    else:
        db.execute("UPDATE instructor_items SET text = ?, done = ? WHERE id = ?", (text, done, item_id))
    return {"id": int(item_id), "parent_id": parent_id, "text": text, "done": done}


class Dashboard(BaseHTTPRequestHandler):
    def send_content(self, status, data, content_type, cache_control="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_json(self, status, data):
        self.send_content(status, json.dumps(data).encode(), "application/json; charset=utf-8")

    def do_GET(self):
        path, _, query_string = self.path.partition("?")
        if path == "/api/storage-report":
            self.storage_report()
        elif path in ASSETS:
            name, content_type = ASSETS[path]
            cache_control = "private, max-age=604800, immutable" if ASSET_CACHE_VERSIONS.get(path) == query_string else "no-store"
            self.send_content(200, (PUBLIC / name).read_bytes(), content_type, cache_control)
        elif path == "/api/backup":
            try:
                self.send_json(200, operations.backup("status"))
            except operations.BridgeUnavailable:
                self.send_json(503, {"error": "Europa backup status is currently unavailable."})
        elif path == "/api/health":
            self.send_json(200, operations.health(refresh=query_string == "refresh=1"))
        elif path in ("/api/inventory", "/api/todos") or (instructor_match := INSTRUCTOR_LISTS.fullmatch(path)):
            try:
                with closing(connect()) as db, db:
                    db.execute("BEGIN")
                    if path == "/api/inventory":
                        result = inventory(db)
                    elif path == "/api/todos":
                        result = todo_list(db)
                    else:
                        result = instructor_details(db, instructor_match.group(1))
                self.send_json(200, result)
            except RequestError as error:
                self.send_json(error.status, {"error": str(error)})
            except sqlite3.Error:
                self.log_error("Dashboard database read failed")
                self.send_json(503, {"error": "Could not load dashboard data. Try again shortly."})
        else:
            self.send_json(404, {"error": "Page not found."})

    do_HEAD = do_GET

    def read_fields(self, limit=8192):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(415, "Send changes as JSON.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= limit:
                raise RequestError(413, "Request size is invalid.")
            fields = json.loads(self.rfile.read(length))
            if not isinstance(fields, dict):
                raise ValueError
            return fields
        except ValueError as error:
            raise RequestError(400, "Invalid JSON data.") from error

    def write_changes(self):
        if self.path == "/api/storage-report" and self.command == "POST":
            self.storage_report()
            return
        try:
            if self.headers.get("Origin") != ORIGIN or self.headers.get("X-Dashboard-Request") != "1":
                raise RequestError(403, "Open the dashboard to make changes.")
            if self.path == "/api/backup/start":
                if self.command != "POST":
                    raise RequestError(405, "Use the backup button to start an update.")
                try:
                    result = operations.backup("start")
                except operations.BridgeUnavailable as error:
                    raise RequestError(503, "Europa could not accept the backup request.") from error
                self.send_json(result.get("status", 202), result)
                return
            task_match = TODOS.fullmatch(self.path)
            if task_match:
                self.write_todo(task_match.group(1))
                return
            if list_match := INSTRUCTOR_LISTS.fullmatch(self.path):
                self.write_instructor(list_match.group(1))
                return
            if item_match := INSTRUCTOR_ITEMS.fullmatch(self.path):
                self.write_instructor(item_match.group(2), item_match.group(1))
                return
            device_match = DEVICES.fullmatch(self.path)
            monitor_match = MONITORS.fullmatch(self.path)
            part_match = monitor_match or PARTS.fullmatch(self.path)
            if not device_match and not part_match:
                raise RequestError(404, "Item not found.")
            device_id = (part_match or device_match).group(1)
            part_id = part_match.group(2) if part_match else None
            moving_part = bool(part_match and part_match.group(3))
            item_id = part_id if part_match else device_id
            if (self.command == "POST") != (moving_part or item_id is None):
                raise RequestError(405, "This operation is unavailable for that address.")
            fields = {} if self.command == "DELETE" else self.read_fields()
            with closing(connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                if device_id and not db.execute("SELECT 1 FROM devices WHERE id = ?", (device_id,)).fetchone():
                    raise RequestError(404, "Device not found.")
                if part_id:
                    check = ("SELECT 1 FROM components WHERE id = ? AND device_id = ? AND kind = 'monitor'"
                             if monitor_match else "SELECT 1 FROM parts WHERE id = ? AND device_id = ?")
                    if not db.execute(check, (part_id, device_id)).fetchone():
                        raise RequestError(404, "Part not found.")
                if moving_part:
                    changed = move_part(db, part_id, fields, bool(monitor_match))
                elif monitor_match:
                    changed = hardware.change_monitor(db, self.command, device_id, part_id, fields)
                elif part_match:
                    changed = change_part(db, self.command, device_id, part_id, fields)
                else:
                    changed = change_device(db, self.command, device_id, fields)
                result = inventory(db) | {"changed": int(changed)}
            status = HTTPStatus.CREATED if self.command == "POST" and not moving_part else HTTPStatus.OK
            self.send_json(status, result)
        except (RequestError, storage_reports.ReportError) as error:
            self.send_json(error.status, {"error": str(error)})
        except sqlite3.Error:
            self.log_error("Dashboard database write failed")
            self.send_json(503, {"error": "Could not save dashboard changes. Try again shortly."})

    def write_todo(self, task_id):
        if (self.command == "POST") != (task_id is None):
            raise RequestError(405, "This operation is unavailable for that address.")
        fields = {} if self.command == "DELETE" else self.read_fields()
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            result = change_todo(db, self.command, task_id, fields)
        self.send_json(HTTPStatus.CREATED if self.command == "POST" else HTTPStatus.OK, result)

    def write_instructor(self, resource_id, list_id=None):
        if (self.command == "POST") != (resource_id is None):
            raise RequestError(405, "This operation is unavailable for that address.")
        fields = {} if self.command == "DELETE" else self.read_fields()
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if list_id is None:
                result = change_instructor_list(db, self.command, resource_id, fields)
            else:
                result = change_instructor_item(db, self.command, list_id, resource_id, fields)
        self.send_json(HTTPStatus.CREATED if self.command == "POST" else HTTPStatus.OK, result)

    def storage_report(self):
        try:
            upload = self.command == "POST"
            with closing(connect()) as db, db:
                db.execute("BEGIN IMMEDIATE" if upload else "BEGIN")
                scope = storage_reports.report_scope(db, self.headers.get("X-Storage-Token"))
                if upload:
                    fields = self.read_fields(limit=32768)
                    result = storage_reports.save_report(db, scope, fields, create_discovered_drive)
                    if "hardware" in fields:
                        hardware.save_report(db, scope[0], fields["hardware"])
                else:
                    result = storage_reports.describe_drives(scope)
            self.send_json(200, result)
        except (RequestError, storage_reports.ReportError) as error:
            self.send_json(error.status, {"error": str(error)})
        except sqlite3.Error:
            self.log_error("Storage report database operation failed")
            self.send_json(503, {"error": "Storage reports unavailable. Try again shortly."})

    do_POST = write_changes
    do_PATCH = write_changes
    do_DELETE = write_changes


if __name__ == "__main__":
    initialize()
    with ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("DASHBOARD_PORT", "8185"))), Dashboard) as server:
        server.serve_forever()
