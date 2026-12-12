// H&M (قاموس إنجليزي عربي) — Windows desktop app.
// Serves the web app from inside the package on a fixed local address and shows it in its own window.
// The address must never change: the dictionary data is stored per address.
// New versions are published as GitHub releases; the app finds, downloads and installs them by itself.
const { app, BrowserWindow, Menu, session, shell, dialog } = require('electron');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const SELFTEST = process.argv.find(a => a.startsWith('--selftest='));
// the real app always uses 51807; a self-test may run on another port while the app is open
const PORT = SELFTEST && Number(process.env.QAMOOSI_TEST_PORT) > 1024 ? Number(process.env.QAMOOSI_TEST_PORT) : 51807;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ROOT = app.isPackaged ? path.join(__dirname, 'web') : path.join(__dirname, '..');

// The data folder keeps its first name (%APPDATA%\Qamoosi) whatever the app is called, so nothing is lost.
app.setPath('userData', SELFTEST ? path.join(app.getPath('temp'), 'qamoosi-selftest') : path.join(app.getPath('appData'), 'Qamoosi'));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.gz': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
};

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        let p = decodeURIComponent(new URL(req.url, ORIGIN).pathname);
        if (p.endsWith('/')) p += 'index.html';
        const file = path.resolve(path.join(ROOT, path.normalize(p)));
        if (file !== ROOT && !file.startsWith(ROOT + path.sep)) { res.writeHead(403).end(); return; }
        const data = await fs.readFile(file);
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(data);
      } catch {
        res.writeHead(404).end('Not found');
      }
    });
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

/* ---------- automatic updates (GitHub releases) ---------- */
function startUpdates(win) {
  let updater;
  try { ({ autoUpdater: updater } = require('electron-updater')); } catch { return; }
  updater.autoDownload = true;              // downloads quietly in the background
  updater.autoInstallOnAppQuit = true;      // …and installs when the app is closed
  updater.on('error', err => console.warn('update', err?.message || err));
  let asked = false;
  updater.on('update-downloaded', async info => {
    if (asked || win.isDestroyed()) return;
    asked = true;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: 'H&M',
      message: `نسخة جديدة ${info?.version || ''}`.trim(),
      buttons: ['تحديث الآن', 'لاحقاً'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) setImmediate(() => updater.quitAndInstall(true, true));
  });
  const check = () => updater.checkForUpdates().catch(() => {});   // offline: try again later
  setTimeout(check, 10000);
  setInterval(check, 6 * 60 * 60 * 1000);
}

const originOf = url => { try { return new URL(url).origin; } catch { return ''; } };

function createWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 360,
    minHeight: 520,
    title: 'H&M',
    backgroundColor: '#F5F7FB',
    icon: path.join(ROOT, 'icons', 'icon-512.png'),
    autoHideMenuBar: true,
    show: !SELFTEST,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  // links to other sites open in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // the window only ever shows the app itself (compare the parsed origin: "startsWith" can be fooled by
  // addresses like http://127.0.0.1:51807@other.site); everything else opens in the normal browser
  win.webContents.on('will-navigate', (e, url) => {
    if (originOf(url) !== ORIGIN) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  win.loadURL(ORIGIN + '/');
  return win;
}

if (!SELFTEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // camera for "تصوير" and copying to the clipboard (e.g. the group code) — only for the app's own page
    const ALLOWED = new Set(['media', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) =>
      cb(ALLOWED.has(permission) && originOf(details?.requestingUrl || wc.getURL()) === ORIGIN));
    session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
      ALLOWED.has(permission) && originOf(requestingOrigin) === ORIGIN);
    try {
      await startServer();
    } catch (err) {
      dialog.showErrorBox('H&M', `Port ${PORT} is busy.\n${err.message}`);
      app.quit();
      return;
    }
    const win = createWindow();
    if (SELFTEST) require('./selftest.js')(win, SELFTEST.split('=')[1]);
    else if (app.isPackaged) startUpdates(win);
  });

  app.on('window-all-closed', () => app.quit());
}
