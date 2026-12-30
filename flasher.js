// Regole di caricamento, separate dalla pagina per poterle provare senza scheda.
export const CHIP = 'ESP32-S3';
export const ESPRESSIF_USB = 0x303a;
const SECTOR = 0x1000;
const FLASH_BYTES = 8 * 1024 * 1024;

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
