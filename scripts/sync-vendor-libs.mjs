import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const vendorCopies = [
  {
    src: 'node_modules/hls.js/dist/hls.min.js',
    dest: 'libs/hls.min.js',
  },
  {
    src: 'node_modules/artplayer/dist/artplayer.js',
    dest: 'libs/artplayer.min.js',
  },
  {
    src: 'node_modules/js-sha256/build/sha256.min.js',
    dest: 'libs/sha256.min.js',
  },
];

fs.mkdirSync(path.join(rootDir, 'libs'), { recursive: true });

for (const item of vendorCopies) {
  const srcPath = path.join(rootDir, item.src);
  const destPath = path.join(rootDir, item.dest);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing vendor asset: ${item.src}. Run npm install first.`);
  }
  fs.copyFileSync(srcPath, destPath);
}

console.log('Synced latest vendor bundles into libs/ (hls.js, artplayer, js-sha256).');
