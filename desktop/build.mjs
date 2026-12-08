// Builds the Windows installer:  npm run dist   →  dist/HM-Setup-<version>.exe (+ latest.yml for automatic updates)
import { cp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const web = new URL('web/', import.meta.url);
const items = ['index.html', 'manifest.webmanifest', 'sw.js', 'css', 'js', 'icons', 'vendor'];

await rm(web, { recursive: true, force: true });
for (const item of items) {
  await cp(new URL(`../${item}`, import.meta.url), new URL(item, web), { recursive: true });
}
console.log('web files copied');

const r = spawnSync('npx', ['electron-builder', '--win', 'nsis', '--x64', '--publish', 'never'], { cwd: here, stdio: 'inherit', shell: true });
process.exit(r.status ?? 1);
