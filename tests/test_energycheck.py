"""Finding and repairing impossible energy values in the stored history."""
from __future__ import annotations

from pathlib import Path

import pytest

from app import energycheck, rollup
from app.db import Database

T0 = 1_790_000_100 // 900 * 900     # a quarter-hour boundary in late 2026
MAX_W = 4000


@pytest.fixture
def db(tmp_path: Path) -> Database:
    d = Database(tmp_path / "t.db")
    d.add_device(mac="AA", name="Printer", ip="10.0.0.1", added_ts=T0 - 86400)
    d.add_device(mac="BB", name="Dryer", ip="10.0.0.2", added_ts=T0 - 86400)
    return d


def fill(db: Database, device_id: int, start: int, minutes: int, watts: float = 120.0, spikes: dict[int, float] | None = None):
    """A reading every 10 s with honest energy, plus 'spikes' {ts: wh} added on top at those readings."""
    rows = []
    for ts in range(start, start + minutes * 60, 10):
        e = watts * 10 / 3600 + (spikes or {}).get(ts, 0.0)
        rows.append((device_id, ts, watts, 230.0, 0.5, 30.0, 0.0, e, 1))
    db.insert_readings(rows)


def totals(db: Database, device_id: int) -> tuple[float, float, float]:
    q = lambda sql: db.query(sql, (device_id,))[0][0] or 0.0  # noqa: E731
    return (q("SELECT SUM(e_delta_wh) FROM readings WHERE device_id=?"),
            q("SELECT SUM(e_wh) FROM rollup_1m WHERE device_id=?"),
            q("SELECT SUM(e_wh) FROM rollup_15m WHERE device_id=?"))


def roll(db: Database, now: int):
    rollup.run(db, now, lag=0, raw_days=7, r1m_days=90)


def test_clean_history_has_no_suspects(db):
    fill(db, 1, T0, 120)
    roll(db, T0 + 3 * 3600)
    assert energycheck.scan(db, MAX_W) == []


def test_a_spike_is_found_once_with_all_its_layers_and_repaired_everywhere(db):
    fill(db, 1, T0, 120, spikes={T0 + 3600: 9500.0})
    fill(db, 2, T0, 120)
    roll(db, T0 + 3 * 3600)
    honest = 120 * 120 / 60                      # 120 W for 120 minutes: 240 Wh
    assert totals(db, 1)[0] == pytest.approx(honest + 9500, rel=1e-3)

    events = energycheck.scan(db, MAX_W)
    assert len(events) == 1
    ev = events[0]
    assert ev["device"] == "Printer" and ev["layers"] == ["raw", "1m", "15m"]
    assert ev["recorded_wh"] == pytest.approx(120 * 10 / 3600 + 9500)
    assert ev["limit_wh"] < 20 and ev["replacement_wh"] == pytest.approx(120 * 10 / 3600)

    out = energycheck.repair(db, MAX_W, {ev["id"]})
    assert out["repaired"] == 1 and out["removed_wh"] == pytest.approx(9500, rel=1e-3)
    for layer_total in totals(db, 1):
        assert layer_total == pytest.approx(honest, rel=1e-3)
    assert totals(db, 2)[0] == pytest.approx(honest, rel=1e-3)      # the other plug is untouched
    assert energycheck.scan(db, MAX_W) == []


def test_only_the_chosen_events_are_repaired(db):
    fill(db, 1, T0, 180, spikes={T0 + 1800: 9500.0, T0 + 7200: 2300.0})
    roll(db, T0 + 4 * 3600)
    events = energycheck.scan(db, MAX_W)
    assert [round(e["recorded_wh"]) for e in events] == [9500, 2300]     # biggest first
    energycheck.repair(db, MAX_W, {events[1]["id"]})                      # leave the big one alone
    left = energycheck.scan(db, MAX_W)
    assert [e["id"] for e in left] == [events[0]["id"]]
    honest = 120 * 180 / 60
    assert totals(db, 1)[2] == pytest.approx(honest + 9500, rel=1e-3)


def test_spike_that_only_survives_in_the_rollups_is_still_found_and_repaired(db):
    fill(db, 1, T0, 60, spikes={T0 + 1200: 9500.0})
    roll(db, T0 + 3600 + 20 * 86400)
    db.execute("DELETE FROM readings")                       # the raw readings are long gone
    ev = energycheck.scan(db, MAX_W)
    assert len(ev) == 1 and ev[0]["layers"] == ["1m", "15m"]
    energycheck.repair(db, MAX_W, {ev[0]["id"]})
    assert totals(db, 1)[1] == pytest.approx(120.0, rel=1e-2)      # 120 W for an hour
    assert totals(db, 1)[2] == pytest.approx(120.0, rel=1e-2)
    assert energycheck.scan(db, MAX_W) == []


def test_a_spike_only_in_the_15_minute_rollup_is_replaced_by_the_power_estimate(db):
    db.execute("INSERT INTO rollup_15m(device_id, ts, n, p_sum, p_max, v_sum, i_sum, t_sum, t_n, e_wh, on_n) "
               "VALUES(1, ?, 90, 10800, 120, 20700, 45, 2700, 90, 9500, 90)", (T0,))
    ev = energycheck.scan(db, MAX_W)
    assert [e["layers"] for e in ev] == [["15m"]]
    energycheck.repair(db, MAX_W, {ev[0]["id"]})
    assert totals(db, 1)[2] == pytest.approx(120 / 4)               # 120 W for a quarter of an hour


def test_a_long_outage_may_hold_a_lot_of_energy(db):
    # 3 hours without readings, then a reading with 2.5 kWh: a 1 kW load for that long is possible
    fill(db, 1, T0, 10)
    rows = [(1, T0 + 10 * 60 + 3 * 3600, 900.0, 230.0, 4.0, 30.0, 0.0, 2500.0, 1)]
    db.insert_readings(rows)
    roll(db, T0 + 6 * 3600)
    assert energycheck.scan(db, MAX_W) == []


def test_a_lifetime_total_after_a_long_offline_gap_is_still_found(db):
    # the multiplug was off for 3 hours (no readings), the plug came back at 120 W and its restored counter
    # was counted whole: 4 kW would allow 12 kWh in that gap, but 120 W before and after allows about 3
    fill(db, 1, T0, 20, 120.0)
    back = T0 + 20 * 60 + 3 * 3600
    fill(db, 1, back, 20, 120.0, spikes={back: 9500.0})
    roll(db, back + 3 * 3600)
    events = energycheck.scan(db, MAX_W)
    assert len(events) == 1 and events[0]["recorded_wh"] > 9500
    out = energycheck.repair(db, MAX_W, {events[0]["id"]})
    assert out["repaired"] == 1 and energycheck.scan(db, MAX_W) == []
    assert totals(db, 1)[0] == pytest.approx(totals(db, 1)[2], rel=1e-3) and totals(db, 1)[0] < 200


def test_a_small_plug_cannot_have_used_kwh_in_a_long_gap_whatever_the_gap(db):
    # a 40 W dryer, nothing for 8 hours, then 2.3 kWh at once: 8 h at 1.5x its highest reading is about 0.5 kWh
    fill(db, 2, T0, 20, 40.0)
    back = T0 + 20 * 60 + 8 * 3600
    fill(db, 2, back, 20, 40.0, spikes={back: 2300.0})
    roll(db, back + 3 * 3600)
    events = energycheck.scan(db, MAX_W)
    assert len(events) == 1 and events[0]["device"] == "Dryer" and events[0]["limit_wh"] < 700


def test_energy_that_does_not_match_the_power_is_found_where_there_are_readings(db):
    # a plug that once ran at 800 W (so its ceiling is high), then 120 W, with 25 Wh landing in one minute:
    # under every ceiling, but the readings of that minute add up to 2 Wh
    fill(db, 1, T0, 20, 800.0)
    spike_at = T0 + 20 * 60 + 600
    fill(db, 1, T0 + 20 * 60, 40, 120.0, spikes={spike_at: 25.0})
    roll(db, T0 + 4 * 3600)
    db.execute("DELETE FROM readings")                      # only the minute and 15 minute layers are left
    events = energycheck.scan(db, MAX_W)
    assert len(events) == 1 and events[0]["power_wh"] is not None and events[0]["power_wh"] < 5
    assert events[0]["recorded_wh"] > 25


def test_honest_energy_that_matches_the_power_is_left_alone(db):
    fill(db, 1, T0, 20, 800.0)
    fill(db, 1, T0 + 20 * 60, 40, 120.0)
    # a kettle for a few minutes: power and energy rise together
    fill(db, 1, T0 + 60 * 60, 10, 2200.0)
    roll(db, T0 + 4 * 3600)
    assert energycheck.scan(db, MAX_W) == []


def test_a_repair_asked_for_a_value_that_is_fine_changes_nothing(db):
    fill(db, 1, T0, 30)
    roll(db, T0 + 3600)
    before = totals(db, 1)
    out = energycheck.repair(db, MAX_W, {f"1:{T0}"})
    assert out["repaired"] == 0 and totals(db, 1) == before


def test_safety_copy_is_a_readable_database_and_old_copies_are_dropped(db, tmp_path):
    folder = tmp_path / "copies"
    paths = [energycheck.safety_copy(db, folder, now=1_790_000_000 + i) for i in range(5)]
    left = sorted(folder.glob("*.sqlite"))
    assert len(left) == energycheck.KEEP_COPIES and left[-1] == paths[-1]
    copy = Database(left[-1])
    assert [d["name"] for d in copy.list_devices()] == ["Printer", "Dryer"]
