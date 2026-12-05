#!/usr/bin/env python3
"""Generate or replace the storage reporter credential for one Store Dash device."""
import argparse
import hashlib
import secrets
import sqlite3
from pathlib import Path


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("database", type=Path)
parser.add_argument("device_id", type=int)
scope = parser.add_mutually_exclusive_group()
scope.add_argument("--discover-drives", action="store_true", help="Grant Europa's cross-device scan scope")
scope.add_argument("--discover-local", action="store_true", help="Discover drives only for this reporting device")
parser.add_argument("--replace", action="store_true", help="Revoke an existing token and issue a new one")
args = parser.parse_args()

token = secrets.token_urlsafe(32)
digest = hashlib.sha256(token.encode()).hexdigest()
with sqlite3.connect(args.database.resolve().as_uri() + "?mode=rw", uri=True) as db:
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("BEGIN IMMEDIATE")
    device = db.execute("SELECT id FROM devices WHERE id = ? AND is_tray = 0", (args.device_id,)).fetchone()
    if device is None:
        parser.error("Choose the ID of an existing device. The Tray cannot submit reports.")
    if db.execute("SELECT 1 FROM storage_reporters WHERE device_id = ?", (args.device_id,)).fetchone():
        if not args.replace:
            parser.error("This device already has a token. Use --replace to revoke it and generate a new one.")
        db.execute("DELETE FROM storage_reporters WHERE device_id = ?", (args.device_id,))
    db.execute("INSERT INTO storage_reporters (device_id, token_hash, scan_other_devices, discover_local) VALUES (?, ?, ?, ?)",
               (args.device_id, digest, args.discover_drives, args.discover_local))

print(token)
