// Offline support: the whole app (including fonts, PDF and text-reading libraries)
// is stored on install, so everything except meanings/sentences works without internet.
const VERSION = 'qamoosi-v27';
const APP = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/quality.js', 'js/documents.js', 'js/app.js', 'js/store.js', 'js/db.js', 'js/util.js', 'js/icons.js', 'js/ui.js', 'js/composer.js',
  'js/translate.js', 'js/speech.js', 'js/neural.js', 'js/audio.js', 'js/sentence.js', 'js/ocr.js', 'js/lexicon.js', 'js/scan.js', 'js/pdf.js',
  'js/ai.js', 'js/images.js', 'js/grammar.js', 'js/quiz.js', 'js/questions.js', 'js/fixes.js', 'js/backup.js', 'js/archive.js',
  'icons/hm-crown-192.png', 'icons/hm-crown-512.png', 'icons/hm-crown-maskable-512.png', 'icons/apple-touch-icon.png?v=141',
];
const VENDOR = [
  'vendor/html2canvas.min.js', 'vendor/jspdf.umd.min.js', 'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs',
  'vendor/tesseract/tesseract.min.js', 'vendor/tesseract/worker.min.js',
  'vendor/tesseract/tesseract-core-lstm.wasm.js', 'vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  'vendor/tessdata/eng.traineddata.gz', 'vendor/tessdata/ara.traineddata.gz',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll([...APP, ...VENDOR].map(path => new Request(new URL(path, self.registration.scope), { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      // remove only old copies of the app itself — never the downloaded smart voices ('qamoosi-voices')
      .then(keys => Promise.all(keys.filter(k => /^qamoosi-(v\d+|app-|lib-)/.test(k) && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // online services go straight to the network
  if (!url.href.startsWith(self.registration.scope)) return;
  e.respondWith(serve(req));
});

// Keep the app shell and its modules on the same release, even on a slow connection.
async function serve(req) {
  const cache = await caches.open(VERSION);
  // Android checks this URL independently when refreshing the launcher icon.
  if (new URL(req.url).pathname.endsWith('/manifest.webmanifest')) {
    try {
      const response = await fetch(req, { cache: 'no-cache' });
      if (response.ok) return response;
    } catch { /* fall back to the installed manifest offline */ }
  }
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  if (req.mode === 'navigate') return (await cache.match('index.html')) || fetch(req);
  return fetch(req);
}
