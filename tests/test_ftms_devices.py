"""FTMS/HR byte codecs and the device hub, driven through a fake bleak module (no Bluetooth)."""
import asyncio
import json
import struct
import time
from types import SimpleNamespace

import pytest

from justwatts import ftms
from justwatts.devices import DeviceHub


# ---------- codecs ----------
def ibd(flags, *fields):
    return struct.pack("<H", flags) + b"".join(fields)


def test_parse_indoor_bike_data_zwift_hub_style():
    # speed present (bit0 clear), cadence (bit2), power (bit6)
    d = ftms.parse_indoor_bike_data(ibd(0x0044, struct.pack("<H", 3125), struct.pack("<H", 180), struct.pack("<h", 250)))
    assert d == {"speed_kmh": 31.25, "cadence": 90.0, "power": 250}


def test_parse_indoor_bike_data_all_skipped_fields_and_hr():
    flags = 1 | 2 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | 512  # more-data set: no instantaneous speed
    data = ibd(flags, struct.pack("<H", 1), struct.pack("<H", 170), struct.pack("<H", 1), b"\x01\x02\x03",
               struct.pack("<h", 5), struct.pack("<h", -20), struct.pack("<h", 1), b"\x00" * 5, bytes([142]))
    d = ftms.parse_indoor_bike_data(data)
    assert d == {"cadence": 85.0, "power": 0, "hr": 142}  # negative power clamps to 0


def test_parse_hr_measurement():
    assert ftms.parse_hr_measurement(bytes([0x00, 150])) == 150
    assert ftms.parse_hr_measurement(bytes([0x01, 0x2C, 0x01])) == 300


def test_control_point_encoding():
    assert ftms.cp_request_control() == b"\x00" and ftms.cp_start() == b"\x07"
    assert ftms.cp_target_power(250) == bytes([0x05, 250, 0])
    assert ftms.cp_target_power(300) == bytes([0x05, 0x2C, 0x01])
    assert ftms.cp_target_power(5000) == bytes([0x05, 0xD0, 0x07])  # clamped to 2000
    assert ftms.cp_simulation(2.5) == bytes([0x11, 0, 0, 0xFA, 0x00, 40, 51])
    assert ftms.cp_simulation(-1) == bytes([0x11, 0, 0, 0x9C, 0xFF, 40, 51])
    assert ftms.cp_command({"k": "erg", "w": 100}) == bytes([0x05, 100, 0])
    assert ftms.cp_response_needs_control(bytes([0x80, 0x05, 0x05]))
    assert not ftms.cp_response_needs_control(bytes([0x80, 0x05, 0x01]))


# ---------- fake bleak ----------
class FakeBle:
    def __init__(self):
        self.clients = []
        self.fail_connects = 0
        self.ads = []
        outer = self

        class BleakClient:
            def __init__(self, address, disconnected_callback=None, timeout=30):
                self.address, self.cb, self.notify, self.writes = address, disconnected_callback, {}, []
                self.is_connected = False
                outer.clients.append(self)

            async def connect(self):
                if outer.fail_connects > 0:
                    outer.fail_connects -= 1
                    raise OSError("device not found")
                self.is_connected = True

            async def start_notify(self, uuid, cb):
                self.notify[uuid] = cb

            async def write_gatt_char(self, uuid, data, response=True):
                self.writes.append(bytes(data))

            async def disconnect(self):
                self.is_connected = False

            def drop(self):  # simulate the trainer going out of range
                self.is_connected = False
                self.cb(self)

        class BleakScanner:
            @staticmethod
            async def discover(timeout=5, return_adv=True):
                return {d.address: (d, a) for d, a in outer.ads}

        self.BleakClient, self.BleakScanner = BleakClient, BleakScanner

    def advertise(self, address, name, uuids, rssi=-60):
        self.ads.append((SimpleNamespace(address=address, name=name), SimpleNamespace(service_uuids=uuids, local_name=name, rssi=rssi)))


def until(fn, what, t=5):
    t0 = time.time()
    while not fn():
        if time.time() - t0 > t:
            raise AssertionError("timeout: " + what)
        time.sleep(0.01)


@pytest.fixture
def hub(tmp_path):
    ble = FakeBle()
    h = DeviceHub(tmp_path / "devices.json", ble_enabled=True, ble=ble)
    h.start()
    yield h, ble
    h.stop()


def trainer_client(ble):
    return [c for c in ble.clients if c.is_connected and ftms.INDOOR_BIKE_DATA in c.notify][-1]


def test_scan_filters_by_service(hub):
    h, ble = hub
    ble.advertise("AA", "Zwift Hub", [ftms.FTMS_SERVICE], -50)
    ble.advertise("BB", "HRM", [ftms.HR_SERVICE])
    ble.advertise("CC", "Phone", [])
    assert [d["name"] for d in h.scan("trainer", 0.1)] == ["Zwift Hub"]
    assert [d["address"] for d in h.scan("hr", 0.1)] == ["BB"]


def test_connect_control_and_readings(hub):
    h, ble = hub
    h.want({"k": "erg", "w": 180})
    h.connect("trainer", "AA", "Zwift Hub")
    until(lambda: h.mode == "ble", "connected")
    c = trainer_client(ble)
    until(lambda: bytes([0x05, 180, 0]) in c.writes, "initial target sent")
    assert c.writes[:2] == [b"\x00", b"\x07"]  # request control, start
    c.notify[ftms.INDOOR_BIKE_DATA](None, bytearray(ibd(0x0244, struct.pack("<H", 3000), struct.pack("<H", 176),
                                                        struct.pack("<h", 205), bytes([131]))))
    assert (h.r.power, h.r.cadence, h.r.speed, h.r.hr, h.r.hr_src) == (205, 88.0, 30.0, 131, "hub")
    n = len(c.writes)
    h.want({"k": "erg", "w": 180})  # same command: coalesced, not resent
    time.sleep(0.1)
    assert len(c.writes) == n
    h.want({"k": "erg", "w": 200})
    h.want({"k": "erg", "w": 210})
    until(lambda: c.writes[-1] == bytes([0x05, 210, 0]), "latest target")
    # trainer says control not permitted: re-request control and resend the target
    c.notify[ftms.CONTROL_POINT](None, bytearray([0x80, 0x05, 0x05]))
    until(lambda: c.writes[-2:] == [b"\x00", bytes([0x05, 210, 0])], "control re-requested")
    assert json.loads(h.store.read_text())["trainer"]["address"] == "AA"


def test_drop_reconnects_until_user_disconnects(hub):
    h, ble = hub
    h.connect("trainer", "AA", "Hub")
    until(lambda: h.mode == "ble", "connected")
    ble.fail_connects = 2  # the next two attempts fail, then it comes back
    trainer_client(ble).drop()
    assert h.mode == "wait"
    until(lambda: h.mode == "ble", "reconnected", t=15)
    assert sum(1 for c in ble.clients if c.address == "AA") >= 2
    h.disconnect("trainer")
    assert h.mode == "none" and json.loads(h.store.read_text())["trainer"] is None
    time.sleep(1.5)
    assert not any(c.is_connected for c in ble.clients)


def test_remembered_devices_reconnect_on_start(tmp_path):
    (tmp_path / "devices.json").write_text(json.dumps({"trainer": {"address": "AA", "name": "Hub"},
                                                        "hr": {"address": "BB", "name": "Strap"}}))
    ble = FakeBle()
    h = DeviceHub(tmp_path / "devices.json", ble_enabled=True, ble=ble)
    h.start()
    try:
        until(lambda: h.mode == "ble" and h.hr_connected, "auto reconnect")
        hr = [c for c in ble.clients if ftms.HR_MEASUREMENT in c.notify][0]
        hr.notify[ftms.HR_MEASUREMENT](None, bytearray([0, 155]))
        assert h.r.hr == 155 and h.r.hr_src == "Strap"
        # a strap beats the trainer-relayed HR
        trainer_client(ble).notify[ftms.INDOOR_BIKE_DATA](None, bytearray(ibd(0x0200 | 1, bytes([99]))))
        assert h.r.hr == 155
        assert h.status()["hr"] == "Strap"
    finally:
        h.stop()


def test_ble_off_never_imports_bleak(tmp_path):
    h = DeviceHub(tmp_path / "d.json", ble_enabled=False)
    h.start()
    with pytest.raises(RuntimeError, match="disabled"):
        h.scan()
    h.set_sim(True)
    assert h.mode == "sim" and h.status()["ble"] is False


def test_sim_power_is_whatever_is_set(tmp_path):
    from justwatts.config import Config
    from justwatts.server import make_server
    srv = make_server(Config(port=0, data=str(tmp_path / "data")), quiet=True, ticker=False, devices=False)
    hub, eng = srv.hub, srv.engine
    hub.set_sim(True, 320)
    assert hub.status()["sim_w"] == 320
    for _ in range(12):
        eng.tick(1.0)
    assert abs(hub.r.power - 320) < 30 and hub.r.cadence > 0
    hub.set_sim(True, 0)  # coast
    for _ in range(3):
        eng.tick(1.0)
    assert hub.r.power == 0 and hub.r.cadence == 0
    hub.set_sim(True, 99999)
    assert hub.sim_w == 1500
    hub.set_sim(True, None)  # back to following the target
    assert hub.status()["sim_w"] is None
    srv.server_close()


# ---------- Zwift Ride shifters and virtual gears (same vectors as apps/desktop/test/hub.test.mjs) ----------
def ride_frame(held):
    v, out = ~held & 0xFFFFFFFF, [0x23, 0x08]
    while True:
        b, v = v & 0x7F, v >> 7
        out.append(b | (0x80 if v else 0))
        if not v:
            return bytes(out)


def test_ride_button_reports():
    cap = bytes.fromhex("2308feffffff0f12180a040800100" "00a04080110000a04080210000a0408031000")
    assert ftms.parse_ride_buttons(cap) == 0x1  # makinolo.com capture: left arrow held, then the paddle group
    assert ftms.parse_ride_buttons(bytes.fromhex("2308ffffffff0f")) == 0
    assert ftms.parse_ride_buttons(ride_frame(0x1000) + b"\x12\x00") == 0x1000
    assert ftms.parse_ride_buttons(bytes.fromhex("150800")) is None
    assert ftms.parse_ride_buttons(bytes.fromhex("231a00")) is None  # no ButtonMap: never "all held"
    assert ftms.parse_ride_buttons(bytes.fromhex("2308ffff")) is None
    assert ftms.parse_ride_buttons(bytes.fromhex("231a020800" "08feffffff0f")) == 0x1


def test_ride_bits_match_raw_reading_of_second_implementation():
    raw = lambda f: struct.unpack("<I", f[1:5])[0]  # noqa: E731 - XMLA9's KICKR Core 2 script reads it this way
    for mask, bit in [(0x0100, 17), (0x0200, 18), (0x1000, 21), (0x2000, 22), (0x0080, 16), (0x0010, 12)]:
        assert raw(ride_frame(0)) ^ raw(ride_frame(mask)) == 1 << bit


def test_ride_shift_edges():
    assert [ftms.ride_shift(h, b) for h, b in [(0x1000, 0), (0x2000, 0), (0x100, 0), (0x200, 0), (0x1000, 0x1000),
                                               (0x3000, 0x1000), (0, 0x1000), (0x1100, 0), (0x4481, 0)]] == [1, 1, -1, -1, 0, 1, 0, 0, 0]


def test_sim_bytes_per_gear():
    assert ftms.cp_simulation(2.5, 12) == ftms.cp_simulation(2.5) == bytes([0x11, 0, 0, 0xFA, 0x00, 40, 51])
    k = ftms.gear_factor(13)
    assert abs(k - 1.0904) < 1e-3
    g = round(500 * k)
    assert ftms.cp_simulation(5, 13) == bytes([0x11, 0, 0, g & 255, g >> 8, round(40 * k), round(51 * k ** 3)])
    assert ftms.cp_simulation(5, 24)[5:] == bytes([round(40 * ftms.gear_factor(24)), 255])
    assert ftms.cp_simulation(0, 1)[3:] == bytes([0, 0, 15, 3])
    assert ftms.cp_command({"k": "erg", "w": 200}, 20) == bytes([0x05, 200, 0])
    assert ftms.gear_factor(99) == ftms.gear_factor(24) and ftms.gear_factor(-3) == ftms.gear_factor(1)


def ride_ad(ble, address, mfr, uuids=(ftms.ZWIFT_RIDE_SERVICE,)):
    ble.ads.append((SimpleNamespace(address=address, name="Zwift Ride"),
                    SimpleNamespace(service_uuids=list(uuids), local_name="Zwift Ride", rssi=-55,
                                    manufacturer_data={ftms.ZWIFT_MANUFACTURER_ID: mfr} if mfr else {})))


def test_shifter_scan_lists_the_left_controller_only(hub):
    h, ble = hub
    ride_ad(ble, "L", b"\x08\x12\x34")
    ride_ad(ble, "R", b"\x07\x12\x35")
    ride_ad(ble, "X", None)  # no manufacturer data on this OS: listed by the service
    ble.advertise("AA", "Zwift Hub", [ftms.FTMS_SERVICE])
    assert sorted(d["address"] for d in h.scan("shifter", 0.1)) == ["L", "X"]


def shifter_client(ble):
    return [c for c in ble.clients if c.is_connected and ftms.ZWIFT_ASYNC in c.notify][-1]


def test_shifters_move_the_gear_on_the_trainer(hub):
    h, ble = hub
    h.want({"k": "sim", "g": 4})
    h.connect("trainer", "AA", "KICKR CORE")
    until(lambda: h.mode == "ble", "trainer")
    t = trainer_client(ble)
    until(lambda: t.writes[-1] == ftms.cp_simulation(4), "neutral grade")
    h.connect("shifter", "L", "Zwift Ride")
    until(lambda: h.status()["shifter_state"] == "connected", "shifters")
    s = shifter_client(ble)
    assert s.writes == [b"RideOn"] and ftms.ZWIFT_SYNC_TX in s.notify
    press = s.notify[ftms.ZWIFT_ASYNC]
    for held in (0, 0x1000, 0x1000, 0):  # right press, repeated report, release
        press(None, bytearray(ride_frame(held)))
    assert h.gear == 13
    until(lambda: t.writes[-1] == ftms.cp_simulation(4, 13), "harder gear sent")
    for held in (0x100, 0, 0x200, 0):
        press(None, bytearray(ride_frame(held)))
    until(lambda: t.writes[-1] == ftms.cp_simulation(4, 11), "easier gear sent")
    assert h.status()["gear"] == 11
    assert json.loads(h.store.read_text())["shifter"]["address"] == "L"
    # ERG: the presses wait for the engine's +/-, the gear stays
    h.want({"k": "erg", "w": 200})
    press(None, bytearray(ride_frame(0x2000)))
    press(None, bytearray(ride_frame(0)))
    assert h.shift_net == 1 and h.gear == 11
    h.disconnect("shifter")
    assert h.status()["shifter_name"] is None and json.loads(h.store.read_text())["shifter"] is None


def test_locked_shifter_says_how_to_unlock(tmp_path):
    ble = FakeBle()
    orig = ble.BleakClient

    class Locked(orig):  # newer firmware: the Zwift service is hidden until the Zwift app unlocks it
        services = [SimpleNamespace(uuid="00001800-0000-1000-8000-00805f9b34fb")]
    ble.BleakClient = Locked
    h = DeviceHub(tmp_path / "d.json", ble_enabled=True, ble=ble)
    h.start()
    try:
        h.connect("shifter", "L", "Zwift Ride")
        until(lambda: h.status()["shifter_state"] == "locked", "locked")
        assert "Zwift app" in h.status()["error"]
    finally:
        h.stop()


def test_engine_turns_erg_presses_into_plus_minus(tmp_path):
    from justwatts.config import Config
    from justwatts.server import make_server
    srv = make_server(Config(port=0, data=str(tmp_path / "data")), quiet=True, ticker=False, devices=False)
    hub, eng = srv.hub, srv.engine
    try:
        eng.control("load", {"workout": {"name": "t", "text": "10m 200W"}})
        eng.control("start", {})
        k0 = eng.ride.k
        hub.want({"k": "erg", "w": 200})
        hub.shift(1)
        hub.shift(1)
        eng.tick(1.0)
        assert round(eng.ride.k - k0, 2) == 0.02  # two presses: intensity +2 %
        res = eng.control("shift", {"d": -1})
        assert round(eng.ride.k - k0, 2) == 0.01 and "intensity" in res["did"]
        with pytest.raises(ValueError):
            eng.control("shift", {"d": 3})
    finally:
        srv.server_close()


def test_geared_grade_clamps_and_rides_start_neutral(tmp_path):
    assert ftms.cp_simulation(12, 24)[3:5] == struct.pack("<h", 2000)  # 12 % in top gear sends 20 %, not 34 %
    assert ftms.cp_simulation(-10, 24)[3:5] == struct.pack("<h", -1500)
    from justwatts.config import Config
    from justwatts.server import make_server
    srv = make_server(Config(port=0, data=str(tmp_path / "data")), quiet=True, ticker=False, devices=False)
    hub, eng = srv.hub, srv.engine
    try:
        eng.control("load", {"workout": None})
        eng.control("start", {})
        assert eng.control("shift", {"d": 1}) == {"detail": "Gear 13"} and hub.gear == 13
        eng.control("load", {"workout": {"name": "t", "text": "5m 150W"}})
        assert hub.gear == 12
        hub.set_gear(30)
        assert hub.gear == 24
        eng.control("end", {})
        assert hub.gear == 12
    finally:
        srv.server_close()
