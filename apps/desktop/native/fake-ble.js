// A mocked Web Bluetooth layer for tests (JUSTWATTS_FAKE_BLE=1 and the unit tests): one FTMS trainer, one heart
// rate strap and the left controller of a Zwift Ride (press(mask) sends a button report; locked: the service hidden). The trainer answers control point writes like an FTMS device and reports the ERG target as power.
// Every control point write is kept in `writes` so tests can check the exact bytes.

class Char extends EventTarget {
  constructor(onWrite) { super(); this.value = null; this.onWrite = onWrite; this.notifying = false; }
  async startNotifications() { this.notifying = true; return this; }
  async writeValueWithResponse(bytes) { await this.onWrite?.([...new Uint8Array(bytes.buffer || bytes)]); }
  async writeValueWithoutResponse(bytes) { await this.onWrite?.([...new Uint8Array(bytes.buffer || bytes)]); }
  emit(bytes) { if (!this.notifying) return; this.value = new DataView(new Uint8Array(bytes).buffer); this.dispatchEvent(new Event('characteristicvaluechanged')); }
}

export function fakeBluetooth({ select = async list => list[0]?.id || '', intervalMs = 250 } = {}) {
  const state = { writes: [], erg: 0, connects: 0, timers: [] };
  function makeTrainer() {
    const d = new EventTarget();
    d.id = 'fake-trainer'; d.name = 'Fake Trainer';
    const ibd = new Char(), cp = new Char(async b => {
      state.writes.push(b);
      if (b[0] === 0x05) state.erg = b[1] | (b[2] << 8);
      queueMicrotask(() => cp.emit([0x80, b[0], 0x01]));  // success
    });
    const tick = () => {
      if (!d.gatt.connected) return;
      const w = state.erg || 150, cad = 90;  // flags: cadence (bit 2) + power (bit 6); speed present (bit 0 clear)
      ibd.emit([0x44, 0x00, 0xc4, 0x09, cad * 2 & 255, (cad * 2) >> 8, w & 255, (w >> 8) & 255]);
    };
    d.gatt = {
      connected: false,
      async connect() { this.connected = true; state.connects++; state.timers.push(setInterval(tick, intervalMs)); return this; },
      disconnect() { this.connected = false; d.dispatchEvent(new Event('gattserverdisconnected')); },
      async getPrimaryService() { return { getCharacteristic: async uuid => (uuid === 0x2ad2 ? ibd : cp) }; },
    };
    d.ibd = ibd; d.cp = cp;
    return d;
  }
  function makeStrap() {
    const d = new EventTarget();
    d.id = 'fake-hr'; d.name = 'Fake Strap';
    const hrm = new Char();
    d.gatt = {
      connected: false,
      async connect() { this.connected = true; state.timers.push(setInterval(() => d.gatt.connected && hrm.emit([0x00, 132]), intervalMs)); return this; },
      disconnect() { this.connected = false; d.dispatchEvent(new Event('gattserverdisconnected')); },
      async getPrimaryService() { return { getCharacteristic: async () => hrm }; },
    };
    return d;
  }
  // Zwift Ride left controller: "RideOn" in, "RideOn" + 01 03 back; reports are 0x23 + protobuf {1: ButtonMap}
  function makeRide() {
    const d = new EventTarget();
    d.id = 'fake-ride'; d.name = 'Zwift Ride'; d.locked = false; d.rideOn = [];
    const reports = new Char(), tx = new Char(), rx = new Char(b => {
      d.rideOn.push(b);
      if (String.fromCharCode(...b) === 'RideOn') queueMicrotask(() => tx.emit([...b, 0x01, 0x03]));
    });
    const chars = { '00000002-19ca-4651-86e5-fa29dcdd09d1': reports, '00000003-19ca-4651-86e5-fa29dcdd09d1': rx, '00000004-19ca-4651-86e5-fa29dcdd09d1': tx };
    d.gatt = {
      connected: false,
      async connect() { this.connected = true; return this; },
      disconnect() { this.connected = false; d.dispatchEvent(new Event('gattserverdisconnected')); },
      async getPrimaryService(uuid) {
        if (d.locked || uuid !== 0xfc82) throw new DOMException('No Services matching UUID found in Device.', 'NotFoundError');
        return { getCharacteristic: async u => chars[u] };
      },
    };
    d.press = (mask = 0) => {  // the buttons held now; ButtonMap has their bits cleared
      let v = (~mask) >>> 0; const out = [0x23, 0x08];
      do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v);
      reports.emit([...out, 0x12, 0x00]);
    };
    return d;
  }
  const devices = { 'fake-trainer': makeTrainer(), 'fake-hr': makeStrap(), 'fake-ride': makeRide() };
  return {
    state, devices,
    async requestDevice(opts) {
      const hr = JSON.stringify(opts).includes('heart_rate'), ride = !!opts.filters?.some(f => f.manufacturerData || f.namePrefix);
      const list = hr ? [{ id: 'fake-hr', name: 'Fake Strap' }] : ride ? [{ id: 'fake-ride', name: 'Zwift Ride' }] : [{ id: 'fake-trainer', name: 'Fake Trainer' }];
      const id = await select(list);
      if (!id || !devices[id]) throw new DOMException('User cancelled the requestDevice() chooser.', 'NotFoundError');
      return devices[id];
    },
    stop() { for (const t of state.timers) clearInterval(t); },
  };
}
