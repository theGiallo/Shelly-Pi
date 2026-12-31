import pytest

from app.monitor import checked_delta, energy_delta, plausible_wh
from app.shelly import ShellyError, parse_status


def test_parses_switch_component():
    st = {
        "switch:0": {
            "id": 0, "output": True, "apower": 61.5, "voltage": 229.8, "current": 0.268,
            "freq": 50.0, "aenergy": {"total": 1234.567}, "temperature": {"tC": 35.2},
        },
        "wifi": {"rssi": -61},
    }
    s = parse_status(st)
    assert s.output is True
    assert s.power_w == 61.5 and s.voltage == 229.8 and s.current == 0.268
    assert s.energy_wh == 1234.567 and s.temp_c == 35.2 and s.rssi == -61


def test_missing_optional_fields_are_none():
    s = parse_status({"switch:0": {"output": False}})
    assert s.output is False
    assert s.power_w is None and s.energy_wh is None and s.temp_c is None and s.rssi is None


def test_falls_back_to_pm1_component():
    st = {"switch:0": {"output": True}, "pm1:0": {"apower": 12.0, "aenergy": {"total": 5.0}}}
    s = parse_status(st)
    assert s.power_w == 12.0 and s.energy_wh == 5.0


def test_garbage_values_do_not_crash():
    s = parse_status({"switch:0": {"output": True, "apower": "n/a", "aenergy": None, "temperature": None}})
    assert s.power_w is None and s.energy_wh is None and s.temp_c is None


def test_no_switch_component_is_an_error():
    with pytest.raises(ShellyError):
        parse_status({"wifi": {}})


@pytest.mark.parametrize(
    "prev,cur,expected",
    [(None, 10.0, 0.0), (10.0, None, 0.0), (10.0, 12.5, 2.5), (10.0, 10.0, 0.0),
     (500.0, 3.0, 3.0)],  # counter reset: use the new value
)
def test_energy_delta(prev, cur, expected):
    assert energy_delta(prev, cur) == expected


def test_a_plug_cannot_use_more_than_its_rating_between_two_readings():
    # 4 kW for 10 s is 11 Wh: a normal reading passes untouched
    assert checked_delta(100.0, 105.0, 10.0, 500.0, 4000) == (5.0, False)
    # a counter that comes back slightly lower looks like a reset: the whole total (9.5 kWh) would be counted
    d, glitch = checked_delta(9500.0, 9499.0, 10.0, 200.0, 4000)
    assert glitch and d == pytest.approx(200.0 * 10 / 3600)
    # a counter that jumps up by kWh in seconds is just as impossible
    d, glitch = checked_delta(100.0, 9600.0, 10.0, 200.0, 4000)
    assert glitch and d < 1
    # after a long outage the plug can honestly have used a lot: 2 h at 1 kW is fine
    assert checked_delta(0.0, 2000.0, 7200.0, 0.0, 4000) == (2000.0, False)
    # nothing is known about the elapsed time: the plain rule
    assert checked_delta(500.0, 3.0, None, 5.0, 4000) == (3.0, False)
    assert plausible_wh(3600, 4000) > 4000


def test_a_real_reset_just_after_a_restart_is_still_counted():
    # the plug restarted and started counting from zero: 3 Wh since then is what was used
    assert checked_delta(500.0, 3.0, 10.0, 100.0, 4000) == (3.0, False)


def test_a_long_gap_does_not_hide_a_lifetime_total_counted_at_once():
    # three hours without readings, 120 W before and after: 4 kW would allow 12 kWh, the readings allow about 3
    d, glitch = checked_delta(9500.0, 9499.0, 3 * 3600.0, 120.0, 4000, 120.0)
    assert glitch and d < 3.5 * 1000
    # a plug that really worked hard in the gap (700 W around it) keeps its 1.5 kWh
    assert checked_delta(0.0, 1500.0, 3 * 3600.0, 700.0, 4000, 700.0) == (1500.0, False)


def test_a_counter_that_falls_after_a_long_gap_is_judged_by_the_plugs_own_peak():
    # 40 W dryer, 9 h unseen, counter fell and the 2.3 kWh total would be counted whole
    d, glitch = checked_delta(2300.0, 2299.0, 9 * 3600.0, 40.0, 4000, 40.0, 100.0)
    assert glitch and d < 1
    # a counter that only rises is honest energy even if it is more than the peak suggests
    assert checked_delta(100.0, 2300.0, 9 * 3600.0, 40.0, 4000, 40.0, 100.0) == (2200.0, False)
    # a true reset to a small value is still counted
    assert checked_delta(2300.0, 5.0, 9 * 3600.0, 40.0, 4000, 40.0, 100.0) == (5.0, False)
