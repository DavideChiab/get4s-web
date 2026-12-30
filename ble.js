// Protocollo Bluetooth GET4S, gemello di main/ble_protocol.hpp. Descrizione in docs/BLUETOOTH.md.
export const SERVICE = '7d1a0001-4e5b-4c0a-9f3e-47455434532e';
export const CHANNEL = '7d1a0002-4e5b-4c0a-9f3e-47455434532e';
const HELLO = 1, WELCOME = 2, SEALED = 0x10, REFUSED = 0x7f;
const PACKET = 160, MAX_MESSAGE = 4096;

const ITERATIONS = 20000;
// Come main/access.hpp: maiuscole, spazi e trattini non contano.
export function normalizePassword(text) {
  const out = text.replace(/[- ]/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (!/^[\x20-\x7e]+$/.test(out)) throw new Error('Inserire la password di accesso, senza lettere accentate.');
  return out;
}
export async function passwordKey(text, salt) {
  const secret = await crypto.subtle.importKey('raw', new TextEncoder().encode(normalizePassword(text)), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS }, secret, 256));
}
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
export async function newPoint() {
  const pair = await crypto.subtle.generateKey(CURVE, false, ['deriveBits']);
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { point, shared: async (peer) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: await crypto.subtle.importKey('raw', peer, CURVE, false, []) }, pair.privateKey, 256)) };
}
export function refusal(message) {
  const seconds = (message[2] << 8) | message[3];
  if (message[1] === 1) return new Error(`Troppi tentativi: riprovare fra ${Math.ceil(seconds / 60)} min.`);
  if (message[1] === 2) return new Error('Password di accesso non impostata sulla scheda.');
  return new Error('Password errata.');
}
export function split(message, size = PACKET) {
  const out = [];
  for (let at = 0; at < message.length; at += size - 1) {
    const part = message.subarray(at, at + size - 1);
    const last = at + part.length === message.length;
    out.push(Uint8Array.of(out.length | (last ? 0x80 : 0), ...part));
  }
  return out;
}
export class Assembler {
  parts = []; size = 0;
  feed(packet) {
    if (packet.length < 2 || (packet[0] & 0x7f) !== this.parts.length ||
        this.size + packet.length - 1 > MAX_MESSAGE)
      throw new Error('Risposta Bluetooth incompleta: ricollegare la scheda.');
    this.parts.push(packet.slice(1));
    this.size += packet.length - 1;
    if (!(packet[0] & 0x80)) return undefined;
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) { out.set(p, at); at += p.length; }
    this.parts = []; this.size = 0;
    return out;
  }
}
export class Session {
  sent = 0; received = 0;
  static async create(password, client, board, shared) {
    const bytes = new TextEncoder();
    const secret = await crypto.subtle.importKey('raw', password,
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const derive = async (label, use) => crypto.subtle.importKey('raw',
      await crypto.subtle.sign('HMAC', secret,
        Uint8Array.of(...bytes.encode(label), ...client, ...board, ...shared)), 'AES-GCM', false, [use]);
    const s = new Session();
    s.out = await derive('GET4S-BLE-2 C2B', 'encrypt');
    s.in = await derive('GET4S-BLE-2 B2C', 'decrypt');
    return s;
  }
  static iv(counter) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(counter));
    return iv;
  }
  async seal(content) {
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: Session.iv(this.sent++) },
      this.out, typeof content === 'string' ? new TextEncoder().encode(content) : content);
    return Uint8Array.of(SEALED, ...new Uint8Array(data));
  }
  async open(message) {
    if (message[0] !== SEALED) throw new Error('Messaggio Bluetooth non valido.');
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Session.iv(this.received++) },
      this.in, message.subarray(1));
    return new TextDecoder().decode(data);
  }
}
// Un comando alla volta. La password del Wi-Fi parte solo dopo che la scheda ha dimostrato di
// conoscere la password di accesso.
export class Board {
  id = 0; queue = Promise.resolve(); waiting = undefined; assembler = new Assembler();
  constructor(device, onClose = () => {}) {
    this.device = device;
    device.addEventListener('gattserverdisconnected', () => {
      this.session = undefined;
      this.fail(new Error('Collegamento Bluetooth interrotto.'));
      if (!this.updating) onClose();
    });
  }
  get name() { return this.device.name || 'GET4S'; }
  fail(error) { this.waiting?.reject(error); this.waiting = undefined; }
  async connect(password) {
    normalizePassword(password);
    this.password = password; // serve a ricollegarsi durante un aggiornamento
    this.assembler = new Assembler();
    try {
      const server = await this.device.gatt.connect();
      const service = await server.getPrimaryService(SERVICE);
      this.channel = await service.getCharacteristic(CHANNEL);
      this.listening?.abort(); // dopo un ricollegamento risponde un solo ascoltatore
      this.listening = new AbortController();
      this.channel.addEventListener('characteristicvaluechanged', ({ target: { value } }) => {
        try {
          const m = this.assembler.feed(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
          if (m) { this.waiting?.resolve(m); this.waiting = undefined; }
        } catch (e) { this.fail(e); }
      }, { signal: this.listening.signal });
      await this.channel.startNotifications();
      const { point, shared } = await newPoint();
      const welcome = await this.exchange(Uint8Array.of(HELLO, ...point), 10000);
      if (welcome[0] === REFUSED) throw refusal(welcome);
      if (welcome[0] !== WELCOME || welcome.length !== 82) throw new Error('Scheda non compatibile.');
      const peer = welcome.slice(17);
      this.session = await Session.create(await passwordKey(password, welcome.slice(1, 17)), point, peer, await shared(peer));
      return await this.command('status');
    } catch (e) { this.close(); throw e; }
  }
  exchange(message, timeout, packet = PACKET, fast = false) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('La scheda non ha risposto in tempo.')), timeout);
      this.waiting = {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      (async () => {
        for (const p of split(message, packet))
          await (fast ? this.channel.writeValueWithoutResponse(p) : this.channel.writeValueWithResponse(p));
      })().catch((e) => this.fail(e));
    });
  }
  command(cmd, values = {}, timeout = 15000) {
    return this.request((id) => JSON.stringify({ ...values, id, cmd }), timeout);
  }
  request(content, timeout, packet, fast) {
    const run = async () => {
      if (!this.session) throw new Error('Scheda non collegata.');
      const id = ++this.id;
      const raw = await this.exchange(await this.session.seal(content(id)), timeout, packet, fast);
      if (raw[0] === REFUSED) throw refusal(raw);
      let answer;
      try { answer = JSON.parse(await this.session.open(raw)); }
      catch { this.close(); throw new Error('Risposta non autentica: ricollegare la scheda.'); }
      if (answer.id !== id) { this.close(); throw new Error('Risposta fuori sequenza: ricollegare la scheda.'); }
      if (!answer.ok) throw Object.assign(new Error(answer.error || 'Comando rifiutato.'), { refused: true });
      return answer;
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }
  // Il file va in blocchi confermati. Dopo un'interruzione ci si ricollega e si riprende dal punto
  // raggiunto, con scritture confermate una per una: più lente, ma nessun pacchetto si perde.
  async install(bytes, progress = () => {}, pause = 1500) {
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    let fast = true, failures = 0;
    this.updating = true;
    try {
      for (;;) {
        try {
          if (!this.session) await this.connect(this.password);
          let { offset, packet, chunk } = await this.command('firmware_begin', { size: bytes.length, sha256 }, 30000);
          while (offset < bytes.length) {
            const at = offset, part = bytes.subarray(at, at + chunk);
            ({ offset } = await this.request((id) => {
              const m = new Uint8Array(9 + part.length), v = new DataView(m.buffer);
              v.setUint32(1, id); v.setUint32(5, at); m.set(part, 9);
              return m;
            }, fast ? 8000 : 30000, packet, fast));
            if (offset > at) failures = 0;
            progress(offset / bytes.length);
          }
          return (await this.command('firmware_end', {}, 60000)).installed;
        } catch (e) {
          if (e.refused || ++failures > 5) throw e;
          fast = false;
          this.close();
          await new Promise((resolve) => setTimeout(resolve, pause * failures));
        }
      }
    } finally { this.updating = false; }
  }
  // Il nuovo firmware diventa definitivo solo dopo un accesso riuscito.
  async restarted(attempts = 20, pause = 4000) {
    this.updating = true;
    try {
      this.close();
      for (let i = 0; i < attempts; i++) {
        await new Promise((resolve) => setTimeout(resolve, pause));
        try { return await this.connect(this.password); } catch { /* la scheda si sta riavviando */ }
      }
    } finally { this.updating = false; }
    throw new Error('Firmware installato, ma la scheda non risponde ancora. Ricollegarsi entro 10 minuti: altrimenti torna la versione precedente.');
  }
  close() { this.session = undefined; if (this.device.gatt.connected) this.device.gatt.disconnect(); }
}
export const choose = () =>
  navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
