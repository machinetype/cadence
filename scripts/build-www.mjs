// Builds www/ for the iOS app from the web app that GitHub Pages serves at the repo root.
// The app build adds Capacitor's core runtime (registerPlugin); the website never loads it.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const files = ['styles.css', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
rmSync('www', { recursive: true, force: true });
mkdirSync('www');
for (const f of files) cpSync(f, `www/${f}`);
cpSync('node_modules/@capacitor/core/dist/capacitor.js', 'www/capacitor.js');

const html = readFileSync('index.html', 'utf8');
const tag = '<script src="app.js"></script>';
if (!html.includes(tag)) throw new Error('index.html: app.js script tag not found');
writeFileSync('www/index.html', html.replace(tag, `<script src="capacitor.js"></script>\n${tag}`));

console.log(`www/ ready (${files.length + 2} files)`);
