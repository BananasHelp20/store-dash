"""Reads the restricted Europa backup bridge and probes known service hostnames."""

import http.client
import json
import os
import re
import socket
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


HOSTNAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")
health_path = os.environ.get("STORE_DASH_HEALTH_CONFIG")
health_config = json.loads(Path(health_path).read_text(encoding="utf-8")) if health_path else {}
HOSTS = health_config.get("hosts", {})
DOMAINS = tuple(health_config.get("discovery_domains", []))
health_lock = threading.Lock()
health_cache = None


class BridgeUnavailable(Exception):
    pass


def backup(action):
    if action not in ("status", "start", "routes"):
        raise ValueError("Invalid backup operation")
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    target = os.environ.get("DASHBOARD_BACKUP_HOST")
    if not credentials or not target:
        raise BridgeUnavailable
    directory = Path(credentials)
    try:
        result = subprocess.run(
            ["/usr/bin/ssh", "-F", "/dev/null", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4",
             "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=/dev/null",
             "-o", f"UserKnownHostsFile={directory / 'europa_known_hosts'}",
             "-i", str(directory / "europa_backup_key"), f"root@{target}", action],
            stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=18,
        )
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise BridgeUnavailable from error


def https_status(hostname):
    started = time.monotonic()
    connection = http.client.HTTPSConnection(hostname, timeout=4)
    try:
        connection.request("GET", "/", headers={"User-Agent": "StoreDash/1", "Accept": "text/html"})
        response = connection.getresponse()
        return {
            "https": response.status,
            "latency_ms": round(1000 * (time.monotonic() - started)),
            "state": "protected" if response.status in (401, 403) else
                     "error" if response.status >= 400 else "reachable",
        }
    except socket.gaierror:
        return {"state": "no_dns"}
    except (OSError, http.client.HTTPException):
        return {"state": "unreachable"}
    finally:
        connection.close()


def health(refresh=False):
    global health_cache
    requested_at = time.time()
    with health_lock:
        now = time.time()
        if health_cache:
            checked_at = health_cache["checked_at"]
            if checked_at >= requested_at or (not refresh and now - checked_at < 25):
                return health_cache
        hosts = set(HOSTS)
        pings = {}
        try:
            routes = backup("routes")
            hosts.update(name for name in routes.get("hostnames", [])
                         if isinstance(name, str) and HOSTNAME.fullmatch(name)
                         and any(name == domain or name.endswith("." + domain) for domain in DOMAINS))
            pings = routes.get("pings", {})
        except BridgeUnavailable:
            pass
        with ThreadPoolExecutor(max_workers=16) as pool:
            checks = [(host, pool.submit(https_status, host)) for host in sorted(hosts)]
            services = [
                {"hostname": host, "container": HOSTS.get(host)}
                | https.result() | pings.get(host, {"ping": "unavailable"})
                for host, https in checks
            ]
        health_cache = {"checked_at": time.time(), "services": services}
        return health_cache
