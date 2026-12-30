import { ESPLoader, Transport } from './vendor/esptool-js/bundle.js';
import { ESPRESSIF_USB, findPort, identify, install, loadFirmware, withImage } from './flasher.js';

const $ = (id) => document.getElementById(id);
const ui = { connect: $('connect'), flash: $('flash'), monitor: $('monitor'), reboot: $('reboot'), status: $('status'),
  bar: $('bar'), board: $('board'), version: $('version'), file: $('firmware'), fileState: $('file-state'), log: $('log') };
let bundled, firmware, port, transport, loader, reader;
let monitoring = false, finished = Promise.resolve();

function say(text, kind = '') {
  ui.status.textContent = text;
  ui.status.className = kind;
}
function log(text) {
  // Solo testo: il contenuto arriva dalla porta seriale.
  ui.log.textContent = (ui.log.textContent + text).slice(-40000);
  ui.log.scrollTop = ui.log.scrollHeight;
}
function explain(e) {
  if (e?.name === 'NotFoundError') return 'Nessuna porta selezionata.';
  if (e?.name === 'InvalidStateError' || e?.name === 'NetworkError')
    return 'Porta occupata o scollegata. Chiudere altri monitor seriali e ricollegare la scheda.';
  return e?.message || String(e);
}
const choosePort = () =>
  navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_USB }] });
async function release() {
  try { await transport?.disconnect(); } catch { /* porta già chiusa */ }
  transport = loader = undefined;
}
function buttons({ connect = false, flash = false, monitor = false }) {
  ui.connect.disabled = !connect;
  ui.flash.disabled = !flash;
  ui.monitor.disabled = !monitor;
}

async function chooseFile() {
  const file = ui.file.files[0];
  const ready = !ui.flash.disabled;
  ui.flash.disabled = true;
  firmware = bundled;
  ui.fileState.className = '';
  ui.fileState.textContent = '';
  try {
    if (file) {
      firmware = await withImage(bundled, new Uint8Array(await file.arrayBuffer()));
      ui.fileState.textContent = `${file.name}: versione ${firmware.manifest.version}, file integro.`;
      ui.fileState.className = 'ok';
    }
  } catch (e) {
    ui.file.value = '';
    ui.fileState.textContent = `${explain(e)} Resta pronta la versione ${bundled.manifest.version}.`;
    ui.fileState.className = 'error';
  }
  ui.version.textContent = firmware.manifest.version;
  ui.flash.disabled = !ready;
}

async function connect() {
  buttons({});
  try {
    await stopMonitor();
    buttons({});
    await release();
    port = await choosePort();
    say('Riconoscimento della scheda…');
    transport = new Transport(port);
    // USB nativo: la velocità non conta. Valori uguali evitano di riaprire la porta.
    loader = new ESPLoader({ transport, baudrate: 115200, romBaudrate: 115200,
      terminal: { clean() {}, write: log, writeLine: (t) => log(t + '\n') } });
    const board = await identify(loader);
    ui.board.textContent = `${board.chip}, flash ${board.flash}, MAC ${board.mac}`;
    say('Scheda pronta. Si può installare il firmware.', 'ok');
    buttons({ connect: true, flash: Boolean(firmware) });
  } catch (e) {
    await release();
    ui.board.textContent = 'Non collegata';
    say(explain(e), 'error');
    buttons({ connect: true, monitor: true });
  }
}

async function flash() {
  buttons({});
  ui.file.disabled = true;
  say('Installazione in corso. Non scollegare il cavo.');
  try {
    await install(loader, firmware, (p) => {
      ui.bar.value = p;
      ui.bar.textContent = `${p}%`;
    });
    say(`Firmware ${firmware.manifest.version} installato. La scheda si riavvia.`, 'ok');
    buttons({ connect: true, monitor: true });
  } catch (e) {
    say(`Installazione non riuscita: ${explain(e)} Ricollegare la scheda e ripetere.`, 'error');
    buttons({ connect: true, monitor: true });
    return;
  } finally {
    ui.file.disabled = false;
    await release();
  }
  startMonitor();
}

async function stopMonitor() {
  monitoring = false;
  try { await reader?.cancel(); } catch { /* porta già chiusa */ }
  await finished;
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function readPort() {
  const decoder = new TextDecoder();
  while (monitoring && port?.readable) {
    reader = port.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        log(decoder.decode(value, { stream: true }));
      }
    } finally {
      reader.releaseLock();
      reader = undefined;
    }
  }
}
async function monitor() {
  let waiting = 0;
  try {
    while (monitoring) {
      port = await findPort(navigator.serial, port);
      try {
        if (!port) throw new DOMException('assente', 'NetworkError');
        await port.open({ baudRate: 115200 });
        waiting = 0;
        ui.reboot.disabled = false;
        await readPort();
      } catch (e) {
        // La porta sparisce per qualche istante a ogni riavvio: si riprova per 30 secondi.
        if (!monitoring) break;
        if (++waiting > 120) throw e;
      } finally {
        ui.reboot.disabled = true;
        try { await port?.close(); } catch { /* porta già chiusa */ }
      }
      if (monitoring) await pause(250);
    }
  } catch (e) {
    say(explain(e), 'error');
  } finally {
    monitoring = false;
    ui.monitor.textContent = 'Leggi log';
    buttons({ connect: true, monitor: true });
  }
}
function startMonitor() {
  if (monitoring) return;
  buttons({ connect: true, monitor: true });
  monitoring = true;
  ui.monitor.textContent = 'Ferma log';
  finished = monitor();
}
async function toggleMonitor() {
  if (monitoring) return stopMonitor();
  try {
    if (!await findPort(navigator.serial, port)) port = await choosePort();
    startMonitor();
  } catch (e) { say(explain(e), 'error'); }
}
async function reboot() {
  try {
    // Su USB nativa RTS corrisponde al reset; DTR basso evita la modalità di caricamento.
    await port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await pause(100);
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch { /* la porta può sparire durante il riavvio: il log si riapre da solo */ }
}

ui.file.addEventListener('change', chooseFile);
ui.connect.addEventListener('click', connect);
ui.flash.addEventListener('click', flash);
ui.monitor.addEventListener('click', toggleMonitor);
ui.reboot.addEventListener('click', reboot);

const supported = window.isSecureContext && 'serial' in navigator;
try {
  firmware = bundled = await loadFirmware('firmware/');
  ui.file.disabled = false;
  ui.version.textContent = firmware.manifest.version;
} catch (e) {
  ui.version.textContent = 'non disponibile';
  say(explain(e), 'error');
}
if (!supported) say('Questo browser non può usare la porta USB. Aprire la pagina con Chrome o Edge su computer.', 'error');
else if (firmware) say('Collegare la scheda con il cavo USB.');
buttons({ connect: supported && Boolean(firmware), monitor: supported });
