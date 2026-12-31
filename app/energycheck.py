"""Finding and repairing impossible energy values in the stored history.

A plug that restarts can report an energy counter slightly below the last one. Older versions took that
for a reset and counted the plug's whole lifetime total as used in a single reading: a few kWh in one
minute, from a plug that can draw 3.7 kW at most. Those readings sit in the saved history and inflate
every total and cost over them.

The check looks at all three layers of the history (raw readings, 1 minute and 15 minute rollups) for
values bigger than a plug can have used in the time since the previous one: either more than its rating
allows, or far more than the power readings on either side of a gap (a plug drawing 120 W before and after
three hours without readings did not use 9 kWh in them), or more than the plug has ever been seen able
to draw (its own highest reading, plus half again). Each find is grouped by
the 15 minutes it falls in, so the person sees one line per event and picks which to repair. A repair
replaces the value with what the power readings say was used, and takes the difference out of the layers
above it, so every chart and total agrees again.
"""
from __future__ import annotations

import logging
import sqlite3
import time
from pathlib import Path
from typing import Any

from .db import Database
from .monitor import PEAKS, plausible_from_peak, plausible_from_power, plausible_wh

log = logging.getLogger(__name__)

MAX_EVENTS = 500        # what the list shows; the rest is found again after these are repaired
KEEP_COPIES = 3

# How much extra time each layer gets on top of the gap since the previous entry: samples fall
# anywhere in a bucket, and a bucket holds the energy from the reading before it as well.
_SLACK = {"raw": 3.0, "1m": 30.0, "15m": 60.0}
_BUCKET = {"raw": 0, "1m": 60, "15m": 900}

# Where there are readings all the way through, the energy has to match the power: the power readings
# of that stretch, added up, are what the plug used. Three times that plus a little for the plug's own
# measuring offset is generous; a restored counter is off by a factor of hundreds.
_COVERED_S = 30          # a reading at least this often counts as "all the way through"
_MISMATCH = 3.0
_MISMATCH_FLOOR_WH = 5.0

_RAW = """
SELECT device_id, ts, power_w, e_delta_wh, gap, before FROM (
  SELECT device_id, ts, power_w, e_delta_wh,
         LAG(power_w) OVER (PARTITION BY device_id ORDER BY ts) AS before,
         ts - LAG(ts) OVER (PARTITION BY device_id ORDER BY ts) AS gap
  FROM readings) WHERE e_delta_wh > 1.0
"""
_ROLLUP = """
SELECT device_id, ts, n, p_sum, e_wh, gap, before FROM (
  SELECT device_id, ts, n, p_sum, e_wh,
         LAG(p_sum * 1.0 / NULLIF(n, 0)) OVER (PARTITION BY device_id ORDER BY ts) AS before,
         ts - LAG(ts) OVER (PARTITION BY device_id ORDER BY ts) AS gap
  FROM {table}) WHERE e_wh > 1.0
"""


def _find(db: Database, max_w: float) -> list[dict[str, Any]]:
    """Every entry, at any layer, that is more than a plug could have used."""
    found: list[dict[str, Any]] = []
    peaks = {d: p or 0.0 for d, p in db.query(PEAKS)}

    def bound(dev: int, secs: float, *around: float | None) -> float:
        """The least of: what the rating allows, what the power on either side allows, and what the plug's
        own highest reading ever allows."""
        lim = min(plausible_wh(secs, max_w), plausible_from_power(secs, *around))
        by_peak = plausible_from_peak(secs, peaks.get(dev))
        return lim if by_peak is None else min(lim, by_peak)

    for dev, ts, power, e, gap, before in db.query(_RAW):
        secs = (gap or 3600) + _SLACK["raw"]
        limit = bound(dev, secs, power, before)
        seen = None
        if gap is not None and gap <= _COVERED_S:       # readings all the way: the power says what was used
            seen = max(power or 0.0, before or 0.0) * secs / 3600.0
            limit = min(limit, _MISMATCH * seen + _MISMATCH_FLOOR_WH)
        if e > limit:
            found.append({"layer": "raw", "device_id": dev, "ts": ts, "recorded": e, "limit": limit,
                          "gap": gap, "peak": peaks.get(dev), "seen": seen,
                          "estimate": (power or 0.0) * min(gap or 60, 60) / 3600.0})
    for layer, table in (("1m", "rollup_1m"), ("15m", "rollup_15m")):
        size = _BUCKET[layer]
        for dev, ts, n, p_sum, e, gap, before in db.query(_ROLLUP.format(table=table)):
            avg = p_sum / n if n else 0.0
            secs = max(gap or size, size) + _SLACK[layer]
            limit = bound(dev, secs, avg, before)
            seen = None
            if n * _COVERED_S >= size and (gap or size) <= size * 1.5:   # a reading every 30 s or better
                seen = max(avg, before or 0.0) * secs / 3600.0
                limit = min(limit, _MISMATCH * seen + _MISMATCH_FLOOR_WH)
            if e > limit:
                found.append({"layer": layer, "device_id": dev, "ts": ts, "recorded": e, "limit": limit,
                              "gap": gap, "peak": peaks.get(dev), "seen": seen,
                              "estimate": avg * size / 3600.0})
    return found


def _key(device_id: int, ts: int) -> str:
    return f"{device_id}:{ts // 900 * 900}"


def scan(db: Database, max_w: float) -> list[dict[str, Any]]:
    """Suspect events, biggest first. One event is one plug and one 15 minute stretch."""
    events: dict[str, dict[str, Any]] = {}
    order = {"raw": 0, "1m": 1, "15m": 2}
    names = {d["id"]: d["name"] for d in db.list_devices()}
    for f in sorted(_find(db, max_w), key=lambda f: (order[f["layer"]], f["ts"])):
        k = _key(f["device_id"], f["ts"])
        ev = events.get(k)
        if ev is None:
            # the lowest layer that has it is the most exact account of what was recorded
            ev = events[k] = {
                "id": k, "device_id": f["device_id"], "device": names.get(f["device_id"], f"Plug {f['device_id']}"),
                "when": f["ts"], "recorded_wh": f["recorded"], "limit_wh": f["limit"],
                "replacement_wh": f["estimate"], "layers": [],
                # what the value would mean as an average: energy over the time since the reading before
                "gap_s": f["gap"], "peak_w": f["peak"], "power_wh": f["seen"],
                "implied_w": f["recorded"] * 3600.0 / f["gap"] if f["gap"] else None,
            }
        else:
            ev["when"] = min(ev["when"], f["ts"])
        if f["layer"] not in ev["layers"]:
            ev["layers"].append(f["layer"])
    return sorted(events.values(), key=lambda e: -e["recorded_wh"])


def safety_copy(db: Database, folder: Path, now: float | None = None) -> Path:
    """A consistent copy of the database to go back to, before anything is changed."""
    folder.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now if now is not None else time.time()))
    dest = folder / f"before-energy-repair-{stamp}.sqlite"
    out = sqlite3.connect(dest)
    try:
        with db._lock:  # noqa: SLF001 - the same lock every other access takes
            db._conn.backup(out)  # noqa: SLF001
    finally:
        out.close()
    for old in sorted(folder.glob("before-energy-repair-*.sqlite"))[:-KEEP_COPIES]:
        old.unlink(missing_ok=True)
    return dest


def repair(db: Database, max_w: float, ids: set[str]) -> dict[str, Any]:
    """Repair the chosen events. Only values that are still impossible are touched."""
    chosen = [f for f in _find(db, max_w) if _key(f["device_id"], f["ts"]) in ids]
    by_layer: dict[str, list[dict[str, Any]]] = {"raw": [], "1m": [], "15m": []}
    for f in chosen:
        by_layer[f["layer"]].append(f)

    removed = 0.0
    fixed: set[str] = set()
    with db.transaction() as c:
        # the lowest flagged layer is set to the estimate; what that took out comes out of the layers above
        taken: dict[str, dict[tuple[int, int], float]] = {"1m": {}, "15m": {}}

        def take(dev: int, ts: int, amount: float, above: tuple[str, ...]) -> None:
            for layer in above:
                size = _BUCKET[layer]
                d = taken[layer]
                d[(dev, ts // size * size)] = d.get((dev, ts // size * size), 0.0) + amount

        for f in by_layer["raw"]:
            c.execute("UPDATE readings SET e_delta_wh=? WHERE device_id=? AND ts=?",
                      (f["estimate"], f["device_id"], f["ts"]))
            take(f["device_id"], f["ts"], f["recorded"] - f["estimate"], ("1m", "15m"))
            removed += f["recorded"] - f["estimate"]
            fixed.add(_key(f["device_id"], f["ts"]))

        for layer, table in (("1m", "rollup_1m"), ("15m", "rollup_15m")):
            for f in by_layer[layer]:
                below = taken[layer].pop((f["device_id"], f["ts"]), 0.0)
                if below:        # the layer below has been fixed already: take its difference out
                    new = max(0.0, f["recorded"] - below)
                else:            # nothing underneath: this is the best record left, so it gets the estimate
                    new = f["estimate"]
                    if layer == "1m":
                        take(f["device_id"], f["ts"], f["recorded"] - new, ("15m",))
                    removed += f["recorded"] - new
                c.execute(f"UPDATE {table} SET e_wh=? WHERE device_id=? AND ts=?", (new, f["device_id"], f["ts"]))
                fixed.add(_key(f["device_id"], f["ts"]))

        # differences taken from a layer that had no flagged entry of its own (a smaller spike underneath)
        for layer, table in (("1m", "rollup_1m"), ("15m", "rollup_15m")):
            for (dev, ts), amount in taken[layer].items():
                c.execute(f"UPDATE {table} SET e_wh=MAX(0, e_wh - ?) WHERE device_id=? AND ts=?", (amount, dev, ts))
    log.info("energy repair: %d events, %.1f Wh taken out", len(fixed), removed)
    return {"repaired": len(fixed), "removed_wh": removed}
