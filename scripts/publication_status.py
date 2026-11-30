"""Save stage health separately from prediction records."""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

from forecast_records import stamp, write_json


ROOT = Path(__file__).resolve().parents[1]
SPORTS = ("mlb", "nfl", "nba", "nhl")
STAGES = ("schedule", "results", "predictions")


def record_stage(path, sport, stage, status, now):
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        data = {"sport": sport, **{name: {"updatedAt": None, "status": "unknown"} for name in STAGES}}
    checked_at = stamp(now)
    previous = data[stage]
    data[stage] = {
        "updatedAt": checked_at if status == "success" else previous.get("updatedAt"),
        "checkedAt": checked_at,
        "status": status,
    }
    data["lastRunAt"] = checked_at
    write_json(path, data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sport", required=True, choices=SPORTS)
    parser.add_argument("--phase", required=True, choices=STAGES)
    parser.add_argument("--status", required=True, choices=("success", "failure", "skipped", "cancelled"))
    args = parser.parse_args()
    status = "failure" if args.status == "cancelled" else args.status
    record_stage(ROOT / f"publication-status-{args.sport}.json", args.sport, args.phase,
                 status, datetime.now(timezone.utc))


if __name__ == "__main__":
    main()
