"""The saved bill period: the first and last day of the span the electricity bill covers.

It is kept on the Pi, next to the prices, so every phone and computer shows the same span. The dates
are calendar days ("2026-10-01" to "2026-11-30", both days included); the dashboard turns them into
local midnights. Stepping to the next bill is done in the browser, which knows whether the span was
whole months or an odd number of days.
"""
from __future__ import annotations

import json
from datetime import date

from .db import Database

META_KEY = "bill_period"
MAX_DAYS = 800  # a little over two years: room for a year-long contract, not for a typo


class BillError(ValueError):
    """The dates can't be used. The message says what to fix and is shown as it is."""


def _day(value: object, what: str) -> date:
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise BillError(f"{what} must be a date like 2026-10-01.") from None


def check(start: object, end: object) -> dict[str, str]:
    a, b = _day(start, "The first day"), _day(end, "The last day")
    if b < a:
        raise BillError("The last day can't be before the first day.")
    if (b - a).days + 1 > MAX_DAYS:
        raise BillError(f"A bill period can be at most {MAX_DAYS} days long.")
    return {"start": a.isoformat(), "end": b.isoformat()}


def load(db: Database) -> dict[str, str] | None:
    raw = db.get_meta(META_KEY)
    if not raw:
        return None
    try:
        d = json.loads(raw)
        return check(d["start"], d["end"])
    except (ValueError, TypeError, KeyError):
        return None  # a damaged value means "no bill period saved", not a broken dashboard


def save(db: Database, period: dict[str, str] | None) -> None:
    db.set_meta(META_KEY, json.dumps(period) if period else "")
