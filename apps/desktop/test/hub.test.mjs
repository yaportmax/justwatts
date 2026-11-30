// The desktop device hub against a mocked Bluetooth layer: the BLE host runs the web build's WebHub on the fake
// radio, the page's DesktopHub mirrors it over a fake IPC. Same FTMS bytes as server/justwatts/ftms.py
// (tests/test_ftms_devices.py) and app/js/web/ble.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIBD, cpBytes, WebHub, parseRideButtons, rideShift, gearFactor, GEARS, NEUTRAL_GEAR, SHIFTER_LOCKED } from '../../../app/js/web/ble.js';
import { hostSnapshot, hostCommand, hostChoose, desktopHubClass } from '../native/hub-core.js';
import { fakeBluetooth } from '../native/fake-ble.js';

const dv = bytes => new DataView(new Uint8Array(bytes).buffer);
const u16 = v => [v & 255, (v >> 8) & 255];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, what, ms = 2000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout: ' + what); await sleep(5); } };

test('IBD parsing: Zwift Hub style (speed, cadence, power)', () => {
  assert.deepEqual(parseIBD(dv([0x44, 0x00, ...u16(3125), ...u16(180), ...u16(250)])), { speed: 31.25, cadence: 90, power: 250 });
});
test('IBD parsing: every skipped field, negative power clamps, HR', () => {
  const flags = 1 | 2 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | 512;
  const b = [...u16(flags), ...u16(1), ...u16(170), ...u16(1), 1, 2, 3, ...u16(5), ...u16(-20 & 0xffff), ...u16(1), 0, 0, 0, 0, 0, 142];
  assert.deepEqual(parseIBD(dv(b)), { cadence: 85, power: 0, hr: 142 });
});
test('control point bytes', () => {
  assert.deepEqual(cpBytes({ k: 'erg', w: 250 }), [0x05, 250, 0]);
  assert.deepEqual(cpBytes({ k: 'erg', w: 300 }), [0x05, 0x2c, 0x01]);
  assert.deepEqual(cpBytes({ k: 'erg', w: 5000 }), [0x05, 0xd0, 0x07]);
  assert.deepEqual(cpBytes({ k: 'sim', g: 2.5 }), [0x11, 0, 0, 0xfa, 0x00, 40, 51]);
  assert.deepEqual(cpBytes({ k: 'sim', g: -1 }), [0x11, 0, 0, 0x9c, 0xff, 40, 51]);
  assert.deepEqual(cpBytes({ k: 'res', r: 3.4 }), [0x04, 34]);
});

// host + page wired through a fake IPC, like main.js does
function rig({ pick = list => list[0].id } = {}) {
  const store = new Map(), kv = { get: async k => store.get(k), set: async (k, v) => { store.set(k, v); } };
  let picker = pick;
  const bt = fakeBluetooth({ select: async list => picker(list), intervalMs: 20 });
  globalThis.navigator ??= {};
  Object.defineProperty(globalThis.navigator, 'bluetooth', { value: bt, configurable: true });
  const host = new WebHub({ store: kv });
  const listeners = new Set();
  const push = () => { const s = hostSnapshot(host); for (const f of listeners) f(structuredClone(s)); };
  const timer = setInterval(push, 10);
  const native = {
    hubState: async () => structuredClone(hostSnapshot(host)),
    onHub: f => listeners.add(f),
    choose: async kind => structuredClone(await hostChoose(host, kind)),
    command: (op, arg) => hostCommand(host, structuredClone({ op, arg })),
  };
  const Page = desktopHubClass(WebHub, native);
  const page = new Page({ store: kv });
  return { bt, host, page, native, listeners, setPick: f => { picker = f; }, stop() { clearInterval(timer); bt.stop(); } };
}

test('connect, readings and ERG commands go through the host', async () => {
  const t = rig();
  try {
    await t.page.init();
    assert.equal(t.page.supported, true);
    await t.page.choose('trainer');
    assert.equal(t.page.mode, 'ble'); assert.equal(t.host.mode, 'ble');
    assert.deepEqual(t.bt.state.writes.slice(0, 2), [[0x00], [0x07]]);  // request control, start
    await until(() => t.page.r.power === 150 && t.page.r.cadence === 90, 'first readings');
    assert.equal(t.page.r.speed, 25);
    assert.ok(t.page.clock() - t.page.r.last < 1, 'reading age translated to the page clock');
    t.page.want({ k: 'erg', w: 230 });
    await until(() => t.bt.state.writes.some(w => w.join() === [0x05, 230, 0].join()), 'ERG target written');
    await until(() => t.page.r.power === 230, 'trainer follows');
    t.page.want({ k: 'sim', g: 2.5 });
    await until(() => t.bt.state.writes.at(-1).join() === [0x11, 0, 0, 0xfa, 0, 40, 51].join(), 'grade written');
    assert.deepEqual(t.page.status().trainer_name, 'Fake Trainer');
    assert.equal(t.page.status().trainer, 'ble');
  } finally { t.stop(); }
});

test('a new page (reload) picks up the live link without reconnecting', async () => {
  const t = rig();
  try {
    await t.page.init(); await t.page.choose('trainer'); await t.page.choose('hr');
    t.page.want({ k: 'erg', w: 200 });
    await until(() => t.page.r.hr === 132, 'hr');
    const connects = t.bt.state.connects, writes = t.bt.state.writes.length;
    t.listeners.clear();  // the old page is gone
    const Page = desktopHubClass(WebHub, t.native);
    const fresh = new Page({ store: { get: async () => null, set: async () => {} } });
    await fresh.init();
    assert.equal(fresh.mode, 'ble'); assert.equal(fresh.status().hr_connected, true); assert.equal(fresh.status().hr_name, 'Fake Strap');
    await until(() => fresh.r.power === 200 && fresh.r.hr === 132, 'readings in the new page');
    assert.equal(t.bt.state.connects, connects);
    assert.equal(t.bt.state.writes.length, writes, 'no control point traffic from the reload');
  } finally { t.stop(); }
});

test('cancelled chooser, disconnect, simulated trainer', async () => {
  const t = rig({ pick: () => '' });
  try {
    await t.page.init();
    await assert.rejects(t.page.choose('trainer'), /cancelled/);
    assert.equal(t.page.mode, 'none');
    t.setPick(list => list[0].id);
    await t.page.choose('trainer');
    // the simulated trainer lives in the page and lets the real one go
    t.page.setSim(true);
    assert.equal(t.page.mode, 'sim'); assert.equal(t.host.mode, 'none'); assert.equal(t.host.trainer, null);
    await sleep(40);
    assert.equal(t.page.mode, 'sim', 'host snapshots do not override sim');
    t.page.setSim(false);
    await until(() => t.page.mode === 'none', 'back to none');
    await t.page.choose('trainer');
    t.page.disconnect('trainer');
    assert.equal(t.host.mode, 'none'); assert.equal(t.page.mode, 'none');
    assert.deepEqual(t.page.r.power, 0);
    // choosing the trainer while simulated switches the sim off
    t.page.setSim(true); await t.page.choose('trainer');
    assert.equal(t.page.mode, 'ble');
  } finally { t.stop(); }
});

// ---------- Zwift Ride shifters and virtual gears (same vectors as tests/test_ftms_devices.py) ----------
const hex = s => s.trim().split(/\s+/).map(x => parseInt(x, 16));
const rideFrame = held => { let v = (~held) >>> 0; const out = [0x23, 0x08]; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v); return out; };

test('Zwift Ride button reports: makinolo capture, idle, protobuf edge cases', () => {
  // published capture (makinolo.com, Zwift Ride protocol): left arrow held, then the analog paddle group
  assert.equal(parseRideButtons(hex('23 08 fe ff ff ff 0f 12 18 0a 04 08 00 10 00 0a 04 08 01 10 00 0a 04 08 02 10 00 0a 04 08 03 10 00')), 0x1);
  assert.equal(parseRideButtons(hex('23 08 ff ff ff ff 0f')), 0);           // nothing held
  assert.equal(parseRideButtons(rideFrame(0x1000)), 0x1000);                 // right shifter, upper button
  assert.equal(parseRideButtons(dv(rideFrame(0x0300))), 0x0300);            // both left buttons, as a DataView
  assert.equal(parseRideButtons(hex('15 08 00')), null);                     // idle message, not a report
  assert.equal(parseRideButtons(hex('23 1a 00')), null);                     // no ButtonMap: never "all held"
  assert.equal(parseRideButtons(hex('23 08 ff ff')), null);                  // truncated
  assert.equal(parseRideButtons(hex('23 1a 02 08 00 08 fe ff ff ff 0f')), 0x1);  // other fields first
});

test('Zwift Ride bits agree with the raw little-endian reading of a second implementation', () => {
  // XMLA9's KICKR Core 2 script reads bytes 1..4 as a uint32 and uses bits 17, 18 (left) and 21, 22 (right)
  const raw = f => (f[1] | f[2] << 8 | f[3] << 16 | f[4] << 24) >>> 0;
  for (const [mask, bit] of [[0x0100, 17], [0x0200, 18], [0x1000, 21], [0x2000, 22], [0x0080, 16], [0x0010, 12]]) {
    assert.equal((raw(rideFrame(0)) ^ raw(rideFrame(mask))) >>> 0, 2 ** bit, `mask ${mask.toString(16)} is raw bit ${bit} and only that`);
  }
});

test('shifts count new presses only: left easier, right harder', () => {
  assert.equal(rideShift(0x1000, 0), 1); assert.equal(rideShift(0x2000, 0), 1);
  assert.equal(rideShift(0x0100, 0), -1); assert.equal(rideShift(0x0200, 0), -1);
  assert.equal(rideShift(0x1000, 0x1000), 0, 'a repeated report of a held button');
  assert.equal(rideShift(0x3000, 0x1000), 1); assert.equal(rideShift(0, 0x1000), 0, 'release');
  assert.equal(rideShift(0x1100, 0), 0, 'both sides at once');
  assert.equal(rideShift(0x0001 | 0x0080 | 0x0400 | 0x4000, 0), 0, 'arrows, Z, powerups do not shift');
});

test('grade bytes per gear: neutral is unchanged, crr x k, cw x k^3, clamped', () => {
  assert.equal(GEARS, 24); assert.equal(NEUTRAL_GEAR, 12);
  assert.deepEqual(cpBytes({ k: 'sim', g: 2.5 }, 12), [0x11, 0, 0, 0xfa, 0x00, 40, 51]);
  const k13 = gearFactor(13); assert.ok(Math.abs(k13 - 1.0904) < 1e-3);
  assert.deepEqual(cpBytes({ k: 'sim', g: 5 }, 13), [0x11, 0, 0, ...u16(Math.round(500 * k13)), Math.round(40 * k13), Math.round(51 * k13 ** 3)]);
  assert.deepEqual(cpBytes({ k: 'sim', g: 5 }, 24).slice(5), [Math.round(40 * gearFactor(24)), 255]);
  assert.deepEqual(cpBytes({ k: 'sim', g: 0 }, 1).slice(3), [0, 0, 15, 3]);
  assert.deepEqual(cpBytes({ k: 'sim', g: -4 }, 1).slice(3, 5), u16(Math.round(-400 * gearFactor(1)) & 0xffff));
  assert.deepEqual(cpBytes({ k: 'erg', w: 200 }, 20), [0x05, 200, 0], 'ERG ignores the gear');
  assert.deepEqual(cpBytes({ k: 'res', r: 3 }, 20), [0x04, 30]);
  assert.equal(gearFactor(99), gearFactor(24)); assert.equal(gearFactor(-3), gearFactor(1));
});

test('Zwift Ride end to end: RideOn, right shifter makes the grade harder, left easier, ERG gets +/-', async () => {
  const t = rig();
  try {
    await t.page.init();
    await t.page.choose('trainer');
    t.page.want({ k: 'sim', g: 4 });
    await until(() => t.bt.state.writes.at(-1).join() === [0x11, 0, 0, ...u16(400), 40, 51].join(), 'neutral grade');
    await t.page.choose('shifter');
    const ride = t.bt.devices['fake-ride'];
    assert.deepEqual(ride.rideOn, [[0x52, 0x69, 0x64, 0x65, 0x4f, 0x6e]], 'handshake: "RideOn" once');
    assert.equal(t.host.status().shifter_state, 'connected');
    await until(() => t.page.status().shifter_state === 'connected', 'page sees the shifters');
    ride.press(0); ride.press(0x1000); ride.press(0x1000); ride.press(0);  // right press, repeated report, release
    assert.equal(t.host.gear, 13);
    await until(() => t.bt.state.writes.at(-1).join() === cpBytes({ k: 'sim', g: 4 }, 13).join(), 'harder gear on the trainer');
    ride.press(0x0100); ride.press(0); ride.press(0x0200); ride.press(0);  // two left presses
    await until(() => t.bt.state.writes.at(-1).join() === cpBytes({ k: 'sim', g: 4 }, 11).join(), 'easier gear on the trainer');
    await until(() => t.page.status().gear === 11, 'page mirrors the gear');
    for (let i = 0; i < 30; i++) { ride.press(0x2000); ride.press(0); }
    assert.equal(t.host.gear, 24, 'top gear holds');
    // the page's shift action (keys ; ') goes to the host
    t.page.shift(-1); await until(() => t.host.gear === 23, 'page shift');
    // ERG: presses become +/- for the engine, the gear stays
    t.page.want({ k: 'erg', w: 200 });
    await until(() => t.host.wantCmd?.k === 'erg', 'erg on host');
    const n0 = t.host.shiftNet;
    ride.press(0x1000); ride.press(0); ride.press(0x0200); ride.press(0); ride.press(0x2000); ride.press(0);
    assert.equal(t.host.shiftNet - n0, 1); assert.equal(t.host.gear, 23);
    await until(() => t.page.shiftNet === t.host.shiftNet, 'page sees the presses');
    // disconnect: forgotten, no more reports
    t.page.disconnect('shifter');
    await until(() => t.host.shifterDev === null, 'shifter disconnected');
    ride.press(0x1000); assert.equal(t.host.shiftNet - n0, 1);
  } finally { t.stop(); }
});

test('locked Zwift Ride (newer firmware): clear message, no crash', async () => {
  const t = rig();
  try {
    await t.page.init();
    t.bt.devices['fake-ride'].locked = true;
    await assert.rejects(t.page.choose('shifter'), /unlock|Zwift app/i);
    assert.equal(t.host.status().shifter_state, 'locked');
    assert.equal(t.host.status().error, SHIFTER_LOCKED);
    await until(() => t.page.status().shifter_state === 'locked', 'page shows locked');
  } finally { t.stop(); }
});

test('geared grade stays in the range the app sends; setGear; chooser falls back to every Zwift device', async () => {
  assert.deepEqual(cpBytes({ k: 'sim', g: 12 }, 24).slice(3, 5), u16(2000), '12 % in top gear sends 20 %, not 34 %');
  assert.deepEqual(cpBytes({ k: 'sim', g: -10 }, 24).slice(3, 5), u16(-1500 & 0xffff));
  const t = rig({ pick: () => '' });
  try {
    await t.page.init();
    await assert.rejects(t.page.choose('shifter'), /Connect again/);
    t.setPick(list => list[0].id);
    let seen = null; const orig = t.bt.requestDevice; t.bt.requestDevice = async o => { seen = o; return orig(o); };
    await t.page.choose('shifter');
    assert.ok(seen.filters.some(f => f.namePrefix === 'Zwift'), 'second try lists every Zwift device');
    t.page.setGear(17); await until(() => t.host.gear === 17, 'setGear reaches the host');
  } finally { t.stop(); }
});

test('web engine: presses in ERG become +/-, ; and \' shift gears, a ride starts in neutral, a new hub is not replayed', async () => {
  const { Engine } = await import('../../../app/js/web/engine.js');
  const t = rig();
  try {
    let now = 1000; const lines = [];
    const eng = new Engine({ hub: t.host, logEvent: l => { lines.push(l); eng.note?.(l); }, settings: () => ({ ftp: 200 }), save: () => {}, archive: () => {}, clock: () => now, wall: () => now * 1000 });
    await t.host.choose('trainer'); await t.host.choose('shifter');
    const ride = t.bt.devices['fake-ride'];
    eng.control('load', { workout: { name: 't', text: '10m 200W, 10m free' } }); eng.control('start', {});
    eng.tick(1);
    assert.equal(t.host.wantCmd.k, 'erg');
    const k0 = eng.ride.k;
    ride.press(0x1000); ride.press(0); ride.press(0x2000); ride.press(0); now++; eng.tick(1);
    assert.equal(+(eng.ride.k - k0).toFixed(2), 0.02, 'two right presses: intensity +2 %');
    assert.ok(lines.some(l => /^MANUAL intensity 102%/.test(l)));
    assert.equal(t.host.gear, 12, 'ERG leaves the gear');
    eng.control('free', { m: 'g', value: 3 }); eng.control('mode', { m: 'g' }); now++; eng.tick(1);
    assert.equal(t.host.wantCmd.k, 'sim');
    assert.deepEqual(eng.control('shift', { d: 1 }), { detail: 'Gear 13' });
    ride.press(0x2000); ride.press(0); assert.equal(t.host.gear, 14);
    assert.throws(() => eng.control('shift', { d: 2 }));
    eng.control('load', { workout: { name: 'u', text: '5m 150W' } });
    assert.equal(t.host.gear, 12, 'a new ride starts in neutral');
    // a host restart: a fresh hub starts shiftNet at 0; nothing is replayed
    const n = eng.ride.k; t.host.shiftNet = 0; t.host.shiftId = 'new'; now++; eng.tick(1); now++; eng.tick(1);
    assert.equal(eng.ride.k, n);
  } finally { t.stop(); }
});
