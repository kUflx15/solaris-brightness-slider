#!/usr/bin/env python3
"""
ddc_helper.py — Stdlib-only DDC/CI I2C helper for Solaris Brightness Slider.

Why this helper exists:
  GJS / GLib does not expose POSIX ioctl(fd, I2C_SLAVE, addr) needed to talk
  DDC/CI over /dev/i2c-* devices. Rather than requiring external CLI packages
  or pip dependencies, this tiny Python 3 standard-library helper handles
  monitor discovery and VCP 0x10 (Luminance/Brightness) reads and writes
  asynchronously over line-delimited JSON on stdin/stdout.

Protocol (stdin -> helper):
  {"id": 1, "cmd": "discover"}
  {"id": 2, "cmd": "get", "buses": ["/dev/i2c-4"]}
  {"id": 3, "cmd": "set", "delayMs": 45, "targets": [{"bus": "/dev/i2c-4", "value": 50}]}
  {"cmd": "quit"}

Protocol (helper -> stdout):
  {"id": 1, "event": "displays", "displays": [...], "unreadableBuses": 0}
  {"id": 2, "event": "values", "values": [...]}

Network access: None. External dependencies: None (Python 3 stdlib only).
"""

import fcntl
import glob
import json
import os
import sys
import threading
import time

# Linux <linux/i2c-dev.h> ioctl constant for setting 7-bit I2C slave address
I2C_SLAVE = 0x0703

# Standard VESA DDC/CI and EDID 7-bit I2C addresses
DDC_ADDR = 0x37
EDID_ADDR = 0x50

# VESA MCCS VCP code 0x10 = Luminance (hardware backlight brightness)
VCP_BRIGHTNESS = 0x10

# Adapter name substrings belonging to motherboard SMBus / non-display buses.
# Skipping them avoids unnecessary probing and false permission warnings.
SKIP_ADAPTER_KEYWORDS = (
    "smbus",
    "synopsys",
    "designware",
    "piix4",
    "i801",
    "ish",
    "hid",
    "ucsi",
)

write_lock = threading.Lock()
stdout_lock = threading.Lock()
pending_writes = {}  # bus_path -> (value, delay_sec)
pending_event = threading.Event()
last_write_ts = {}  # bus_path -> monotonic timestamp
stop_flag = False
known_buses = []


def send_json(obj):
    """Write a single JSON message line to stdout safely across threads."""
    line = json.dumps(obj, separators=(",", ":"))
    with stdout_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def adapter_name(bus_path):
    """Read the kernel sysfs name for an i2c bus (e.g., 'NVIDIA i2c adapter 5')."""
    bn = os.path.basename(bus_path)
    name_file = f"/sys/bus/i2c/devices/{bn}/name"
    try:
        with open(name_file, "r", encoding="utf-8", errors="ignore") as f:
            return f.read().strip()
    except OSError:
        return ""


def should_skip_bus(bus_path):
    """Return True if the i2c adapter is clearly a non-display system bus."""
    name = adapter_name(bus_path).lower()
    if not name:
        return False
    return any(kw in name for kw in SKIP_ADAPTER_KEYWORDS)


def parse_edid_name(edid):
    """Extract the ASCII monitor name (descriptor tag 0xFC) from a 128-byte EDID block."""
    if not edid or len(edid) < 128 or edid[:8] != b"\x00\xff\xff\xff\xff\xff\xff\x00":
        return None
    for off in (54, 72, 90, 108):
        blk = edid[off : off + 18]
        if blk[:4] == b"\x00\x00\x00\xfc":
            name = blk[5:18].decode("ascii", errors="ignore").strip()
            if name:
                return name
    return "External Display"


def read_edid(bus_path):
    """Read the first 128 bytes of EDID from I2C address 0x50."""
    try:
        fd = os.open(bus_path, os.O_RDWR)
    except OSError:
        return None
    try:
        fcntl.ioctl(fd, I2C_SLAVE, EDID_ADDR)
        os.write(fd, b"\x00")
        return os.read(fd, 128)
    except OSError:
        return None
    finally:
        os.close(fd)


def ddc_get_vcp(bus_path, vcp=VCP_BRIGHTNESS, retries=3):
    """
    Query a DDC/CI VCP feature (default 0x10 = Brightness).
    Returns (current_value, max_value) or None on failure.
    """
    for attempt in range(retries):
        try:
            fd = os.open(bus_path, os.O_RDWR)
        except OSError:
            return None
        try:
            fcntl.ioctl(fd, I2C_SLAVE, DDC_ADDR)
            # DDC/CI Get VCP Feature: src=0x51, len=0x82 (2 bytes), cmd=0x01, vcp
            msg = bytes([0x51, 0x82, 0x01, vcp])
            chk = (DDC_ADDR << 1)
            for b in msg:
                chk ^= b
            os.write(fd, msg + bytes([chk]))

            # VESA DDC/CI spec mandates >= 40ms wait before reading VCP reply
            time.sleep(0.045)
            resp = os.read(fd, 12)

            # Reply format: [0x6E, len, 0x02 (reply), result (0x00=OK), vcp, type, mh, ml, sh, sl, chk]
            if (
                len(resp) >= 10
                and resp[2] == 0x02
                and resp[3] == 0x00
                and resp[4] == vcp
            ):
                max_val = (resp[6] << 8) | resp[7]
                cur_val = (resp[8] << 8) | resp[9]
                if max_val > 0:
                    return (min(cur_val, max_val), max_val)
        except OSError:
            pass
        finally:
            os.close(fd)
        if attempt + 1 < retries:
            time.sleep(0.05)
    return None


def ddc_set_vcp(bus_path, value, vcp=VCP_BRIGHTNESS, retries=2):
    """Write a DDC/CI Set VCP Feature packet to the display."""
    val = max(0, min(65535, int(value)))
    hi = (val >> 8) & 0xFF
    lo = val & 0xFF

    # DDC/CI Set VCP Feature: src=0x51, len=0x84 (4 bytes), cmd=0x03, vcp, hi, lo
    msg = bytes([0x51, 0x84, 0x03, vcp, hi, lo])
    chk = (DDC_ADDR << 1)
    for b in msg:
        chk ^= b
    packet = msg + bytes([chk])

    for attempt in range(retries):
        try:
            fd = os.open(bus_path, os.O_RDWR)
        except OSError:
            return False
        try:
            fcntl.ioctl(fd, I2C_SLAVE, DDC_ADDR)
            os.write(fd, packet)
            return True
        except OSError:
            pass
        finally:
            os.close(fd)
        if attempt + 1 < retries:
            time.sleep(0.04)
    return False


def discover_displays():
    """
    Scan /dev/i2c-* buses for DDC/CI-capable displays.
    Returns (displays_list, unreadable_bus_count).
    """
    displays = []
    unreadable_buses = 0

    buses = sorted(
        glob.glob("/dev/i2c-*"),
        key=lambda p: int(p.rsplit("-", 1)[-1]) if p.rsplit("-", 1)[-1].isdigit() else 9999,
    )

    for bus in buses:
        if should_skip_bus(bus):
            continue
        if not (os.access(bus, os.R_OK) and os.access(bus, os.W_OK)):
            unreadable_buses += 1
            continue
        edid = read_edid(bus)
        name = parse_edid_name(edid)
        if name is None:
            continue
        vcp = ddc_get_vcp(bus, VCP_BRIGHTNESS, retries=2)
        if vcp is None:
            continue
        cur_val, max_val = vcp
        displays.append(
            {
                "bus": bus,
                "name": name,
                "current": cur_val,
                "max": max_val,
            }
        )

    global known_buses
    known_buses = [d["bus"] for d in displays]
    return displays, unreadable_buses


def writer_loop():
    """
    Background worker that coalesces rapid slider drags per bus and enforces
    the configured minimum DDC/CI inter-write delay.
    """
    while not stop_flag:
        pending_event.wait(timeout=0.5)
        if stop_flag:
            break
        while not stop_flag:
            with write_lock:
                if not pending_writes:
                    pending_event.clear()
                    break
                items = list(pending_writes.items())
                pending_writes.clear()

            for bus, (value, delay_sec) in items:
                now = time.monotonic()
                prev = last_write_ts.get(bus, 0.0)
                wait = delay_sec - (now - prev)
                if wait > 0:
                    time.sleep(wait)
                ddc_set_vcp(bus, value, VCP_BRIGHTNESS)
                last_write_ts[bus] = time.monotonic()


def main():
    worker = threading.Thread(target=writer_loop, daemon=True)
    worker.start()

    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError:
                continue

            cmd = req.get("cmd")
            req_id = req.get("id")

            if cmd == "discover":
                displays, unreadable_buses = discover_displays()
                send_json(
                    {
                        "id": req_id,
                        "event": "displays",
                        "displays": displays,
                        "unreadableBuses": unreadable_buses,
                    }
                )

            elif cmd == "get":
                buses = req.get("buses") or known_buses
                results = []
                for bus in buses:
                    vcp = ddc_get_vcp(bus, VCP_BRIGHTNESS, retries=2)
                    if vcp is not None:
                        results.append({"bus": bus, "current": vcp[0], "max": vcp[1]})
                send_json({"id": req_id, "event": "values", "values": results})

            elif cmd == "set":
                targets = req.get("targets") or []
                delay_sec = max(0.02, min(0.25, float(req.get("delayMs", 45)) / 1000.0))
                with write_lock:
                    for t in targets:
                        bus = t.get("bus")
                        val = t.get("value")
                        if bus and val is not None:
                            pending_writes[bus] = (int(val), delay_sec)
                pending_event.set()

            elif cmd == "quit":
                break
    finally:
        global stop_flag
        stop_flag = True
        pending_event.set()


if __name__ == "__main__":
    main()
