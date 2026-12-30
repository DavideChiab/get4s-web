// Meccanica v16.5, valori nominali: 2000 µs per 180 gradi, 289 µs per 5 mm di cremagliera.
export function travelText(rest, press) {
  if (!rest || !press) return 'Impostare riposo e pressione per vedere la corsa del click.';
  const us = Math.abs(press - rest), it = (n) => n.toFixed(1).replace('.', ',');
  return `Corsa del click: ${us} µs, circa ${it(us * 0.09)}° e ${it(us * 5 / 289)} mm nominali. Lo spostamento reale va misurato sul servo.`;
}
// Sei foto: A1, A2 e A3 di prelievo a un tocco l'una dall'altra, poi le tre di immissione.
export function sixReadings(x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 1 || x + y + 4 > 100)
    throw new Error('Indicare i due numeri di tocchi contati sul contatore.');
  return ['prelievo_A1', 'prelievo_A2', 'prelievo_A3', 'immissione_A1', 'immissione_A2', 'immissione_A3']
    .map((name, i) => ({ name, at_click: x + i + (i > 2 ? y - 1 : 0) }));
}
export function sequenceText(clicks) {
  let before = 0;
  const steps = [];
  for (const n of clicks) {
    if (!Number.isInteger(n) || n < before) return 'I click devono essere crescenti o uguali.';
    steps.push(n - before);
    before = n;
  }
  return `${before} click in tutto, ${clicks.length} foto. Click prima di ogni foto: ${steps.join(' + ')}.`;
}
// Regolazioni della camera e misure sull'immagine. Senza DOM: si prova con Node.
// [chiave, etichetta, minimo, massimo, valore iniziale] oppure [chiave, etichetta, scelte, iniziale].
export const SETTINGS = [
  ['frame_size', 'Risoluzione', [['UXGA', '1600 × 1200'], ['XGA', '1024 × 768'], ['SVGA', '800 × 600']], 'UXGA'],
  ['jpeg_quality', 'Compressione JPEG (8 = migliore)', 8, 40, 12],
  ['warmup_ms', 'Attesa minima con LED accesi, ms', 0, 5000, 700],
  ['auto_exposure', 'Esposizione automatica', true],
  ['ae_level', 'Correzione esposizione', -5, 5, 0],
  ['exposure', 'Esposizione manuale (righe)', 1, 2300, 600],
  ['auto_gain', 'Guadagno automatico', true],
  ['max_gain', 'Guadagno automatico massimo', 2, 64, 16],
  ['gain', 'Guadagno manuale', 1, 64, 8],
  ['brightness', 'Luminosità', -3, 3, 0],
  ['contrast', 'Contrasto', -3, 3, 0],
  ['saturation', 'Saturazione', -4, 4, 0],
  ['sharpness', 'Nitidezza elettronica', -3, 3, 0],
  ['denoise', 'Riduzione rumore', 0, 8, 0],
  ['white_balance', 'Bilanciamento del bianco', [['0', 'Automatico'], ['1', 'Sole'], ['2', 'Nuvoloso'], ['3', 'Ufficio'], ['4', 'Casa']], '0'],
  ['mirror', 'Specchia in orizzontale', false],
  ['flip', 'Capovolgi in verticale', false],
];
export const initial = (row) => row[row.length - 1];
export const isFlag = (row) => typeof row[2] === 'boolean';
export const isChoice = (row) => Array.isArray(row[2]);

// Flusso di /api/v1/camera/stream: 4 byte di lunghezza, 2 di esposizione, 2 di guadagno × 10, JPEG.
// Lunghezza 0: il flusso finisce e i primi 2 byte successivi dicono perché.
const ENDS = { 1: 'La scheda sta lavorando: anteprima fermata.', 2: 'La camera non invia immagini. Riavviare la scheda e riprovare.', 3: 'Anteprima fermata dopo 5 minuti.', 4: 'Anteprima aperta in un\'altra finestra.' };
export class FrameReader {
  parts = []; size = 0;
  push(bytes) {
    this.parts.push(bytes); this.size += bytes.length;
    const frames = [];
    while (this.size >= 8) {
      const head = this.peek(8), view = new DataView(head.buffer, head.byteOffset);
      const length = view.getUint32(0);
      if (length > 2 * 1024 * 1024) throw new Error('Anteprima non valida: riavviarla.');
      if (!length) { frames.push({ end: ENDS[view.getUint16(4)] || 'Anteprima fermata.' }); break; }
      if (this.size < 8 + length) break;
      const all = this.peek(this.size);
      frames.push({ jpeg: all.slice(8, 8 + length), exposure: view.getUint16(4), gain: view.getUint16(6) / 10 });
      this.parts = [all.subarray(8 + length)]; this.size -= 8 + length;
    }
    return frames;
  }
  peek(n) {
    if (this.parts[0].length < n) {
      const all = new Uint8Array(this.size);
      let at = 0;
      for (const p of this.parts) { all.set(p, at); at += p.length; }
      this.parts = [all];
    }
    return this.parts[0].subarray(0, n);
  }
}
// Luminosità media 0-255 e nitidezza: varianza del laplaciano divisa per la luminosità media
// al quadrato, così accendere i LED non sembra una messa a fuoco migliore.
export function measure({ data, width, height }) {
  const grey = new Float32Array(width * height);
  let total = 0;
  for (let i = 0; i < grey.length; i++) {
    const v = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    grey[i] = v;
    total += v;
  }
  const mean = total / grey.length;
  let sum = 0, squares = 0, n = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const l = 4 * grey[i] - grey[i - 1] - grey[i + 1] - grey[i - width] - grey[i + width];
      sum += l;
      squares += l * l;
      n++;
    }
  }
  const variance = n ? squares / n - (sum / n) ** 2 : 0;
  return { mean, sharpness: mean < 5 ? 0 : (variance / (mean * mean)) * 1000 };
}
export function lightAdvice(mean) {
  if (mean < 12) return 'Immagine quasi nera: togliere la pellicola o il coperchio dell\'obiettivo e verificare la luce. I LED funzionano solo con l\'alimentazione a 12 V.';
  if (mean < 45) return 'Immagine scura: aumentare la luce, la correzione esposizione o il guadagno massimo.';
  if (mean > 225) return 'Immagine molto chiara: ridurre la correzione esposizione.';
  return '';
}

// Vero se a è più recente di b. GitHub aggiunge "-dev.N.M" a ogni compilazione: a parità di x.y.z
// vince il numero più alto, così ogni commit compilato con successo viene segnalato.
export function newer(a, b) {
  const parts = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-dev\.(\d+)\.(\d+))?$/.exec(v || '')?.slice(1).map((n) => Number(n || 0));
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

// Propone di salvare la password nel gestore del browser, una per lettore. Mai in localStorage:
// lì sarebbe in chiaro e leggibile da ogni altra pagina dello stesso sito. Esiste in Chrome ed Edge.
export async function remember(id, password) {
  if (!('PasswordCredential' in window)) return;
  try { await navigator.credentials.store(new PasswordCredential({ id, name: id, password })); }
  catch { /* salvataggio non disponibile: l'accesso è comunque riuscito */ }
}
