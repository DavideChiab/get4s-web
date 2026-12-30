// Regole di caricamento, separate dalla pagina per poterle provare senza scheda.
export const CHIP = 'ESP32-S3';
export const ESPRESSIF_USB = 0x303a;
const SECTOR = 0x1000;
const FLASH_BYTES = 8 * 1024 * 1024;
const APP = 0x20000;
const APP_BYTES = 3 * 1024 * 1024;

const isInt = (v) => Number.isInteger(v) && v >= 0;
const hex = (buffer) =>
  [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

export function validateManifest(m) {
  if (!m || m.schema !== 1 || m.chip !== CHIP || m.flash_size !== '8MB' ||
      typeof m.version !== 'string' || !Array.isArray(m.parts) || !m.parts.length)
    throw new Error('Manifesto del firmware non valido.');
  const p = m.protected;
  if (!p || !isInt(p.offset) || !isInt(p.size) || !p.size)
    throw new Error('Il manifesto non indica la zona delle impostazioni.');
  let end = 0;
  for (const part of [...m.parts].sort((a, b) => a.offset - b.offset)) {
    if (!/^[A-Za-z0-9_-]+\.bin$/.test(part.file) || !isInt(part.offset) || !isInt(part.size) ||
        !part.size || part.offset % SECTOR || !/^[0-9a-f]{64}$/.test(part.sha256) ||
        !/^[0-9a-f]{32}$/.test(part.md5))
      throw new Error('Il manifesto contiene un file non valido.');
    const stop = part.offset + Math.ceil(part.size / SECTOR) * SECTOR;
    if (part.offset < end || stop > FLASH_BYTES)
      throw new Error(`${part.file}: indirizzo non valido.`);
    if (part.offset < p.offset + p.size && p.offset < stop)
      throw new Error(`${part.file} cancellerebbe le impostazioni della scheda.`);
    end = stop;
  }
  return m;
}

export async function loadFirmware(base, fetcher = fetch) {
  const get = async (name) => {
    const r = await fetcher(base + name, { cache: 'no-store' });
    if (!r.ok) throw new Error(`File non trovato: ${name}`);
    return r;
  };
  const manifest = validateManifest(await (await get('manifest.json')).json());
  const files = [];
  for (const part of manifest.parts) {
    const data = new Uint8Array(await (await get(part.file)).arrayBuffer());
    if (data.length !== part.size || hex(await crypto.subtle.digest('SHA-256', data)) !== part.sha256)
      throw new Error(`${part.file} non corrisponde al manifesto. Ripreparare il firmware.`);
    files.push({ address: part.offset, data });
  }
  return { manifest, files };
}

// La scheda calcola l'MD5 della flash, il browser offre solo SHA: serve per i file scelti a mano.
export function md5(data) {
  const shifts = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
  const k = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
  const padded = new Uint8Array(((data.length + 8 >> 6) + 1) * 64);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(data.length) * 8n, true);
  const state = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let at = 0; at < padded.length; at += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const f = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][round];
      const word = [i, 5 * i + 1, 3 * i + 5, 7 * i][round] % 16;
      const sum = (a + f + k[i] + view.getInt32(at + word * 4, true)) | 0;
      const s = shifts[round][i % 4];
      [a, d, c, b] = [d, c, b, (b + ((sum << s) | (sum >>> (32 - s)))) | 0];
    }
    [a, b, c, d].forEach((v, i) => { state[i] = (state[i] + v) | 0; });
  }
  const out = new DataView(new ArrayBuffer(16));
  state.forEach((v, i) => out.setInt32(i * 4, v, true));
  return hex(out.buffer);
}

// Stessi controlli del lettore (main/update.cpp), più l'impronta che chiude l'immagine: scopre i file incompleti.
export async function readImage(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const text = (at) => new TextDecoder().decode(data.subarray(at, at + 32)).split('\0')[0];
  if (data.length < 320 || data[0] !== 0xe9 || view.getUint16(12, true) !== 9 ||
      view.getUint32(32, true) !== 0xabcd5432 || text(80) !== 'get4s_reader')
    throw new Error('Il file non è un firmware GET4S per ESP32-S3: usare get4s_reader.bin.');
  if (data.length > APP_BYTES) throw new Error('Il file supera lo spazio per il firmware.');
  if (data[23] !== 1 || hex(await crypto.subtle.digest('SHA-256', data.subarray(0, -32))) !== hex(data.subarray(-32)))
    throw new Error('Il file è incompleto o alterato: copiarlo di nuovo.');
  return text(48);
}

// Il file sostituisce solo l'applicazione. Avvio, partizioni e scelta dello slot restano quelli della pagina.
export async function withImage(firmware, data) {
  const version = await readImage(data);
  const sha256 = hex(await crypto.subtle.digest('SHA-256', data));
  const parts = firmware.manifest.parts.map((p) =>
    p.offset === APP ? { ...p, size: data.length, sha256, md5: md5(data) } : p);
  return { manifest: validateManifest({ ...firmware.manifest, version, parts }),
    files: firmware.files.map((f) => f.address === APP ? { address: APP, data } : f) };
}

// Dopo un riavvio la USB nativa si ricollega, a volte come porta nuova. Con più schede autorizzate
// non si indovina: si restituisce undefined e sceglie l'utente.
export async function findPort(serial, previous) {
  const ports = (await serial.getPorts()).filter((p) =>
    p.connected !== false && p.getInfo().usbVendorId === ESPRESSIF_USB);
  return ports.find((p) => p === previous) ?? (ports.length === 1 ? ports[0] : undefined);
}

export async function identify(loader) {
  // Non si usa loader.main(): vedi vendor/esptool-js/ORIGINE.md.
  await loader.detectChip();
  const chip = loader.chip.CHIP_NAME;
  if (chip !== CHIP) throw new Error(`Scheda non compatibile: rilevato ${chip}, serve ${CHIP}.`);
  loader.chip.getChipRevision = undefined;
  await loader.chip.postConnect?.(loader);
  await loader.runStub();
  const flash = await loader.detectFlashSize();
  if (flash !== '8MB') throw new Error(`Memoria flash inattesa: ${flash || 'sconosciuta'}, servono 8MB.`);
  return { chip, flash, mac: await loader.chip.readMac(loader) };
}

export async function install(loader, firmware, onProgress) {
  validateManifest(firmware.manifest);
  const total = firmware.files.reduce((n, f) => n + f.data.length, 0);
  const before = firmware.files.map((_, i) =>
    firmware.files.slice(0, i).reduce((n, f) => n + f.data.length, 0));
  // eraseAll resta false: Wi-Fi, token e calibrazione sono nella partizione NVS.
  await loader.writeFlash({
    fileArray: firmware.files, flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep',
    eraseAll: false, compress: true,
    reportProgress: (i, written) =>
      onProgress(Math.min(100, Math.floor((100 * (before[i] + written)) / total))),
  });
  // L'MD5 è calcolato dalla scheda sul contenuto della flash.
  for (const part of firmware.manifest.parts)
    if ((await loader.flashMd5sum(part.offset, part.size)) !== part.md5)
      throw new Error(`${part.file}: la verifica sulla scheda non torna.`);
  onProgress(100);
  await loader.after('hard_reset');
}
