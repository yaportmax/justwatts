// Web Bluetooth device hub for the web build (same interface as server/justwatts/devices.py).
// A page reload drops the GATT link, so after a reload the user clicks Reconnect once; where the
// browser allows it (navigator.bluetooth.getDevices + watchAdvertisements) we reconnect by ourselves.
const FTMS = 0x1826, IBD = 0x2ad2, CP = 0x2ad9, HRS = 'heart_rate', HRM = 'heart_rate_measurement';

// Virtual gears: 24, spaced evenly in ratio from 0.75 to 5.49 (about 9 % a gear); gear 12 is the trainer's own
// feel. Same numbers as server/justwatts/ftms.py.
export const GEARS = 24, NEUTRAL_GEAR = 12, GEAR_STEP = (5.49 / 0.75) ** (1 / (GEARS - 1));
const G_LO = -15, G_HI = 20;  // a geared grade stays in the range the app sends anyway (course.js G_MIN..G_MAX)
export const gearFactor = g => GEAR_STEP ** (Math.max(1, Math.min(GEARS, Math.trunc(g) || NEUTRAL_GEAR)) - NEUTRAL_GEAR);

// Zwift Ride shifters (community reverse engineered: BikeControl, makinolo.com; two working implementations agree).
// Connect to the LEFT controller only (manufacturer data 0x094A, first byte 8): it reports both sides.
const ZWIFT_CO = 0x094a, RIDE_LEFT = 0x08, RIDE_SVC = 0xfc82, ZWIFT_SVC_OLD = '00000001-19ca-4651-86e5-fa29dcdd09d1';
const Z_ASYNC = '00000002-19ca-4651-86e5-fa29dcdd09d1', Z_SYNC_RX = '00000003-19ca-4651-86e5-fa29dcdd09d1', Z_SYNC_TX = '00000004-19ca-4651-86e5-fa29dcdd09d1';
const RIDE_ON = [0x52, 0x69, 0x64, 0x65, 0x4f, 0x6e];  // "RideOn"
const SHIFT_EASIER = 0x0100 | 0x0200, SHIFT_HARDER = 0x1000 | 0x2000;  // left shifter up/down, right shifter up/down
export const SHIFTER_LOCKED = 'Zwift Ride locked. Open the Zwift app (free login), pair the Ride there, close Zwift, then connect here. It stays unlocked about 24 hours.';

// A Zwift Ride notification -> mask of the buttons held now (a ButtonMap bit reads 0 while held), or null
export function parseRideButtons(v) {
  const b = v instanceof DataView ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : Uint8Array.from(v);
  if (b.length < 2 || b[0] !== 0x23) return null;
  let i = 1, map = null;
  const varint = () => { let n = 0, m = 1; for (;;) { if (i >= b.length || m > 2 ** 63) throw new RangeError('varint'); const x = b[i++]; n += (x & 0x7f) * m; m *= 128; if (!(x & 0x80)) return n; } };
  try {
    while (i < b.length) {
      const key = varint(), field = Math.floor(key / 8), wt = key % 8;
      if (wt === 0) { const x = varint(); if (field === 1) map = x % 2 ** 32; }
      else if (wt === 1) i += 8;
      else if (wt === 2) { const n = varint(); i += n; }  // not i += varint(): that reads i before varint moves it
      else if (wt === 5) i += 4;
      else break;
    }
  } catch { return null; }
  return map == null ? null : (~map) >>> 0;
}
const bits = x => { let n = 0; for (; x; x &= x - 1) n++; return n; };
// gear steps from one report: +1 for each harder button just pressed, -1 for each easier one
export function rideShift(held, before) { const down = (held & ~before) >>> 0; return bits(down & SHIFT_HARDER) - bits(down & SHIFT_EASIER); }

export function parseIBD(v) {
  const f = v.getUint16(0, true), out = {}; let i = 2;
  if (!(f & 1)) { out.speed = v.getUint16(i, true) / 100; i += 2; }
  if (f & 2) i += 2;
  if (f & 4) { out.cadence = v.getUint16(i, true) / 2; i += 2; }
  if (f & 8) i += 2;
  if (f & 16) i += 3;
  if (f & 32) i += 2;
  if (f & 64) { out.power = Math.max(0, v.getInt16(i, true)); i += 2; }
  if (f & 128) i += 2;
  if (f & 256) i += 5;
  if (f & 512) out.hr = v.getUint8(i);
  return out;
}
// grade commands carry the virtual gear: in a gear k times the neutral one the rider pushes k times the force at
// the same cadence against a road moving k times faster, so grade*k, crr*k, cw*k^3 (one byte each: they clamp)
export function cpBytes(c, gear = NEUTRAL_GEAR) {
  if (c.k === 'erg') { const w = Math.max(0, Math.min(2000, Math.round(c.w))); return [0x05, w & 255, (w >> 8) & 255]; }
  if (c.k === 'res') return [0x04, Math.max(0, Math.min(255, Math.round(c.r * 10)))];
  const k = gearFactor(gear), g = Math.round(Math.max(G_LO, Math.min(G_HI, c.g * k)) * 100);
  const crr = Math.max(1, Math.min(255, Math.round(40 * k))), cw = Math.max(1, Math.min(255, Math.round(51 * k ** 3)));
  return [0x11, 0, 0, g & 255, (g >> 8) & 255, crr, cw];
}
const cmdKey = (c, gear) => JSON.stringify(c?.k === 'sim' ? { ...c, gear } : c);

export class WebHub {
  constructor({ clock = () => performance.now() / 1000, store, log = () => {} } = {}) {
    this.clock = clock; this.store = store; this.log = log;
    this.r = { power: 0, cadence: 0, speed: 0, hr: 0, last: 0, hrLast: 0, hrSrc: null };
    this.mode = 'none'; this.trainer = null; this.hrDev = null; this.hrConnected = false; this.hrState = null; this.error = null;
    this.cp = null; this.simW = null; this.wantCmd = null; this.sent = null; this.busy = false; this.remembered = { trainer: null, hr: null, shifter: null, shifterId: null };
    this.shifterDev = null; this.shifterState = null; this.gear = NEUTRAL_GEAR; this.shiftNet = 0; this.held = 0;
    this.shiftId = Math.random().toString(36).slice(2);  // a new hub (host restart) starts shiftNet again at 0
    this.shifterBroad = false;  // after a cancelled chooser: list every Zwift device, not only the left Ride controller
  }
  get supported() { return !!globalThis.navigator?.bluetooth; }
  status() {
    const now = this.clock(), hrOn = !!this.r.hrSrc && now - this.r.hrLast < 5;
    return { trainer: this.mode, trainer_name: this.mode === 'sim' ? 'Simulated' : this.trainer?.name || this.remembered.trainer || null,
      hr: hrOn ? this.r.hrSrc : null, hr_name: this.hrDev?.name || null, hr_connected: this.hrConnected, hr_waiting: !!this.r.hrSrc && !hrOn,
      hr_state: this.hrState, sim_w: this.simW, ble: this.supported, error: this.error, web: true,
      shifter_name: this.shifterDev ? this.shifterDev.name || 'Zwift Ride' : null, shifter_state: this.shifterDev ? this.shifterState : null, gear: this.gear,
      reconnect: { trainer: !!this.remembered.trainer && this.mode === 'none', hr: !!this.remembered.hr && !this.hrDev, shifter: !!this.remembered.shifterId && !this.shifterDev } };
  }
  async init() {  // remembered names + auto reconnect where the browser allows it
    this.remembered = { ...this.remembered, ...((await this.store?.get('devices')) || {}) };
    if (!this.supported || !navigator.bluetooth.getDevices) return;
    let ds = []; try { ds = await navigator.bluetooth.getDevices(); } catch { return; }
    for (const d of ds) {  // both Zwift Ride halves share a name: the shifter is remembered by id
      const kind = this.remembered.shifterId && d.id === this.remembered.shifterId ? 'shifter' : d.name === this.remembered.trainer ? 'trainer' : d.name === this.remembered.hr ? 'hr' : null;
      if (!kind) continue;
      const go = () => this.attach(kind, d).catch(() => {});
      if (d.watchAdvertisements) {  // connect when it is in range and advertising
        d.addEventListener('advertisementreceived', go, { once: true });
        try { await d.watchAdvertisements(); } catch { go(); }
      } else go();
    }
  }
  remember(kind, name, id) { this.remembered[kind] = name; if (kind === 'shifter') this.remembered.shifterId = id ?? null; this.store?.set('devices', this.remembered); }
  async choose(kind) {  // must run inside the click that asked for it (browser chooser)
    if (!this.supported) throw new Error('This browser has no Web Bluetooth. Use Chrome or Edge on desktop or Android (on iOS: Bluefy).');
    const d = kind === 'trainer'
      ? await navigator.bluetooth.requestDevice({ filters: [{ services: [FTMS] }], optionalServices: [0x1818, 0x180a, 0x180d] })
      : kind === 'shifter' ? await this.requestShifter()
      : await navigator.bluetooth.requestDevice({ filters: [{ services: [HRS] }] });
    await this.attach(kind, d);
  }
  // the left Zwift Ride controller. If that list came up empty and the rider cancelled, the next try lists every
  // Zwift device (some systems hide manufacturer data); browsers without manufacturer filters get that list at once
  async requestShifter() {
    const optionalServices = [RIDE_SVC, ZWIFT_SVC_OLD], broad = { filters: [{ services: [RIDE_SVC] }, { namePrefix: 'Zwift' }], optionalServices };
    if (this.shifterBroad) return navigator.bluetooth.requestDevice(broad);
    try {
      return await navigator.bluetooth.requestDevice({ filters: [{ manufacturerData: [{ companyIdentifier: ZWIFT_CO, dataPrefix: new Uint8Array([RIDE_LEFT]) }] }], optionalServices });
    } catch (e) {
      if (e?.name === 'TypeError') return navigator.bluetooth.requestDevice(broad);
      if (e?.name === 'NotFoundError') { this.shifterBroad = true; throw new Error('Shifters not listed? Press Connect again to see every Zwift device, then pick the left shifter.'); }
      throw e;
    }
  }
  async attach(kind, d) {
    if (kind === 'trainer') { if (this.mode === 'sim') this.setSim(false); this.trainer = d; this.mode = 'wait'; }
    else if (kind === 'shifter') { this.shifterDev = d; this.shifterState = 'connecting'; }
    else { this.hrDev = d; this.hrState = 'connecting'; }
    this.remember(kind, d.name || (kind === 'shifter' ? 'Zwift Ride' : kind), d.id);
    d.addEventListener('gattserverdisconnected', () => this.lost(kind, d));
    await (kind === 'trainer' ? this.setupTrainer(d) : kind === 'shifter' ? this.setupShifter(d) : this.setupHR(d));
  }
  // Zwift Ride: subscribe to button reports and the answer, then write "RideOn"
  async setupShifter(d) {
    this.held = 0; this.shifterState = 'connecting';
    const server = await d.gatt.connect();
    let svc = null;
    for (const s of [RIDE_SVC, ZWIFT_SVC_OLD]) { try { svc = await server.getPrimaryService(s); break; } catch {} }
    if (!svc) {  // newer firmware hides the service until the Zwift app unlocks it
      this.shifterState = 'locked'; this.error = SHIFTER_LOCKED;
      try { d.gatt.disconnect(); } catch {}
      throw new Error(SHIFTER_LOCKED);
    }
    const reports = await svc.getCharacteristic(Z_ASYNC), tx = await svc.getCharacteristic(Z_SYNC_TX), rx = await svc.getCharacteristic(Z_SYNC_RX);
    reports.addEventListener('characteristicvaluechanged', e => {
      if (this.shifterDev !== d) return;
      const held = parseRideButtons(e.target.value); if (held == null) return;
      const steps = rideShift(held, this.held); this.held = held; this.shift(steps);
    });
    await reports.startNotifications();
    await tx.startNotifications();  // the "RideOn" answer comes as an indication
    const on = new Uint8Array(RIDE_ON);
    await (rx.writeValueWithoutResponse ? rx.writeValueWithoutResponse(on) : rx.writeValue(on));
    this.shifterState = 'connected'; if (this.error === SHIFTER_LOCKED) this.error = null;
  }
  // shifter presses (+ harder, - easier): riding by grade they move the virtual gear at once; in ERG or level
  // mode the engine turns them into its +/- (it reads shiftNet every tick)
  setGear(n) { const g = Math.max(1, Math.min(GEARS, Math.trunc(+n) || NEUTRAL_GEAR)); if (g !== this.gear) { this.gear = g; this.pump(); } }
  shift(steps) {
    if (!steps) return;
    if ((this.wantCmd || { k: 'sim' }).k === 'sim') {
      const g = Math.max(1, Math.min(GEARS, this.gear + steps));
      if (g !== this.gear) { this.gear = g; this.pump(); }
    } else this.shiftNet += steps;
  }
  async setupTrainer(d) {
    const server = await d.gatt.connect(), ftms = await server.getPrimaryService(FTMS);
    const data = await ftms.getCharacteristic(IBD);
    data.addEventListener('characteristicvaluechanged', e => {
      const x = parseIBD(e.target.value), r = this.r;
      if (x.speed != null) r.speed = x.speed; if (x.cadence != null) r.cadence = x.cadence; if (x.power != null) r.power = x.power;
      if (x.hr > 0 && (!r.hrSrc || r.hrSrc === 'hub')) { r.hr = x.hr; r.hrLast = this.clock(); r.hrSrc = 'hub'; }
      r.last = this.clock();
    });
    await data.startNotifications();
    this.cp = await ftms.getCharacteristic(CP);
    this.cp.addEventListener('characteristicvaluechanged', e => { const v = e.target.value; if (v.getUint8(0) === 0x80 && v.getUint8(2) === 5) { this.sent = null; this.raw([0x00]).then(() => this.pump()); } });
    await this.cp.startNotifications();
    await this.raw([0x00]); await this.raw([0x07]);
    this.sent = null; this.mode = 'ble'; this.error = null; this.pump();
  }
  async setupHR(d) {
    for (let tries = 0; ; tries++) {
      try {
        const ch = await (await (await d.gatt.connect()).getPrimaryService(HRS)).getCharacteristic(HRM);
        ch.addEventListener('characteristicvaluechanged', e => { const v = e.target.value, f = v.getUint8(0); this.r.hr = f & 1 ? v.getUint16(1, true) : v.getUint8(1); this.r.hrLast = this.clock(); });
        await ch.startNotifications();
        this.hrConnected = true; this.hrState = 'connected'; this.r.hrSrc = d.name || 'strap'; return;
      } catch (e) {
        // straps that hide the HR service until they feel a heartbeat: retry every few seconds
        if (this.hrDev !== d || tries > 200) throw e;
        this.hrState = 'waiting_heartbeat';
        try { d.gatt.disconnect(); } catch {}
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
  async lost(kind, d) {
    if (kind === 'trainer') {
      if (this.trainer !== d) return; this.cp = null; this.mode = 'wait';
      for (let i = 1; this.trainer === d; i++) {  // keep trying while the page is open
        await new Promise(r => setTimeout(r, Math.min(10, i) * 1000));
        try { await this.setupTrainer(d); return; } catch {}
      }
    } else if (kind === 'shifter') {
      if (this.shifterDev !== d || this.shifterState === 'locked') return;
      this.held = 0; this.shifterState = 'connecting';
      for (let i = 1; this.shifterDev === d; i++) {  // keep trying while the page is open
        await new Promise(r => setTimeout(r, Math.min(10, i) * 1000));
        try { await this.setupShifter(d); return; } catch { if (this.shifterState === 'locked') return; }
      }
    } else if (this.hrDev === d) {
      this.hrConnected = false; this.hrState = 'connecting';
      try { await this.setupHR(d); } catch { this.hrState = null; }
    }
  }
  disconnect(kind) {
    if (kind === 'shifter') { const d = this.shifterDev; this.shifterDev = null; this.shifterState = null; this.held = 0; if (this.error === SHIFTER_LOCKED) this.error = null; try { d?.gatt.disconnect(); } catch {} this.remember('shifter', null, null); return; }
    if (kind === 'trainer') { const d = this.trainer; this.trainer = null; this.cp = null; if (this.mode !== 'sim') this.mode = 'none'; try { d?.gatt.disconnect(); } catch {} Object.assign(this.r, { power: 0, cadence: 0, speed: 0 }); this.remember('trainer', null); }
    else { const d = this.hrDev; this.hrDev = null; this.hrConnected = false; this.hrState = null; try { d?.gatt.disconnect(); } catch {} if (!['hub', 'sim'].includes(this.r.hrSrc)) this.r.hrSrc = null; this.remember('hr', null); }
  }
  setSim(on, w) {
    const r = this.r;
    if (w !== undefined) this.simW = w == null ? null : Math.max(0, Math.min(1500, Math.round(+w) || 0));  // null: the rider follows the target
    if (on) { if (this.mode === 'ble' || this.mode === 'wait') this.disconnect('trainer'); this.mode = 'sim'; r.hrSrc = 'sim'; }
    else if (this.mode === 'sim') { this.mode = 'none'; Object.assign(r, { power: 0, cadence: 0, speed: 0 }); if (r.hrSrc === 'sim') { r.hrSrc = null; r.hr = 0; } }
  }
  want(cmd) { this.wantCmd = cmd; this.pump(); }
  async raw(bytes) { try { await this.cp.writeValueWithResponse(new Uint8Array(bytes)); } catch (e) { this.log('cp ' + e); } }
  async pump() {
    if (this.busy || !this.cp || this.mode !== 'ble' || !this.wantCmd) return;
    const key = cmdKey(this.wantCmd, this.gear); if (key === this.sent) return;
    this.busy = true; const c = this.wantCmd, gear = this.gear;
    await this.raw(cpBytes(c, gear)); this.sent = cmdKey(c, gear); this.busy = false; this.pump();
  }
}
