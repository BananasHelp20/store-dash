"""Inventory for hardware detected by registered device reporters."""

import re
from collections import Counter

from storage_reports import ReportError


KINDS = {"cpu", "ram", "gpu", "monitor"}
PLACEHOLDERS = {"", "UNKNOWN", "NONE", "N/A", "NOTSPECIFIED", "DEFAULTSTRING",
                "TOBEFILLEDBYO.E.M.", "SYSTEMSERIALNUMBER", "123456789", "1234567890", "0123456789"}


def initialize(db):
    db.execute("""
        CREATE TABLE IF NOT EXISTS components (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('cpu', 'ram', 'gpu', 'monitor')),
            name TEXT NOT NULL,
            model TEXT NOT NULL DEFAULT '',
            serial TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT '',
            identity TEXT,
            source_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
            slot TEXT NOT NULL DEFAULT '',
            present INTEGER,
            custom INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            UNIQUE(kind, identity)
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS components_source ON components(source_id, kind, slot)")
    db.execute("CREATE INDEX IF NOT EXISTS components_device ON components(device_id, kind, sort_order)")


def text(value, *, required=False):
    if not isinstance(value, str) or len(value) > 160 or not value.isprintable() and value:
        raise ReportError(422, "Hardware fields must be single lines of up to 160 characters.")
    value = value.strip()
    if required and not value:
        raise ReportError(422, "Enter a hardware name and location.")
    return value


def serial_key(serial):
    key = re.sub(r"\s+", "", serial.upper())
    return key if len(key) >= 3 and key not in PLACEHOLDERS and len(set(key)) > 1 else ""


def inventory(db, devices):
    for row in db.execute("""
        SELECT c.id, c.device_id, c.kind, c.name, c.model, c.serial, c.detail, c.present,
               d.name AS detected_on
        FROM components c LEFT JOIN devices d ON d.id=c.source_id
        ORDER BY c.kind, c.sort_order, c.id
    """):
        component = dict(row)
        devices[component.pop("device_id")]["components"].append(component)


def next_position(db, device, kind):
    return db.execute("SELECT COALESCE(MAX(sort_order),0)+1 FROM components WHERE device_id=? AND kind=?",
                      (device, kind)).fetchone()[0]


def save_report(db, source, snapshot):
    if not isinstance(snapshot, dict) or not snapshot.keys() <= KINDS:
        raise ReportError(422, "Invalid hardware report.")
    for kind, records in snapshot.items():
        if not isinstance(records, list) or len(records) > 64 or not all(isinstance(row, dict) for row in records):
            raise ReportError(422, "Invalid hardware component list.")
        values = []
        for row in records:
            name, model, serial, detail, slot, family = (text(row.get(key, ""), required=key in ("name", "slot"))
                                                         for key in ("name", "model", "serial", "detail", "slot", "family"))
            key = serial_key(serial)
            identity = family.upper().replace(" ", "") + ":" + key if key else None
            values.append((name, model, serial if key else "", detail, slot, identity))
        if len({row[4] for row in values}) != len(values):
            raise ReportError(422, "The hardware report repeats a device location.")
        counts = Counter(row[-1] for row in values)
        db.execute("UPDATE components SET present=0 WHERE source_id=? AND kind=?", (source, kind))
        for name, model, serial, detail, slot, identity in values:
            if counts[identity] > 1:
                identity = None
            save_component(db, source, kind, name, model, serial, detail, slot, identity)


def save_component(db, source, kind, name, model, serial, detail, slot, identity):
    record = None
    if identity:
        record = db.execute("SELECT * FROM components WHERE kind=? AND identity=?", (kind, identity)).fetchone()
    if record is None and identity and kind == "monitor":
        matching = [row for row in db.execute("SELECT * FROM components WHERE kind='monitor' AND custom=1 AND identity IS NULL")
                    if serial_key(row["serial"]) == serial_key(serial)]
        if len(matching) == 1:
            record = matching[0]
    if record is None:
        record = db.execute("""
            SELECT * FROM components WHERE source_id=? AND kind=? AND slot=? AND model=?
            AND (identity IS NULL OR ? IS NULL OR identity=?) ORDER BY present DESC, id DESC LIMIT 1
        """, (source, kind, slot, model, identity, identity)).fetchone()
    if record is None:
        db.execute("""
            INSERT INTO components(device_id,kind,name,model,serial,detail,slot,identity,source_id,present,sort_order)
            VALUES(?,?,?,?,?,?,?,?,?,1,?)
        """, (source, kind, name, model, serial, detail, slot, identity, source, next_position(db, source, kind)))
        return
    destination = record["device_id"] if kind == "monitor" else source
    position = record["sort_order"] if destination == record["device_id"] else next_position(db, destination, kind)
    if record["custom"]:
        name, model, serial = record["name"], record["model"], record["serial"]
    db.execute("""
        UPDATE components SET device_id=?,name=?,model=?,serial=?,detail=?,slot=?,
        identity=COALESCE(?,identity),source_id=?,present=1,sort_order=? WHERE id=?
    """, (destination, name, model, serial or record["serial"], detail, slot, identity, source, position, record["id"]))


def change_monitor(db, method, device, component, fields):
    if method == "DELETE":
        db.execute("DELETE FROM components WHERE id=?", (component,))
        return component
    name = text(fields.get("name", ""), required=True)
    model = text(fields.get("model", ""))
    serial = text(fields.get("serial", ""))
    if method == "POST":
        return db.execute("""
            INSERT INTO components(device_id,kind,name,model,serial,custom,sort_order)
            VALUES(?,'monitor',?,?,?,1,?)
        """, (device, name, model, serial, next_position(db, device, "monitor"))).lastrowid
    db.execute("UPDATE components SET name=?,model=?,serial=?,custom=1 WHERE id=?", (name, model, serial, component))
    return component
