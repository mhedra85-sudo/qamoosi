// قاموسي — Windows desktop app.
// Serves the web app from inside the package on a fixed local address and shows it in its own window.
// The address must never change: the dictionary data is stored per address.
const { app, BrowserWindow, Menu, session, shell, dialog } = require('electron');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = 51807;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ROOT = app.isPackaged ? path.join(__dirname, 'web') : path.join(__dirname, '..');
const SELFTEST = process.argv.find(a => a.startsWith('--selftest='));

if (SELFTEST) app.setPath('userData', path.join(app.getPath('temp'), 'qamoosi-selftest'));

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

function createWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 360,
    minHeight: 520,
    title: 'قاموسي',
    backgroundColor: '#F4F2EC',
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
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(ORIGIN)) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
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
    // camera for "تصوير"
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');
    try {
      await startServer();
    } catch (err) {
      dialog.showErrorBox('قاموسي', `Port ${PORT} is busy.\n${err.message}`);
      app.quit();
      return;
    }
    const win = createWindow();
    if (SELFTEST) require('./selftest.js')(win, SELFTEST.split('=')[1]);
  });

  app.on('window-all-closed', () => app.quit());
}
