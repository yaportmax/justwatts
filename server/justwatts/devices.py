"""Device hub: the server owns the trainer and HR strap, so a page reload never drops them.

Bluetooth runs in its own asyncio thread via `bleak` (optional extra [ble]). The hub remembers the
last devices in <data>/devices.json and reconnects to them at startup and after any drop, forever,
until the user disconnects. Set JUSTWATTS_BLE=off to disable Bluetooth entirely (tests do).
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import threading
import time
from pathlib import Path
from typing import Any, Callable

from . import ftms


def ble_enabled_by_env() -> bool:
    from .config import env
    return (env("BLE", "on") or "on").lower() not in ("off", "0", "false", "no")


class HRNotReady(Exception):
    """The strap is connected but does not offer the heart rate service yet."""


class ShifterLocked(Exception):
    """A Zwift Ride on newer firmware hides its service until the Zwift app unlocks it (for about a day)."""


SHIFTER_LOCKED = ("Zwift Ride locked. Open the Zwift app (free login), pair the Ride there, close Zwift, "
                  "then it connects here for about 24 hours.")
KINDS = ("trainer", "hr", "shifter")


class Readings:
    def __init__(self):
        self.power = 0.0
        self.cadence = 0.0
        self.speed = 0.0
        self.hr = 0
        self.last = 0.0      # monotonic time of the last trainer data
        self.hr_last = 0.0   # monotonic time of the last HR value
        self.hr_src: str | None = None  # strap name, 'hub' (trainer relayed), 'sim', or None


class DeviceHub:
    def __init__(self, store: Path | None = None, ble_enabled: bool | None = None, ble: Any = None,
                 clock: Callable[[], float] = time.monotonic, log: Callable[[str], None] | None = None,
                 backoff: float = 1.0, cp_timeout: float = 1.5):
        self.store = store
        self.ble_enabled = ble_enabled_by_env() if ble_enabled is None else ble_enabled
        self._ble = ble  # injectable module with BleakClient / BleakScanner (tests pass a fake)
        self.clock = clock
        self.log = log or (lambda m: None)
        self.r = Readings()
        self.mode = "none"  # none | wait | ble | sim
        self.sim_w = None  # simulated rider power; None follows the target
        self.trainer: dict | None = None  # {address, name}
        self.hr: dict | None = None
        self.hr_connected = False
        self.hr_state: str | None = None  # connecting | waiting_heartbeat | connected
        self.shifter: dict | None = None  # Zwift Ride (left controller)
        self.shifter_state: str | None = None  # connecting | connected | locked
        self.gear = ftms.NEUTRAL_GEAR   # virtual gear, applied to grade commands
        self.shift_net = 0              # shifter presses while not riding by grade: the engine turns them into +/-
        self._held = 0                  # Zwift Ride buttons held in the last report
        self.error: str | None = None
        self._want: dict | None = None
        self._sent: str | None = None
        self._busy = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._tclient = None
        self._hclient = None
        self._sclient = None
        self._wanted = {"trainer": False, "hr": False, "shifter": False}
        self._tasks: dict[str, asyncio.Task] = {}
        self.backoff = backoff        # scales every reconnect/retry delay (tests use a tiny value)
        self.cp_timeout = cp_timeout  # seconds to wait for a control point indication
        self.reassert_s = 10.0        # resend the current target this often: heals lost or misreported writes
        self._sent_at = 0.0
        self._cp_pending: tuple[int, asyncio.Event, list] | None = None
        self._drop_events: dict[str, asyncio.Event] = {}
        self.stats = {"connects": 0, "drops": 0, "cp_writes": 0, "cp_retries": 0, "cp_failures": 0,
                      "cp_no_indication": 0, "cp_rejected": 0, "stale_events": 0, "reasserts": 0}

    # ---------- lifecycle ----------
    def ble_module(self):
        if self._ble is None:
            if not self.ble_enabled:
                raise RuntimeError("Bluetooth is disabled (JUSTWATTS_BLE=off)")
            try:
                import bleak
            except ImportError as e:
                raise RuntimeError("bleak not installed: pip install 'justwatts[ble]'") from e
            self._ble = bleak
        return self._ble

    def start(self) -> None:
        """Start the BLE thread and reconnect to remembered devices."""
        if not self.ble_enabled or self._thread:
            return
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="ble", daemon=True)
        self._thread.start()
        saved = self._load()
        for kind in KINDS:
            if saved.get(kind):
                setattr(self, kind, saved[kind])
                self._wanted[kind] = True
                if kind == "trainer":
                    self.mode = "wait"  # before spawning: a fast connect must not be overwritten
                elif kind == "hr":
                    self.hr_state = "connecting"
                else:
                    self.shifter_state = "connecting"
                self._spawn(kind)

    def stop(self) -> None:
        if self._loop:
            async def close():
                for t in list(self._tasks.values()):
                    t.cancel()
                self._tasks.clear()
                for c in (self._tclient, self._hclient, self._sclient):
                    try:
                        if c is not None:
                            await c.disconnect()
                    except Exception:  # noqa: BLE001
                        pass
            try:
                asyncio.run_coroutine_threadsafe(close(), self._loop).result(5)
            except Exception:  # noqa: BLE001
                pass
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._thread = None
            self._loop = None

    def _run(self, coro, timeout: float):
        if not self._loop:
            raise RuntimeError("Bluetooth is disabled (JUSTWATTS_BLE=off)" if not self.ble_enabled else "BLE thread not started")
        return asyncio.run_coroutine_threadsafe(coro, self._loop).result(timeout)

    # ---------- persistence ----------
    def _load(self) -> dict:
        try:
            return json.loads(self.store.read_text(encoding="utf-8")) if self.store else {}
        except (OSError, ValueError):
            return {}

    def _save(self) -> None:
        if not self.store:
            return
        self.store.parent.mkdir(parents=True, exist_ok=True)
        data = {k: getattr(self, k) if self._wanted[k] else None for k in KINDS}
        tmp = self.store.with_suffix(".tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(tmp, self.store)

    # ---------- public API (called from HTTP threads) ----------
    def status(self) -> dict:
        now = self.clock()
        hr_on = bool(self.r.hr_src) and now - self.r.hr_last < 5
        return {"trainer": self.mode, "trainer_name": (self.trainer or {}).get("name") if self.mode != "sim" else "Simulated",
                "trainer_address": (self.trainer or {}).get("address"),
                "hr": self.r.hr_src if hr_on else None, "hr_name": (self.hr or {}).get("name"),
                "hr_connected": self.hr_connected, "hr_waiting": bool(self.r.hr_src) and not hr_on,
                "hr_state": self.hr_state if self.hr else None, "sim_w": self.sim_w,
                "shifter_name": (self.shifter or {}).get("name") if self._wanted["shifter"] else None,
                "shifter_state": self.shifter_state if self._wanted["shifter"] else None,
                "gear": self.gear, "ble": self.ble_enabled, "error": self.error}

    def scan(self, kind: str = "trainer", timeout: float = 5.0) -> list[dict]:
        svc = ftms.FTMS_SERVICE if kind == "trainer" else ftms.HR_SERVICE
        ble = self.ble_module()

        def is_left_ride(adv, uuids) -> bool:
            mfr = (getattr(adv, "manufacturer_data", None) or {}).get(ftms.ZWIFT_MANUFACTURER_ID)
            if mfr:
                return mfr[0] == ftms.ZWIFT_RIDE_LEFT  # the right controller reports through the left one
            return ftms.ZWIFT_RIDE_SERVICE in uuids  # no manufacturer data on this OS: list it anyway

        async def go():
            found = await ble.BleakScanner.discover(timeout=timeout, return_adv=True)
            out = []
            for dev, adv in found.values():
                uuids = [u.lower() for u in (adv.service_uuids or [])]
                if (is_left_ride(adv, uuids) if kind == "shifter" else svc in uuids):
                    out.append({"address": dev.address, "name": dev.name or adv.local_name or dev.address,
                                "rssi": getattr(adv, "rssi", None)})
            return sorted(out, key=lambda d: -(d["rssi"] or -999))
        return self._run(go(), timeout + 10)

    def connect(self, kind: str, address: str, name: str | None = None) -> None:
        """Remember and connect. Returns once the first attempt finishes (reconnects continue in background)."""
        if kind == "trainer" and self.mode == "sim":
            self.set_sim(False)
        info = {"address": address, "name": name or address}
        setattr(self, kind, info)
        self._wanted[kind] = True
        self._save()
        if kind == "trainer":
            self.mode = "wait"
        elif kind == "hr":
            self.hr_state = "connecting"
        else:
            self.shifter_state = "connecting"
        self.error = None
        self._spawn(kind)

    def disconnect(self, kind: str) -> None:
        self._wanted[kind] = False
        self._save()
        task = self._tasks.pop(kind, None)
        client = self._client(kind)

        async def go():
            if task:
                task.cancel()
            if client is not None:
                try:
                    await client.disconnect()
                except Exception:  # noqa: BLE001
                    pass
        if self._loop:
            try:
                self._run(go(), 10)
            except Exception:  # noqa: BLE001
                pass
        if kind == "trainer":
            self._tclient = None
            if self.mode != "sim":
                self.mode = "none"
            self.r.power = self.r.cadence = self.r.speed = 0
            if self.r.hr_src == "hub":
                self.r.hr_src = None
        elif kind == "shifter":
            self._sclient = None
            self.shifter_state = None
            self._held = 0
        else:
            self._hclient = None
            self.hr_connected = False
            self.hr_state = None
            if self.r.hr_src not in ("hub", "sim"):
                self.r.hr_src = None

    def set_sim(self, on: bool, w=...) -> None:
        r = self.r
        if w is not ...:
            self.sim_w = None if w is None else max(0, min(1500, round(float(w))))
        if on:
            if self.mode in ("ble", "wait"):
                self.disconnect("trainer")
            self.mode = "sim"
            r.hr_src = "sim"
        elif self.mode == "sim":
            self.mode = "none"
            r.power = r.cadence = r.speed = 0
            if r.hr_src == "sim":
                r.hr_src = None
                r.hr = 0

    def want(self, cmd: dict) -> None:
        """Latest wanted trainer command ({'k': 'erg', 'w': W} or {'k': 'sim', 'g': grade}); coalesced."""
        self._want = cmd
        if self._loop and self.mode == "ble":
            self._loop.call_soon_threadsafe(lambda: asyncio.ensure_future(self._pump()))

    @property
    def wanted_cmd(self) -> dict | None:
        return self._want

    def set_gear(self, gear: int) -> None:
        gear = max(1, min(ftms.GEARS, int(gear)))
        if gear != self.gear:
            self.gear = gear
            if self._loop and self.mode == "ble":
                self._loop.call_soon_threadsafe(lambda: asyncio.ensure_future(self._pump()))

    def shift(self, steps: int) -> None:
        """Shifter presses (+ harder, - easier). Riding by grade they move the virtual gear at once;
        in ERG or level mode the engine turns them into its +/- (it reads shift_net every tick)."""
        if not steps:
            return
        if (self._want or {"k": "sim"})["k"] == "sim":
            gear = max(1, min(ftms.GEARS, self.gear + steps))
            if gear != self.gear:
                self.gear = gear
                if self._loop and self.mode == "ble":
                    self._loop.call_soon_threadsafe(lambda: asyncio.ensure_future(self._pump()))
        else:
            self.shift_net += steps

    def _client(self, kind: str):
        return {"trainer": self._tclient, "hr": self._hclient, "shifter": self._sclient}[kind]

    def _set_client(self, kind: str, c) -> None:
        setattr(self, {"trainer": "_tclient", "hr": "_hclient", "shifter": "_sclient"}[kind], c)

    # ---------- BLE internals (run on the BLE loop) ----------
    def _spawn(self, kind: str) -> None:
        if not self._loop:
            return

        def mk():
            old = self._tasks.get(kind)
            if old and not old.done():
                return
            self._tasks[kind] = asyncio.ensure_future(self._keep(kind))
        self._loop.call_soon_threadsafe(mk)

    async def _keep(self, kind: str) -> None:
        """Connect, then reconnect after every drop until the user disconnects."""
        tries = 0
        wake = self._drop_events.setdefault(kind, asyncio.Event())
        while self._wanted[kind]:
            client = self._client(kind)
            if client is not None and client.is_connected:
                try:  # a disconnect callback wakes us at once; the timeout also catches silent drops
                    await asyncio.wait_for(wake.wait(), 1.0)
                except asyncio.TimeoutError:
                    pass
                wake.clear()
                continue
            try:
                await {"trainer": self._connect_trainer, "hr": self._connect_hr, "shifter": self._connect_shifter}[kind]()
                tries = 0
                self.error = None
            except asyncio.CancelledError:
                raise
            except HRNotReady:
                self.error = None
                await asyncio.sleep(3 * self.backoff)  # rediscover services every few seconds
            except ShifterLocked:
                await self._teardown(kind)
                self.error = SHIFTER_LOCKED
                self.shifter_state = "locked"
                await asyncio.sleep(10 * self.backoff)  # try again: the rider may unlock it in Zwift meanwhile
            except Exception as e:  # noqa: BLE001 - keep trying, report the reason
                tries += 1
                self.error = f"{kind}: {e}"[:200]
                await self._teardown(kind)  # never keep a half set-up client around
                if kind == "trainer" and self.mode != "sim":
                    self.mode = "wait"
                if kind == "hr":
                    self.hr_state = "connecting"
                if kind == "shifter":
                    self.shifter_state = "connecting"
                delay = min(10.0, 0.5 * 2 ** min(tries, 5)) * (0.75 + 0.5 * random.random())
                await asyncio.sleep(delay * self.backoff)

    async def _teardown(self, kind: str) -> None:
        c = self._client(kind)
        self._set_client(kind, None)
        if c is not None:
            try:
                await c.disconnect()
            except Exception:  # noqa: BLE001
                pass

    def _lost(self, kind: str):
        def cb(client):
            current = self._client(kind)
            if current is not None and client is not current:
                self.stats["stale_events"] += 1
                return  # an old client reporting late; the current link is fine
            self.stats["drops"] += 1
            self.log(f"{kind} disconnected")
            ev = self._drop_events.get(kind)
            if ev is not None:
                ev.set()
            if kind == "trainer":
                self._sent = None
                if self.mode == "ble":
                    self.mode = "wait" if self._wanted["trainer"] else "none"
            elif kind == "shifter":
                self._held = 0
                if self._wanted["shifter"]:
                    self.shifter_state = "connecting"
            else:
                self.hr_connected = False
                if self._wanted["hr"]:
                    self.hr_state = "connecting"
        return cb

    async def _connect_trainer(self) -> None:
        ble = self.ble_module()
        await self._teardown("trainer")
        c = ble.BleakClient(self.trainer["address"], disconnected_callback=self._lost("trainer"), timeout=15)
        self._tclient = c
        await c.connect()

        def on_data(_s, data):
            if c is not self._tclient:
                return  # notification from a client we already replaced
            try:
                d = ftms.parse_indoor_bike_data(data)
            except Exception:  # noqa: BLE001 - malformed packet
                return
            r = self.r
            r.speed = d.get("speed_kmh", r.speed)
            r.cadence = d.get("cadence", r.cadence)
            r.power = d.get("power", r.power)
            if d.get("hr") and (not r.hr_src or r.hr_src == "hub"):
                r.hr, r.hr_last, r.hr_src = d["hr"], self.clock(), "hub"
            r.last = self.clock()

        def on_cp(_s, data):
            if c is not self._tclient or not self._loop:
                return
            v = bytes(data)
            self._loop.call_soon_threadsafe(self._on_cp_response, v)

        await c.start_notify(ftms.INDOOR_BIKE_DATA, on_data)
        await c.start_notify(ftms.CONTROL_POINT, on_cp)
        if not await self._cp(ftms.cp_request_control()):
            raise RuntimeError("trainer refused control")
        await self._cp(ftms.cp_start())
        self._sent = None  # re-apply the current target on every (re)connect
        if self.mode != "sim":
            self.mode = "ble"
        self.stats["connects"] += 1
        self.log(f"trainer connected: {self.trainer.get('name')}")
        await self._pump()

    def _on_cp_response(self, v: bytes) -> None:
        """Response indication: 0x80, request opcode, result (0x01 success)."""
        if len(v) < 3 or v[0] != ftms.OP_RESPONSE:
            return
        pend = self._cp_pending
        if pend and pend[0] == v[1]:
            pend[2][0] = v[2]
            pend[1].set()
        elif v[2] == ftms.RESULT_CONTROL_NOT_PERMITTED:  # unsolicited: the trainer dropped our control
            self._sent = None
            asyncio.ensure_future(self._recontrol())

    async def _cp(self, data: bytes, retries: int = 3) -> bool:
        """Write a control point command and check the trainer's response; retry on failure.
        A write the trainer acknowledged but never answered counts as done (some trainers skip
        indications); explicit failures and write errors are retried with a short backoff."""
        for attempt in range(retries):
            c = self._tclient
            if c is None or not c.is_connected:
                return False
            ev, box = asyncio.Event(), [None]
            self._cp_pending = (data[0], ev, box)
            self.stats["cp_writes"] += 1
            if attempt:
                self.stats["cp_retries"] += 1
            try:
                await asyncio.wait_for(c.write_gatt_char(ftms.CONTROL_POINT, data, response=True), 5)
            except Exception as e:  # noqa: BLE001
                self.log(f"control point write failed: {e}")
                await asyncio.sleep(0.2 * (attempt + 1) * self.backoff)
                continue
            try:
                await asyncio.wait_for(ev.wait(), self.cp_timeout)
            except asyncio.TimeoutError:
                self.stats["cp_no_indication"] += 1
                return True
            finally:
                self._cp_pending = None
            res = box[0]
            if res == 0x01:
                return True
            if res in (0x02, 0x03):  # op code not supported / invalid parameter: retrying will not help
                self.stats["cp_rejected"] += 1
                self.log(f"trainer rejected {data.hex()} (result {res})")
                return True
            if res == ftms.RESULT_CONTROL_NOT_PERMITTED and data[0] != ftms.OP_REQUEST_CONTROL:
                await self._cp(ftms.cp_request_control(), retries=1)
            await asyncio.sleep(0.2 * (attempt + 1) * self.backoff)
        self.stats["cp_failures"] += 1
        return False

    async def _connect_hr(self) -> None:
        ble = self.ble_module()
        await self._teardown("hr")
        c = ble.BleakClient(self.hr["address"], disconnected_callback=self._lost("hr"), timeout=15)
        self._hclient = c
        await c.connect()
        name = self.hr.get("name") or "strap"

        def on_hr(_s, data):
            if c is not self._hclient:
                return
            try:
                self.r.hr = ftms.parse_hr_measurement(data)
            except Exception:  # noqa: BLE001
                return
            self.r.hr_last = self.clock()
            if self.r.hr_src in (None, "hub", name):
                self.r.hr_src = name

        self.hr_state = "connecting"
        try:
            await c.start_notify(ftms.HR_MEASUREMENT, on_hr)
        except Exception as e:  # noqa: BLE001
            # Some straps (seen on a Wahoo TRACKR) only expose the HR service once they detect a
            # heartbeat. Drop the link and rediscover in a few seconds instead of failing.
            self.hr_state = "waiting_heartbeat"
            try:
                await c.disconnect()
            except Exception:  # noqa: BLE001
                pass
            self._hclient = None
            raise HRNotReady(f"strap found, waiting for heartbeat ({e})") from None
        self.hr_connected = True
        self.hr_state = "connected"
        self.r.hr_src = name
        self.log(f"HR connected: {name}")

    async def _connect_shifter(self) -> None:
        """Zwift Ride: subscribe, then write "RideOn"; button reports arrive as notifications."""
        ble = self.ble_module()
        await self._teardown("shifter")
        c = ble.BleakClient(self.shifter["address"], disconnected_callback=self._lost("shifter"), timeout=15)
        self._sclient = c
        await c.connect()
        uuids = {str(s.uuid).lower() for s in (getattr(c, "services", None) or [])}
        if uuids and not uuids & {ftms.ZWIFT_RIDE_SERVICE, ftms.ZWIFT_SERVICE_OLD}:
            raise ShifterLocked()
        self._held = 0

        def on_buttons(_s, data):
            if c is not self._sclient:
                return
            held = ftms.parse_ride_buttons(data)
            if held is None:
                return
            steps = ftms.ride_shift(held, self._held)
            self._held = held
            self.shift(steps)

        await c.start_notify(ftms.ZWIFT_ASYNC, on_buttons)
        await c.start_notify(ftms.ZWIFT_SYNC_TX, lambda _s, _d: None)  # the "RideOn" answer
        await c.write_gatt_char(ftms.ZWIFT_SYNC_RX, ftms.RIDE_ON, response=False)
        self.shifter_state = "connected"
        self.log(f"shifters connected: {self.shifter.get('name')}")

    async def _recontrol(self) -> None:
        await self._cp(ftms.cp_request_control(), retries=2)
        self._sent = None
        await self._pump()

    async def _pump(self) -> None:
        """Send the latest wanted target (coalesced). Only a confirmed write counts as sent."""
        if self._busy or self.mode != "ble" or not self._want:
            return
        key = self._key()
        if key == self._sent:
            if self.clock() - self._sent_at < self.reassert_s:
                return
            self.stats["reasserts"] += 1  # same target again: FTMS answers do not echo values, so re-send now and then
        self._busy = True
        ok = False
        try:
            want, key = self._want, self._key()
            ok = await self._cp(ftms.cp_command(want, self.gear))
            if ok:
                self._sent = key
                self._sent_at = self.clock()
        finally:
            self._busy = False
        if not ok:
            if self.mode == "ble":  # try again shortly; a newer target may replace this one
                self._loop.call_later(1.0 * self.backoff, lambda: asyncio.ensure_future(self._pump()))
            return
        if self._key() != self._sent:
            await self._pump()

    def _key(self) -> str:
        """What is on the trainer: the wanted command, and the gear when it is a grade."""
        w = self._want or {}
        return json.dumps({**w, "gear": self.gear} if w.get("k") == "sim" else w, sort_keys=True)
