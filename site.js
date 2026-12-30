// Dopo la prima apertura la pagina e il firmware restano disponibili senza internet.
const box = document.getElementById('offline');
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.addEventListener('message', ({ data }) => {
    if (box) box.textContent = data.offline ? 'Pagina e firmware salvati: si possono usare anche senza internet.' : '';
  });
  try {
    await navigator.serviceWorker.register('sw.js');
    (await navigator.serviceWorker.ready).active.postMessage('refresh');
  } catch { /* la pagina funziona comunque in rete */ }
}
