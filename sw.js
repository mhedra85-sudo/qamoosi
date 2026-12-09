// Offline support: the whole app (including fonts, PDF and text-reading libraries)
// is stored on install, so everything except meanings/sentences works without internet.
const VERSION = 'qamoosi-v16';
const APP = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/app.js', 'js/store.js', 'js/db.js', 'js/util.js', 'js/icons.js', 'js/ui.js', 'js/composer.js',
  'js/translate.js', 'js/speech.js', 'js/neural.js', 'js/audio.js', 'js/sentence.js', 'js/ocr.js', 'js/pdf.js',
  'js/ai.js', 'js/images.js', 'js/grammar.js', 'js/quiz.js', 'js/sync.js', 'js/config.js', 'js/fixes.js', 'js/pager.js', 'js/backup.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
];
const VENDOR = [
  'vendor/html2canvas.min.js', 'vendor/jspdf.umd.min.js', 'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs',
  'vendor/tesseract/tesseract.min.js', 'vendor/tesseract/worker.min.js',
  'vendor/tesseract/tesseract-core-lstm.wasm.js', 'vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  'vendor/tessdata/eng.traineddata.gz', 'vendor/tessdata/ara.traineddata.gz',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll([...APP, ...VENDOR])).then(() => self.skipWaiting()));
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
  e.respondWith(url.pathname.includes('/vendor/') ? cacheFirst(req) : networkFirst(req));
});

// app files: fresh copy when the local server is running, stored copy otherwise
async function networkFirst(req) {
  const cache = await caches.open(VERSION);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const page = await cache.match('index.html');
      if (page) return page;
    }
    throw err;
  }
}

// libraries never change: serve the stored copy
async function cacheFirst(req) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}
