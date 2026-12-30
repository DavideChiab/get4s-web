import { newer } from './camera.js';

const $ = (id) => document.getElementById(id);
const DEFAULT = ['contatore01', 'contatore02', 'contatore03', 'contatore04'];
let names = DEFAULT, latest = '';
try {
  const saved = JSON.parse(localStorage.getItem('get4s-lettori'));
  if (Array.isArray(saved) && saved.length) names = saved.filter((x) => typeof x === 'string');
} catch { /* elenco predefinito */ }

// Il browser non può elencare i dispositivi della rete: si provano i nomi noti.
const host = (name) => name.toLowerCase().replaceAll('_', '-') + '.local';
async function ask(name) {
  const r = await fetch(`https://${host(name)}/api/v1/session`, {
    cache: 'no-store', credentials: 'omit', targetAddressSpace: 'local', signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error();
  return r.json();
}
function rows() {
  $('names').value = names.join(', ');
  $('readers').replaceChildren(...names.map((name) => {
    const item = document.createElement('li'), text = document.createElement('span'), open = document.createElement('a');
    text.textContent = name;
    open.href = `https://${host(name)}/`;
    open.target = '_blank';
    open.rel = 'noopener';
    open.className = 'button plain';
    open.textContent = 'Apri';
    item.append(text, open);
    return item;
  }));
}
async function search() {
  $('search').disabled = true;
  $('search-state').textContent = 'Ricerca in corso…';
  let found = 0, old = 0;
  await Promise.all(names.map(async (name, i) => {
    const [text, open] = $('readers').children[i].children;
    text.textContent = `${name}: ricerca…`;
    try {
      const s = await ask(name);
      const update = latest && newer(latest, s.firmware);
      found++;
      if (update) old++;
      text.textContent = `${name}: versione ${s.firmware}${update ? `, da aggiornare alla ${latest}` : latest ? ', aggiornato' : ''}${s.password_set ? '' : ', password da scegliere'}`;
      open.textContent = update ? 'Apri e aggiorna' : 'Apri';
    } catch { text.textContent = `${name}: non risponde`; }
  }));
  $('search-state').textContent = `Trovati ${found} lettori su ${names.length}${old ? `, ${old} da aggiornare` : ''}.`;
  $('search').disabled = false;
}
$('search').addEventListener('click', search);
$('names-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const list = [...new Set($('names').value.split(',').map((x) => x.trim()).filter((x) => /^[A-Za-z0-9_-]{1,32}$/.test(x)))].slice(0, 20);
  names = list.length ? list : DEFAULT;
  localStorage.setItem('get4s-lettori', JSON.stringify(names));
  rows();
});
rows();
try { latest = (await (await fetch('firmware/manifest.json', { cache: 'no-store' })).json()).version; } catch { /* senza firmware */ }
$('version').textContent = latest || 'non disponibile';
