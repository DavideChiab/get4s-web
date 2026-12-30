import { remember } from './camera.js';
import { loadFirmware } from './flasher.js';
import { Board, choose, normalizePassword } from './ble.js';

const $ = (id) => document.getElementById(id);
let board, ready;

function say(id, text, kind = '') {
  $(id).textContent = text;
  $(id).className = kind;
}
function explain(e) {
  if (e?.name === 'NotFoundError') return 'Nessuna scheda selezionata.';
  if (e?.name === 'NetworkError') return 'Collegamento non riuscito. Avvicinarsi alla scheda e riprovare.';
  return e?.message || String(e);
}
function connected(yes) {
  $('content').hidden = $('disconnect').hidden = !yes;
  $('connect').hidden = yes;
  $('code').disabled = $('reader').disabled = yes;
  $('saved').hidden = yes || !('PasswordCredential' in window);
}
function facts(s) {
  const kb = (n) => Math.round(n / 1024);
  $('facts').replaceChildren();
  for (const [name, value] of [
    ['Unità', s.device_id || 'non configurata'], ['Firmware', s.firmware],
    ['Rete salvata', s.wifi_ssid || 'nessuna'],
    ['Wi-Fi', s.wifi_connected ? `connesso, ${s.wifi_rssi ?? '?'} dBm` : `non connesso${s.wifi_error ? ': ' + s.wifi_error : ''}`],
    ['Indirizzo', s.wifi_connected ? `https://${s.hostname}.local (${s.ip})` : 'nessuno'],
    ['microSD', s.sd_ready ? 'pronta' : 'errore'], ['Camera', s.camera_ready ? 'pronta' : 'errore'],
    ['Ora', s.clock_valid ? new Date(s.utc).toLocaleString('it-IT') : 'non impostata'],
    ['Ultimo errore', s.last_error || 'nessuno'],
    ['RAM interna libera / minima', `${kb(s.heap_internal_free)} / ${kb(s.heap_internal_min_free)} KiB`],
  ]) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = name; dd.textContent = value;
    $('facts').append(dt, dd);
  }
}
async function during(button, id, text, work) {
  button.disabled = true;
  say(id, text);
  try { await work(); }
  catch (e) { say(id, explain(e), 'error'); }
  finally { button.disabled = false; }
}
$('access').addEventListener('submit', (event) => {
  event.preventDefault();
  during($('connect'), 'status', 'Scegliere la scheda GET4S…', async () => {
    const password = $('code').value;
    normalizePassword(password);
    const device = await choose();
    const name = (device.name || '').replace(/^GET4S-/, ''), wanted = $('reader').value.trim();
    // Con la password di un altro lettore si sprecherebbe uno dei cinque tentativi.
    if (wanted && name && wanted.toLowerCase() !== name.toLowerCase())
      throw new Error(`È stato scelto ${name}, ma la password è di ${wanted}. Riprovare.`);
    say('status', 'Collegamento…');
    logAt = 0;
    $('syslog').textContent = '';
    board = new Board(device, () => {
      connected(false);
      if ($('status').className !== 'error') say('status', 'Scheda scollegata.');
    });
    const s = await board.connect(password);
    $('reader').value = s.device_id || name;
    remember($('reader').value, password);
    facts(s);
    if (!$('ssid').value) $('ssid').value = s.wifi_ssid;
    connected(true);
    say('status', `Collegata a ${board.name}.`, 'ok');
  });
});
$('saved').addEventListener('click', () => during($('saved'), 'status', 'Scegliere il lettore…', async () => {
  const saved = await navigator.credentials.get({ password: true, mediation: 'required' });
  if (saved) { $('reader').value = saved.id; $('code').value = saved.password; }
  say('status', saved ? `Password di ${saved.id} pronta: premere Collega scheda.` : 'Nessuna password salvata per questa pagina.');
}));
$('disconnect').addEventListener('click', () => board?.close());
$('refresh').addEventListener('click', () => during($('refresh'), 'status', 'Lettura…', async () => {
  facts(await board.command('status'));
  say('status', 'Stato aggiornato.', 'ok');
}));
$('clock').addEventListener('click', () => during($('clock'), 'status', 'Imposto l\'ora…', async () => {
  await board.command('clock', { unix_seconds: Math.floor(Date.now() / 1000) });
  facts(await board.command('status'));
  say('status', 'Ora impostata.', 'ok');
}));
$('scan').addEventListener('click', () => during($('scan'), 'wifi-state', 'Ricerca in corso…', async () => {
  const { networks } = await board.command('wifi_scan', {}, 30000);
  $('found').replaceChildren();
  $('networks').replaceChildren();
  for (const n of networks) {
    $('networks').append(new Option(n.ssid, n.ssid));
    const item = document.createElement('li'), pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'plain';
    pick.textContent = `${n.ssid}, ${n.rssi} dBm${n.open ? ', aperta' : ''}`;
    pick.addEventListener('click', () => { $('ssid').value = n.ssid; $('password').focus(); });
    item.append(pick);
    $('found').append(item);
  }
  say('wifi-state', networks.length ? 'Scegliere una rete.' : 'Nessuna rete a 2,4 GHz trovata.');
}));
$('reveal').addEventListener('change', () => { $('password').type = $('reveal').checked ? 'text' : 'password'; });
$('wifi').addEventListener('submit', (event) => {
  event.preventDefault();
  during($('save'), 'wifi-state', 'Prova della nuova rete: può richiedere fino a 40 secondi…', async () => {
    const r = await board.command('wifi_set', { ssid: $('ssid').value, password: $('password').value }, 60000);
    $('password').value = '';
    say('wifi-state', `Rete salvata. La scheda risponde a https://${r.hostname}.local (${r.ip}).`, 'ok');
    facts(await board.command('status'));
  });
});
let logAt = 0;
$('syslog-read').addEventListener('click', () => during($('syslog-read'), 'syslog-state', 'Lettura del log…', async () => {
  for (;;) {
    const part = await board.command('log', { from: logAt });
    if (part.next < logAt) $('syslog').textContent += '\n[la scheda ha perso corrente: log ripartito]\n';
    $('syslog').textContent += part.text;
    logAt = part.next;
    if (!part.more) break;
    say('syslog-state', `Lettura del log: ${Math.ceil($('syslog').textContent.length / 1024)} KB…`);
  }
  $('syslog').scrollTop = $('syslog').scrollHeight;
  say('syslog-state', 'Log aggiornato.', 'ok');
}));
$('firmware').addEventListener('change', () => { $('install').disabled = !ready && !$('firmware').files.length; });
$('install').addEventListener('click', () => during($('install'), 'install-state', 'Preparazione…', async () => {
  const file = $('firmware').files[0];
  const bytes = file ? new Uint8Array(await file.arrayBuffer()) : ready.data;
  $('install-bar').hidden = false;
  const start = performance.now();
  let from;
  try {
    const version = await board.install(bytes, (part) => {
      const now = performance.now();
      from ??= { now, part };
      const left = part > from.part ? (now - from.now) / (part - from.part) * (1 - part) / 1000 : 0;
      $('install-bar').value = part * 100;
      say('install-state', `Trasferimento: ${Math.floor(part * 100)}%${left ? `, circa ${left > 90 ? `${Math.ceil(left / 60)} min` : `${Math.ceil(left)} s`}` : ''}. Restare vicino al lettore.`);
    });
    const seconds = Math.round((performance.now() - start) / 1000);
    say('install-state', `Firmware ${version} trasferito in ${seconds} secondi. Riavvio: attendere la conferma…`);
    const s = await board.restarted();
    facts(s);
    connected(true);
    say('status', `Collegata a ${board.name}.`, 'ok');
    if (s.firmware !== version) throw new Error(`La scheda è tornata alla versione ${s.firmware}. Riprovare.`);
    say('install-state', `Firmware ${version} attivo e confermato.`, 'ok');
  } catch (e) { if (!board.session) connected(false); throw e; }
  finally { $('install-bar').hidden = true; }
}));
try {
  const { manifest, files } = await loadFirmware('firmware/');
  ready = files.find((f) => f.address === 0x20000);
  $('firmware-ready').textContent = `Versione disponibile: ${manifest.version}.`;
  $('install').disabled = !ready;
} catch (e) { $('firmware-ready').textContent = 'Nessun firmware pronto: scegliere un file.'; }
$('saved').hidden = !('PasswordCredential' in window);
if (window.isSecureContext && 'bluetooth' in navigator) $('connect').disabled = false;
else say('status', 'Questo browser non può usare il Bluetooth. Aprire la pagina con Chrome o Edge.', 'error');
