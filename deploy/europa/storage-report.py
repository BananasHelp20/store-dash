#!/usr/bin/env python3
"""Report measured filesystems and Proxmox thin-pool usage."""
import json
import re
import shlex
from pathlib import Path
import subprocess
import sys


def query(*args):
    return json.loads(subprocess.check_output(args, timeout=30))


def number(value):
    return int(value) if value not in (None, "") else None


def read_lvm():
    pvs = query("pvs", "--reportformat", "json", "-o", "pv_name,vg_name")["report"][0]["pv"]
    lvs = query("lvs", "--reportformat", "json", "--units", "b", "--nosuffix",
                "-o", "vg_name,lv_path,lv_size,data_percent,segtype")["report"][0]["lv"]
    return pvs, lvs


def metadata_usage(node):
    """Read allocation counters on supported unmounted filesystems."""
    fs = node["fstype"]
    if fs == "ntfs":
        command = ("ntfsinfo", "-m", node["path"])
        names = ("Cluster Size", "Volume Size in Clusters", "Free Clusters")
    elif fs == "exfat":
        command = ("dump.exfat", node["path"])
        names = ("Cluster size", "Total Clusters", "Free Clusters")
    elif fs in ("ext2", "ext3", "ext4"):
        command = ("dumpe2fs", "-h", node["path"])
        names = ("Block size", "Block count", "Free blocks")
    else:
        return None
    try:
        output = subprocess.check_output(command, stderr=subprocess.DEVNULL, text=True, timeout=12)
        values = {}
        for line in output.splitlines():
            key, _, value = line.strip().partition(":")
            if key in names:
                values[key] = int(value.strip().split()[0])
        unit, total, free = (values[key] for key in names)
        if unit > 0 and 0 <= free <= total:
            return unit * (total - free)
    except (OSError, subprocess.SubprocessError, KeyError, ValueError, IndexError):
        pass
    return None


def power_on_hours(smart):
    hours = smart.get("power_on_time", {}).get("hours")
    if hours is None:
        hours = smart.get("nvme_smart_health_information_log", {}).get("power_on_hours")
    return hours if type(hours) is int and 0 <= hours < 2**63 else None


def smart_details(disk):
    args = ["smartctl", "--json", "-i", "-H", "-A"]
    modes = (["-d", "sat"], []) if disk.get("tran") == "usb" else ([],)
    fallback = {}
    for mode in modes:
        try:
            result = subprocess.run(args + mode + [disk["path"]], capture_output=True, timeout=6)
            info = json.loads(result.stdout)
            if power_on_hours(info) is not None:
                return info
            if not fallback and (info.get("serial_number") or info.get("smart_status")):
                fallback = info
        except (ValueError, OSError, subprocess.SubprocessError):
            continue
    return fallback


def useful_serial(value):
    serial = (value or "").strip().upper()
    if not 4 <= len(serial) <= 160 or len(set(serial)) == 1 or not serial.isprintable():
        return ""
    if serial in {"NONE", "UNKNOWN", "123456789", "1234567890", "123456789012", "0123456789"}:
        return ""
    return serial


def sd_card_attribute(disk, attribute):
    name = Path(disk["path"]).name
    if not re.fullmatch(r"mmcblk\d+", name):
        return ""
    try:
        return (Path("/sys/class/block") / name / "device" / attribute).read_text().strip()
    except OSError:
        return ""


def disk_identity(disk, known):
    raw = useful_serial(disk.get("serial"))
    if raw in known:
        return raw, {} if sd_card_attribute(disk, "type") == "SD" else smart_details(disk)
    cid = useful_serial(sd_card_attribute(disk, "cid"))
    if re.fullmatch(r"[0-9A-F]{32}", cid):
        return "SD " + cid, {}
    info = smart_details(disk)
    candidates = [useful_serial(info.get("serial_number")), raw]
    if useful_serial(disk.get("wwn")) and not re.fullmatch(r"0X0+", disk["wwn"].upper()):
        candidates.append("WWN " + disk["wwn"].upper())
    for key in ("partuuid", "uuid"):
        for node in [disk, *disk.get("children", [])]:
            identifier = node.get(key)
            if identifier:
                candidates.append(key.upper() + " " + identifier.upper())
    identity = next((value for value in candidates if value in known),
                    next((value for value in candidates if value), ""))
    return identity, info


def smart_health(info):
    passed = info.get("smart_status", {}).get("passed")
    if passed is False:
        return "bad"
    nvme = info.get("nvme_smart_health_information_log", {})
    attributes = info.get("ata_smart_attributes", {}).get("table", [])
    if nvme.get("critical_warning", 0) or any(
        item.get("id") in (5, 197, 198) and (item.get("raw", {}).get("value") or 0) > 0
        for item in attributes
    ):
        return "caution"
    return "good" if passed is True else ""


def describe_new(disk, serial, smart, reading):
    is_sd = sd_card_attribute(disk, "type") == "SD"
    raw_model = smart.get("model_name") or disk.get("model") or sd_card_attribute(disk, "name") or "Unknown model"
    model = " ".join("".join(c if c.isprintable() else " " for c in raw_model).split())[:160] or "Unknown model"
    raw_vendor = disk.get("vendor") or ""
    vendor = " ".join("".join(c if c.isprintable() else " " for c in raw_vendor).split())
    brands = (
        (r"^ST[0-9]|\bSEAGATE\b", "Seagate"), (r"^WDC|\bWESTERN DIGITAL\b|^WD[0-9]", "Western Digital"),
        (r"^CT[0-9]|\bCRUCIAL\b", "Crucial"), (r"\bSAMSUNG\b|^MZ[A-Z]", "Samsung"),
        (r"TOSHIBA", "Toshiba"), (r"INTENSO", "Intenso"), (r"SANDISK", "SanDisk"), (r"KINGSTON", "Kingston"),
        (r"ADATA", "ADATA"), (r"TRANSCEND", "Transcend"), (r"LEXAR", "Lexar"), (r"HITACHI|HGST", "HGST"),
    )
    manufacturer = next((name for pattern, name in brands if re.search(pattern, model, re.I)),
                        vendor if vendor.upper() not in ("ATA", "USB", "GENERIC", "SCSI") else "")
    transport = disk.get("tran") or ""
    protocol = smart.get("device", {}).get("protocol")
    interface = {"sata": "SATA", "ata": "ATA", "nvme": "NVM Express", "sas": "SAS", "usb": "USB", "mmc": "MMC"}.get(transport, transport.upper())
    if transport == "usb" and protocol == "ATA":
        interface = "USB (SATA)"
    if is_sd:
        interface = "SD"
    rotation = smart.get("rotation_rate")
    if rotation is not None:
        kind = "HDD" if rotation > 0 else "SSD"
    else:
        flash = transport == "usb" and (disk.get("rm") or re.search(r"SSD|FLASH|THUMB", model, re.I))
        kind = "HDD" if disk.get("rota") and not flash else "SSD"
    name = "SD card" if is_sd else model if model != "Unknown model" else ("USB storage" if transport == "usb" else "Detected drive")
    return {"serial": serial, "type": kind, "capacity_bytes": number(disk["size"]),
            "name": name, "model": model, "manufacturer": manufacturer[:160],
            "interface": interface[:160], "health": smart_health(smart), "reading": reading}


def usage(disk, pvs, lvs, filesystems):
    nodes = disk.get("children") or [disk]
    used = 0
    known = False
    partial = False
    for node in nodes:
        size = number(node["size"])
        if node["fstype"] == "LVM2_member":
            vg = next((pv["vg_name"] for pv in pvs if pv["pv_name"] == node["path"]), "")
            if not vg or sum(pv["vg_name"] == vg for pv in pvs) != 1:
                partial = True
                continue
            for lv in lvs:
                if lv["vg_name"] != vg:
                    continue
                if lv["segtype"] == "thin-pool" and lv["data_percent"]:
                    used += round(int(lv["lv_size"]) * float(lv["data_percent"]) / 100)
                    known = True
                elif lv["segtype"] == "linear":
                    fs = filesystems.get(str(Path(lv["lv_path"]).resolve()))
                    if fs and number(fs["fsused"]) is not None:
                        used += number(fs["fsused"])
                        known = True
                    elif not fs or fs["fstype"] != "swap":
                        partial = True
            continue
        consumed = number(node["fsused"])
        if consumed is None and size and size >= 512 * 1024**2:
            consumed = metadata_usage(node)
        if consumed is not None:
            used += consumed
            known = True
        elif size and size >= 512 * 1024**2 and node["fstype"] != "swap":
            partial = True
    capacity = number(disk["size"])
    if known and capacity and used <= capacity:
        return {"status": "partial" if partial else "ok", "used_bytes": used, "capacity_bytes": capacity}
    return {"status": "unreadable"}


CONTAINER_HTTP = """
import json, sys, urllib.request
request = json.load(sys.stdin)
data = request["data"]
body = json.dumps(data).encode() if data is not None else None
req = urllib.request.Request(request["endpoint"], data=body, headers={
    "X-Storage-Token": request["token"], "Content-Type": "application/json", "User-Agent": "StoreDash/1",
})
with urllib.request.urlopen(req, timeout=25) as response:
    sys.stdout.buffer.write(response.read())
"""


def do_request(request):
    return json.loads(subprocess.check_output(
        [sys.executable, "-c", CONTAINER_HTTP], input=json.dumps(request).encode(), timeout=30
    ))


def component(name, slot, model="", serial="", detail="", family=""):
    return {key: " ".join(value.split())[:160] for key, value in {
        "name": name, "slot": slot, "model": model, "serial": serial, "detail": detail, "family": family,
    }.items()}


def dmi_components():
    output = subprocess.check_output(["dmidecode", "--type", "4,17"], text=True, timeout=5)
    hardware = {"cpu": [], "ram": []}
    for block in output.split("\n\n"):
        header = re.search(r"^Handle (0x[0-9A-Fa-f]+), DMI type (4|17),", block, re.M)
        if not header:
            continue
        fields = dict(re.findall(r"^\t([^:\n]+):[ \t]*([^\n]*)", block, re.M))
        serial, vendor = fields.get("Serial Number", ""), fields.get("Manufacturer", "")
        if header[2] == "4" and fields.get("Status", "").startswith("Populated"):
            socket = fields.get("Socket Designation") or header[1]
            model = fields.get("Version") or "CPU"
            hardware["cpu"].append(component(model, socket, model, serial, socket))
        elif header[2] == "17" and re.match(r"^\d+\s+(?:MB|GB|TB)\b", fields.get("Size", "")):
            slot = fields.get("Locator") or header[1]
            model = fields.get("Part Number", "").strip()
            name = " ".join(filter(None, (vendor, fields["Size"], fields.get("Type"))))
            hardware["ram"].append(component(name, slot, model, serial, slot, model))
    return hardware


def nvidia_serials():
    try:
        rows = subprocess.check_output(["nvidia-smi", "--query-gpu=pci.bus_id,uuid", "--format=csv,noheader"],
                                       stderr=subprocess.DEVNULL, text=True, timeout=5)
        return {bus.strip()[-12:].lower(): uuid.strip() for bus, uuid in
                (line.split(",", 1) for line in rows.splitlines() if "," in line)}
    except (OSError, subprocess.SubprocessError):
        return {}


def graphics_components():
    output = subprocess.check_output(["lspci", "-Dmmnn"], text=True, timeout=5)
    uuids = nvidia_serials()
    graphics = []
    for line in output.splitlines():
        slot, category, vendor, model, *_ = shlex.split(line)
        if not re.search(r"\[03[0-9a-f]{2}\]$", category, re.I):
            continue
        serial = uuids.get(slot.lower(), "")
        graphics.append(component(re.sub(r" \[[0-9a-f]{4}\]$", "", model, flags=re.I), slot,
                                  vendor, serial, slot))
    return graphics


def display_component(connector, edid):
    if len(edid) < 128 or edid[:8] != bytes.fromhex("00 ff ff ff ff ff ff 00"):
        return component("Connected monitor", connector, detail=connector)
    code = int.from_bytes(edid[8:10], "big")
    vendor = "".join(chr(64 + ((code >> shift) & 31)) for shift in (10, 5, 0))
    product = f"{int.from_bytes(edid[10:12], 'little'):04X}"
    descriptors = {}
    for offset in range(54, 126, 18):
        descriptor = edid[offset:offset + 18]
        if descriptor[:3] == b"\0\0\0":
            descriptors[descriptor[3]] = descriptor[5:].decode("ascii", errors="ignore").split("\n")[0].strip()
    serial_number = int.from_bytes(edid[12:16], "little")
    serial = descriptors.get(255) or (str(serial_number) if serial_number not in (0, 0xffffffff) else "")
    return component(descriptors.get(252) or f"{vendor} {product}", connector, f"{vendor} {product}",
                     serial, connector, vendor + product)


def monitor_components():
    monitors = []
    for status in sorted(Path("/sys/class/drm").glob("card*-*/status")):
        if status.read_text().strip() != "connected":
            continue
        connector = status.parent.name
        try:
            edid = (status.parent / "edid").read_bytes()
        except OSError:
            edid = b""
        monitors.append(display_component(connector, edid))
    return monitors


def pi_components():
    model_path = Path("/proc/device-tree/model")
    try:
        model = model_path.read_bytes().strip(b"\0").decode()
    except OSError:
        return {}
    if not model.startswith("Raspberry Pi "):
        return {}
    result = {}
    try:
        info = {entry["field"].rstrip(":"): entry["data"] for entry in query("lscpu", "--json")["lscpu"]}
        cpu = info.get("Model name")
        if cpu:
            result["cpu"] = [component(cpu, "SoC", cpu, detail=f"{info.get('CPU(s)', '')} logical CPUs".strip())]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        pass
    try:
        total_kib = int(Path("/proc/meminfo").read_text().splitlines()[0].split()[1])
        result["ram"] = [component("Onboard memory", "Onboard", detail=f"{total_kib / 1024**2:.2f} GiB available to Linux")]
    except (OSError, ValueError, IndexError):
        pass
    try:
        soc = Path("/proc/device-tree/compatible").read_bytes()
        gpu = "Broadcom VideoCore VI" if b"brcm,bcm2711" in soc else (
            "Broadcom VideoCore VII" if b"brcm,bcm2712" in soc else "")
        if gpu:
            result["gpu"] = [component(gpu, "SoC", gpu, detail="Integrated graphics")]
    except OSError:
        pass
    return result


def scan_hardware():
    result = {}
    for scan in (dmi_components, lambda: {"gpu": graphics_components()},
                 lambda: {"monitor": monitor_components()}):
        try:
            result.update(scan())
        except (OSError, subprocess.SubprocessError, ValueError):
            print(f"Skipped a hardware scan: {scan.__name__} was unavailable.")
    for kind, entries in pi_components().items():
        if kind == "gpu":
            result.setdefault(kind, []).extend(entries)
        elif not result.get(kind):
            result[kind] = entries
    return result


def main():
    config = json.loads(Path(sys.argv[1]).read_text())
    def send(data=None):
        request = {"endpoint": config["endpoint"], "token": config["token"], "data": data}
        if "container_id" in config:
            pid = subprocess.check_output(["lxc-info", "-n", str(config["container_id"]), "-pH"],
                                          text=True, timeout=5).strip()
            if not pid.isdecimal() or int(pid) < 2:
                raise RuntimeError("The Dashboard container is offline.")
            return json.loads(subprocess.check_output(
                ["nsenter", "-t", pid, "-n", "--", sys.executable, "-c", CONTAINER_HTTP],
                input=json.dumps(request).encode(), timeout=30
            ))
        return do_request(request)

    scope = send()
    expected = scope["drives"]
    fields = "PATH,TYPE,SERIAL,SIZE,FSTYPE,FSUSED,TRAN,ROTA,RM,MODEL,VENDOR,WWN,UUID,PARTUUID"
    disks = query("lsblk", "--json", "--bytes", "--tree", "-o", fields)["blockdevices"]
    disks = [disk for disk in disks if disk["type"] == "disk" and not Path(disk["path"]).name.startswith("zram")]
    if not disks:
        raise RuntimeError("No physical disks could be enumerated.")
    flat = query("lsblk", "--json", "--bytes", "--list", "-o", fields)["blockdevices"]
    filesystems = {str(Path(item["path"]).resolve()): item for item in flat}
    pvs, lvs = read_lvm() if any(item["fstype"] == "LVM2_member" for item in flat) else ([], [])
    known = {drive["serial"].strip().upper() for drive in expected}
    by_serial = {}
    for disk in disks:
        identity, smart = disk_identity(disk, known)
        if identity:
            by_serial.setdefault(identity, []).append((disk, smart))
        elif scope.get("can_discover"):
            print(f"Skipped {disk['path']}: no stable identifier.")
    readings = []
    measurements = {}
    for drive in expected:
        serial = drive["serial"].strip().upper()
        matches = by_serial.get(serial, [])
        if not matches and not drive.get("assigned", True) and not drive.get("previously_here"):
            continue
        if len(matches) == 1:
            if serial not in measurements:
                disk, smart = matches[0]
                measurements[serial] = usage(disk, pvs, lvs, filesystems)
                hours = power_on_hours(smart)
                if hours is not None:
                    measurements[serial]["power_on_hours"] = hours
            result = measurements[serial]
        else:
            result = {"status": "unreadable" if matches else "missing"}
        readings.append({"id": drive["id"], "serial": drive["serial"]} | result)
    discovered = []
    if scope.get("can_discover"):
        for serial, matches in by_serial.items():
            if serial in known or len(matches) != 1:
                continue
            disk, smart = matches[0]
            if (number(disk["size"]) or 0) >= 1_000_000:
                reading = usage(disk, pvs, lvs, filesystems)
                hours = power_on_hours(smart)
                if hours is not None:
                    reading["power_on_hours"] = hours
                record = describe_new(disk, serial, smart, reading)
                if config.get("storage_os") and sd_card_attribute(disk, "type") == "SD":
                    record["operating_system"] = config["storage_os"]
                discovered.append(record)
    hardware = scan_hardware()
    result = send({"drives": readings, "discovered": discovered, "hardware": hardware})
    print(f"Accepted {result['accepted']} drive readings at {result['checked_at']}; discovered {result.get('discovered', 0)} new drives.")
    print("Hardware reported: " + ", ".join(f"{kind}={len(items)}" for kind, items in hardware.items()))


if __name__ == "__main__":
    main()
