#!/usr/bin/env python3
"""Count Blink recording final fragment yields and HomeKit acknowledgments in a Homebridge log."""

import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


STAMP = re.compile(rb"^\[(\d{1,2}/\d{1,2}/\d{4}, \d{1,2}:\d\d:\d\d)\]")
ANSI = re.compile(rb"\x1b\[[0-9;]*[A-Za-z]")
EVENT = re.compile(rb"\[NativeRecording\] home-(requested|request-rejected|transfer-finished|transport-acknowledged|closed|uncertain|cancelled|not-requested)(?=\s|$)")
METADATA = re.compile(rb'(?: +camera=("(?:[^"\\]|\\.)*"))?(?: +(flow-[a-f0-9]{10})\b)?')
REASON = re.compile(rb"(?: +final-fragment=(?:true|false))? +reason=([a-z-]{1,40})(?=\s|$)")
OUTCOMES = {"transport-acknowledged": "Acknowledged", "closed": "Closed",
            "uncertain": "Uncertain", "cancelled": "Cancelled", "not-requested": "Offer expired",
            "request-rejected": "Request rejected"}
PI_LOG = "/var/lib/homebridge/homebridge.log"


def count(log, start, end, zone):
    counts = Counter()
    first = None
    transfers = []
    active = {}
    for line in log:
        if first is not None and b"[NativeRecording]" not in line:
            continue
        line = ANSI.sub(b"", line) if b"\x1b" in line else line
        stamp = STAMP.match(line)
        if stamp is None:
            continue
        event = EVENT.search(line)
        if first is not None and event is None:
            continue
        try:
            timestamp = datetime.strptime(stamp[1].decode(), "%d/%m/%Y, %H:%M:%S")
        except ValueError:
            continue
        timestamp = timestamp.replace(tzinfo=zone).astimezone(timezone.utc)
        if first is None:
            first = timestamp
        if event and start <= timestamp < end:
            name = event[1].decode()
            counts[name] += 1
            metadata = METADATA.match(line, event.end())
            label, flow_id = metadata.groups()
            reason = REASON.match(line, metadata.end())
            flow = flow_id.decode() if flow_id else None
            rejected = name == "request-rejected"
            transfer = active.get(flow) if flow and not rejected else None
            if transfer is None or name == "requested":
                transfer = {"flow": flow or "-", "status": "Requested"}
                transfers.append(transfer)
                if flow and not rejected:
                    active[flow] = transfer
            if label and "camera" not in transfer:
                try:
                    camera = json.loads(label)
                except ValueError:
                    pass
                else:
                    camera = "".join(c if c.isprintable() else " " for c in camera).strip()
                    if camera:
                        transfer["camera"] = camera
            if name in OUTCOMES:
                transfer.update(status=OUTCOMES[name], ended=timestamp)
                if reason:
                    transfer["reason"] = reason[1].decode()
                if not rejected:
                    active.pop(flow, None)
            else:
                transfer[name] = timestamp
                if name == "transfer-finished":
                    transfer["status"] = "Final fragment yielded"
    return first, counts, transfers


def print_transfers(transfers, zone):
    def clock(timestamp):
        return timestamp.astimezone(zone).strftime("%m-%d %H:%M:%S") if timestamp else "-"

    if transfers:
        columns = ("Camera", "Flow", "Requested", "Final yield", "Ended", "Outcome")
        camera_width = max(len("Camera"), max(len(row.get("camera", "-")) for row in transfers))
        layout = f"{{:<{camera_width}}}  {{:<15}}  {{:<14}}  {{:<14}}  {{:<14}}  {{}}"
        print()
        print(layout.format(*columns))
        for row in transfers:
            print(layout.format(
                row.get("camera", "-"), row["flow"], clock(row.get("requested")), clock(row.get("transfer-finished")),
                clock(row.get("ended")), row["status"] + (f" ({row['reason']})" if "reason" in row else ""),
            ))


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="Counts log events, so retries can count again. Final yield marks handoff to HAP. Only ACK records transport acknowledgment.",
    )
    parser.add_argument("log", nargs="?",
                        help="local log path, or - for stdin (default: read the Pi log over SSH)")
    period = parser.add_mutually_exclusive_group(required=True)
    period.add_argument("--hours", type=float, help="hours ending at --until or now")
    period.add_argument("--since", help="start time in ISO 8601 format, inclusive")
    parser.add_argument("--until", help="end time in ISO 8601 format, exclusive (default: now)")
    parser.add_argument("--log-timezone", default="UTC",
                        help="timezone of the day/month/year log timestamps and bounds without offsets")
    args = parser.parse_args()

    try:
        zone = ZoneInfo(args.log_timezone)

        def parse(value):
            timestamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return (timestamp if timestamp.tzinfo else timestamp.replace(tzinfo=zone)).astimezone(timezone.utc)

        end = parse(args.until) if args.until else datetime.now(timezone.utc)
        start = parse(args.since) if args.since else end - timedelta(hours=args.hours)
        if start >= end:
            parser.error("the start must precede the end")
    except (ValueError, OverflowError, ZoneInfoNotFoundError):
        parser.error("provide valid ISO 8601 times or a positive hour count, and a valid log timezone")

    try:
        if args.log is None:
            # Count on the Pi so the raw log stays there. An explicit path selects local mode.
            command = shlex.join([
                "sudo", "-n", "-u", "homebridge", "python3", "-", PI_LOG,
                "--since", start.isoformat(), "--until", end.isoformat(),
                "--log-timezone", args.log_timezone,
            ])
            return subprocess.run(
                ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "raspberrypi", command],
                input=Path(__file__).read_bytes(),
            ).returncode
        if args.log == "-":
            first, counts, transfers = count(sys.stdin.buffer, start, end, zone)
        else:
            with open(args.log, "rb") as log:
                first, counts, transfers = count(log, start, end, zone)
    except OSError as error:
        parser.exit(1, f"Could not read log: {error}\n")

    if first is None:
        parser.exit(1, "No recognizable Homebridge timestamps found. Expected day/month/year and 24-hour time.\n")
    if first > start:
        print(f"Warning: log starts at {first.isoformat()}. The requested window is only partly covered.",
              file=sys.stderr)
    print(f"Window: {start.astimezone(zone).isoformat()} to {end.astimezone(zone).isoformat()}")
    print(f"Final fragments yielded to HAP: {counts['transfer-finished']}")
    print(f"HomeKit acknowledgments: {counts['transport-acknowledged']}")
    print_transfers(transfers, zone)


if __name__ == "__main__":
    sys.exit(main())
