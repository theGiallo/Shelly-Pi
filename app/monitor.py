"""Polling, buffering and live events.

Every plug is polled by its own task. Samples are kept in RAM and written to
SQLite in one transaction every `flush_interval` seconds (so the SD card sees
a few writes per flush, not one per poll). A power cut loses at most that
window, which is fine for this project.

Samples are stamped on the monotonic clock when taken and converted to wall
time at flush. So if the wall clock is wrong at boot (no RTC / dead battery),
nothing is written until the time has been set, and then the held samples get
the right timestamps.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from . import lan, leases, rollup
from .clock import ClockGuard
from .config import Settings
from .db import Database
from .shelly import Sample, ShellyClient, ShellyError

log = logging.getLogger(__name__)


@dataclass
class Live:
    online: bool = False
    fails: int = 0
    error: str | None = None
    last_ok_mono: float | None = None
    sample: Sample = field(default_factory=Sample)

    def to_dict(self, device_id: int, now_mono: float) -> dict[str, Any]:
        s = self.sample
        return {
            "id": device_id,
            "online": self.online,
            "error": self.error,
            "age": None if self.last_ok_mono is None else round(now_mono - self.last_ok_mono, 1),
            "output": s.output,
            "power_w": s.power_w,
            "voltage": s.voltage,
            "current": s.current,
            "freq": s.freq,
            "temp_c": s.temp_c,
            "energy_wh": s.energy_wh,
            "rssi": s.rssi,
        }


@dataclass
class Pending:
    device_id: int
    mono: float
    sample: Sample
    e_delta: float


def energy_delta(prev: float | None, cur: float | None) -> float:
    """Wh used since the previous counter reading. A decrease means the plug's
    counter was reset, so the new value is what was used since then."""
    if cur is None or prev is None:
        return 0.0
    d = cur - prev
    return d if d >= 0 else cur


PEAKS = (
    # the most a plug has averaged over any 15 minutes (a start-up spike of one second doesn't count);
    # a plug with only minute averages so far is judged by those
    "SELECT device_id, MAX(a) FROM ("
    "SELECT device_id, p_sum * 1.0 / n AS a FROM rollup_15m WHERE n > 0 "
    "UNION ALL SELECT device_id, p_sum * 1.0 / n FROM rollup_1m WHERE n > 0 "
    "AND device_id NOT IN (SELECT device_id FROM rollup_15m)) GROUP BY device_id"
)


def plausible_wh(seconds: float, max_w: float) -> float:
    """The most energy a plug rated for `max_w` can have used in `seconds`, with room for timing jitter."""
    return max_w * (max(seconds, 0.0) + 2.0) / 3600.0 * 1.1 + 1.0


def plausible_from_power(seconds: float, *powers: float | None) -> float:
    """The most that fits the power readings on either side of `seconds` without a reading.

    A plug that draws 120 W before and after a three hour gap did not use 9 kWh in it, even though it is
    rated for far more. The readings can't see a short burst in the gap, so this allows three times the
    larger one and at least 1 kW."""
    seen = max([p for p in powers if p is not None] or [0.0])
    return max(1000.0, 3.0 * seen) * (max(seconds, 0.0) + 2.0) / 3600.0 * 1.1 + 1.0


def plausible_from_peak(seconds: float, peak_w: float | None) -> float | None:
    """The most a plug can have used in `seconds` if it never draws more than 1.5 times the most it was
    ever seen drawing. None when no peak is known."""
    if not peak_w or peak_w <= 0:
        return None
    return max(50.0, 1.5 * peak_w) * (max(seconds, 0.0) + 2.0) / 3600.0 * 1.1 + 1.0


def checked_delta(
    prev: float | None, cur: float | None, elapsed: float | None, power_w: float | None, max_w: float,
    prev_power_w: float | None = None, peak_w: float | None = None,
) -> tuple[float, bool]:
    """energy_delta, unless it is more than a plug could have used in `elapsed` seconds.

    That happens when a plug restarts and reports a counter slightly below the last one: it looks like a
    reset, so the whole lifetime total would be counted as used at once. Then the energy is estimated
    from the power reading instead, and the flag says so."""
    d = energy_delta(prev, cur)
    if elapsed is None:
        return d, False
    limit = min(plausible_wh(elapsed, max_w), plausible_from_power(elapsed, power_w, prev_power_w))
    if prev is not None and cur is not None and cur < prev:
        # the counter went backwards, which is how a restart looks: here the plug's own record of what it
        # ever drew is the yardstick (a real unseen burst makes the counter rise, never fall)
        by_peak = plausible_from_peak(elapsed, peak_w)
        if by_peak is not None:
            limit = min(limit, by_peak)
    if d <= limit:
        return d, False
    estimate = max(power_w or 0.0, 0.0) * min(max(elapsed, 0.0), 60.0) / 3600.0
    return min(estimate, limit), True


class Monitor:
    def __init__(
        self, settings: Settings, db: Database, shelly: ShellyClient, clock: ClockGuard,
        mono: Callable[[], float] = time.monotonic,
    ):
        self.settings = settings
        self.db = db
        self.shelly = shelly
        self.clock = clock
        self._mono = mono

        self.devices: dict[int, dict[str, Any]] = {}
        self.live: dict[int, Live] = {}
        self.energy_last: dict[int, float | None] = {}
        self.energy_last_at: dict[int, float] = {}     # monotonic time of that counter reading
        self.power_last: dict[int, float | None] = {}  # the power read with it
        self.power_peak: dict[int, float] = {}         # the most each plug has been seen drawing
        self._last_stored: dict[int, int] = {}         # wall time of each plug's newest stored reading at start-up
        self.buffer: list[Pending] = []
        self._inflight: list[Pending] = []
        self._flush_lock = asyncio.Lock()
        self._tasks: dict[int, asyncio.Task] = {}
        self._bg: list[asyncio.Task] = []
        self.subscribers: set[asyncio.Queue] = set()
        self.last_maintenance: dict[str, Any] = {}
        self.last_flush_error: str | None = None

    # ---- lifecycle ---------------------------------------------------------

    async def start(self) -> None:
        self._last_stored = dict(await asyncio.to_thread(
            self.db.query, "SELECT device_id, MAX(ts) FROM readings GROUP BY device_id"))
        for dev_id, peak in await asyncio.to_thread(self.db.query, PEAKS):
            self.power_peak[dev_id] = peak or 0.0
        for dev in await asyncio.to_thread(self.db.list_devices):
            self.add_device(dev)
        self._bg = [
            asyncio.create_task(self._flush_loop(), name="flush"),
            asyncio.create_task(self._maintenance_loop(), name="maintenance"),
        ]

    async def stop(self) -> None:
        tasks = [*self._bg, *self._tasks.values()]
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._bg, self._tasks = [], {}
        try:
            await self.flush()
        except Exception:  # noqa: BLE001
            log.exception("final flush failed")

    # ---- devices -----------------------------------------------------------

    def add_device(self, dev: dict[str, Any]) -> None:
        dev_id = dev["id"]
        self.devices[dev_id] = dict(dev)
        self.live.setdefault(dev_id, Live())
        self.energy_last.setdefault(dev_id, dev.get("last_energy_wh"))
        if dev.get("enabled", True) and dev_id not in self._tasks:
            self._tasks[dev_id] = asyncio.create_task(
                self._device_loop(dev_id), name=f"poll-{dev_id}"
            )

    def update_device(self, dev: dict[str, Any]) -> None:
        dev_id = dev["id"]
        self.devices[dev_id] = dict(dev)
        task = self._tasks.get(dev_id)
        if dev.get("enabled", True):
            if task is None or task.done():
                self._tasks[dev_id] = asyncio.create_task(
                    self._device_loop(dev_id), name=f"poll-{dev_id}"
                )
        elif task is not None:
            task.cancel()
            self._tasks.pop(dev_id, None)
            self.live[dev_id] = Live()
        self.publish({"type": "devices"})

    async def remove_device(self, dev_id: int) -> None:
        task = self._tasks.pop(dev_id, None)
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.devices.pop(dev_id, None)
        self.live.pop(dev_id, None)
        self.energy_last.pop(dev_id, None)
        self.energy_last_at.pop(dev_id, None)
        self.power_last.pop(dev_id, None)
        self.power_peak.pop(dev_id, None)
        self.buffer = [p for p in self.buffer if p.device_id != dev_id]
        self.publish({"type": "devices"})

    # ---- polling -----------------------------------------------------------

    async def _device_loop(self, dev_id: int) -> None:
        # Spread the first polls out so ten plugs don't all fire in the same instant.
        await asyncio.sleep((dev_id % 10) * 0.25)
        while dev_id in self.devices:
            try:
                await self.poll_once(dev_id)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("poll of device %s crashed", dev_id)
            live = self.live.get(dev_id)
            base = self.settings.poll_interval
            delay = base if not live or live.fails == 0 else min(base * (1 + live.fails), 30.0)
            await asyncio.sleep(delay)

    async def poll_once(self, dev_id: int) -> Live:
        dev = self.devices[dev_id]
        live = self.live[dev_id]
        try:
            sample = await self.shelly.status(dev["ip"], dev["switch_id"])
        except ShellyError as e:
            live.fails += 1
            live.error = str(e)
            if live.fails >= 2:
                live.online = False
            if live.fails in (3, 12):
                await self._reresolve(dev_id)
            self.publish({"type": "live", **live.to_dict(dev_id, self._mono())})
            return live

        now_m = self._mono()
        live.fails, live.error, live.online = 0, None, True
        live.last_ok_mono = now_m
        live.sample = sample
        elapsed = self._since_last_counter(dev_id, now_m)
        self.power_peak[dev_id] = max(self.power_peak.get(dev_id, 0.0), sample.power_w or 0.0)
        delta, glitch = checked_delta(
            self.energy_last.get(dev_id), sample.energy_wh, elapsed, sample.power_w, self.settings.max_plug_watts,
            self.power_last.get(dev_id), self.power_peak.get(dev_id))
        if glitch:
            log.warning(
                "%s: the energy counter went from %s to %s Wh in %.0f s, which a plug can't use; "
                "counted %.2f Wh from the power reading instead",
                dev["name"], self.energy_last.get(dev_id), sample.energy_wh, elapsed or 0, delta)
        if sample.energy_wh is not None:
            self.energy_last[dev_id] = sample.energy_wh
            self.energy_last_at[dev_id] = now_m
            self.power_last[dev_id] = sample.power_w
        self.buffer.append(Pending(dev_id, now_m, sample, delta))
        self._cap_buffer()
        self.publish({"type": "live", **live.to_dict(dev_id, now_m)})
        return live

    def _since_last_counter(self, dev_id: int, now_m: float) -> float | None:
        """Seconds since this plug's energy counter was last read, or None when that isn't known."""
        at = self.energy_last_at.get(dev_id)
        if at is not None:
            return now_m - at
        stored = self._last_stored.get(dev_id)          # first reading since start-up: go by the stored data
        if stored and self.clock.trusted:
            return max(0.0, self.clock.now() - stored)
        return None

    async def poll_now(self, dev_id: int) -> Live:
        return await self.poll_once(dev_id)

    async def _reresolve(self, dev_id: int) -> None:
        """The plug stopped answering: maybe DHCP gave it another address."""
        dev = self.devices.get(dev_id)
        if not dev or not leases.is_plain_ip(dev["ip"]):
            return
        if self.settings.router_mode:
            ip = await self._find_on_router_network(dev)
        else:
            ip = await asyncio.to_thread(leases.find_ip, self.settings.leases_file, dev["mac"])
        if ip and ip != dev["ip"]:
            log.info("device %s moved %s -> %s", dev_id, dev["ip"], ip)
            await asyncio.to_thread(self.db.update_device, dev_id, ip=ip)
            dev["ip"] = ip

    async def _find_on_router_network(self, dev: dict) -> str | None:
        """Ask for the plug by its name ('<id>.local') and check the answer really is that plug."""
        if not dev.get("shelly_id"):
            return None
        own = [f"{self.settings.ap_ip}/24"] if self.settings.ap_ip else []
        ip = await lan.resolve(dev["shelly_id"], exclude_nets=own)
        if not ip:
            return None
        try:
            info = await self.shelly.device_info(ip, timeout=2)
        except ShellyError:
            return None
        return ip if leases.normalize_mac(info.get("mac")) == dev["mac"] else None

    async def switch(self, dev_id: int, on: bool | None) -> Live:
        dev = self.devices[dev_id]
        if on is None:
            await self.shelly.switch_toggle(dev["ip"], dev["switch_id"])
        else:
            await self.shelly.switch_set(dev["ip"], dev["switch_id"], on)
        return await self.poll_once(dev_id)

    # ---- buffering and writing ----------------------------------------------

    def _cap_buffer(self) -> None:
        cap = self.settings.held_samples_max
        if len(self.buffer) > cap:
            drop = len(self.buffer) - cap * 9 // 10
            del self.buffer[:drop]
            log.warning("clock untrusted and buffer full: dropped %d oldest samples", drop)

    def _wall(self, mono: float, wall_now: float, mono_now: float) -> int:
        return int(round(wall_now - (mono_now - mono)))

    def pending_for(self, dev_id: int) -> list[tuple]:
        """Unflushed samples for charts: (ts, power, voltage, current, temp, output, e_delta).
        Empty while the clock is untrusted (their wall time is unknown)."""
        if not self.clock.trusted:
            return []
        wall, mono = self.clock.now(), self._mono()
        out = []
        for p in (*self._inflight, *self.buffer):
            if p.device_id == dev_id:
                s = p.sample
                out.append((self._wall(p.mono, wall, mono), s.power_w, s.voltage,
                            s.current, s.temp_c, s.output, p.e_delta))
        return out

    async def flush(self) -> int:
        async with self._flush_lock:
            if not self.buffer or not self.clock.trusted:
                return 0
            batch, self.buffer = self.buffer, []
            self._inflight = batch
            wall, mono = self.clock.now(), self._mono()
            rows = []
            for p in batch:
                s = p.sample
                rows.append((
                    p.device_id, self._wall(p.mono, wall, mono), s.power_w, s.voltage,
                    s.current, s.temp_c, s.energy_wh, p.e_delta,
                    None if s.output is None else int(s.output),
                ))
            try:
                n = await asyncio.to_thread(
                    self.db.insert_readings, rows, dict(self.energy_last)
                )
                await asyncio.to_thread(self.clock.note_good, max(r[1] for r in rows))
            except Exception as e:  # keep the samples, try again at the next flush
                self.buffer = batch + self.buffer
                self.last_flush_error = str(e)
                raise
            finally:
                self._inflight = []
            self.last_flush_error = None
            return n

    async def _flush_loop(self) -> None:
        while True:
            await asyncio.sleep(self.settings.flush_interval)
            try:
                await self.flush()
            except Exception:  # noqa: BLE001
                log.exception("flush failed")

    async def maintenance(self) -> dict[str, int]:
        """Flush, then roll up and prune. Skipped while the clock is untrusted."""
        await self.flush()
        if not self.clock.trusted:
            return {}
        now = int(self.clock.now())
        lag = int(self.settings.flush_interval) + 120
        stats = await asyncio.to_thread(
            rollup.run, self.db, now, lag,
            self.settings.raw_retention_days, self.settings.r1m_retention_days,
        )
        self.last_maintenance = {"at": now, **stats}
        return stats

    async def _maintenance_loop(self) -> None:
        await asyncio.sleep(30)
        while True:
            try:
                await self.maintenance()
            except Exception:  # noqa: BLE001
                log.exception("maintenance failed")
            await asyncio.sleep(self.settings.maintenance_interval)

    # ---- live events ---------------------------------------------------------

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=200)
        self.subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.subscribers.discard(q)

    def publish(self, event: dict[str, Any]) -> None:
        for q in list(self.subscribers):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass  # a stuck browser tab must not hold anything up

    def live_snapshot(self) -> dict[int, dict[str, Any]]:
        now = self._mono()
        return {i: l.to_dict(i, now) for i, l in self.live.items()}
