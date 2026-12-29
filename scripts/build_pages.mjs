import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(APP_ROOT, '_site');

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. Copy public frontend assets (index.html, remote.html, styles.css, app.js, standalone_web.js, qrcode.js)
copyDir(path.join(APP_ROOT, 'public'), OUT_DIR);

// 2. Copy static seed data for Browser Standalone Mode
fs.mkdirSync(path.join(OUT_DIR, 'data'), { recursive: true });
fs.copyFileSync(
  path.join(APP_ROOT, 'data', 'ecs_seed.json'),
  path.join(OUT_DIR, 'data', 'ecs_seed.json')
);

// 3. Copy floorplans & app icon
copyDir(path.join(APP_ROOT, 'floorplans'), path.join(OUT_DIR, 'floorplans'));
copyDir(path.join(APP_ROOT, 'assets'), path.join(OUT_DIR, 'assets'));

// 4. Add .nojekyll for GitHub Pages
fs.writeFileSync(path.join(OUT_DIR, '.nojekyll'), '', 'utf-8');

console.log(`✅ Built GitHub Pages static web bundle in ${OUT_DIR}`);
